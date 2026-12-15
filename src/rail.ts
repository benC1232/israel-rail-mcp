// Israel Railways timetable API client. The search logic (cache-friendly hour, re-asking after the last train,
// deadlines, delays from etaDiffTimes) is ported from better-rail/app apps/api/src/requests/rail-api.ts and
// rail-delays.ts (AGPL-3.0).
import { NAME, VERSION } from "./meta.ts"

const RAIL_URL = "https://rail-api.rail.co.il/rjpa/api/v1/timetable/searchTrainForMobile"
/** rail.co.il's Cloudflare WAF serves an HTML challenge to requests without a User-Agent. */
const USER_AGENT = `${NAME}/${VERSION} (unofficial MCP server on Cloudflare Workers)`

/** An uncached search takes 7–13 s out of the Tel Aviv stations, so one hung attempt can be retried within this. */
const TOTAL_MS = 25_000
const ATTEMPT_MS = 15_000

type ScheduleType = "ByDeparture" | "ByArrival"

type RouteStation = { stationId: number; arrivalTime: string; platform: number }
export type Train = {
  trainNumber: number
  orignStation: number
  destinationStation: number
  originPlatform: number
  destPlatform: number
  departureTime: string
  arrivalTime: string
  predictedPctLoad?: number | null
  trainPosition?: { calcDiffMinutes?: number } | null
  etaDiffTimes?: { stationId: number; difMin: number }[] | null
  routeStations?: RouteStation[] | null
}
type TravelMessage = { trainNumber?: string | null; title?: string | null; message?: string | null }
export type Travel = { departureTime: string; arrivalTime: string; travelMessages?: TravelMessage[] | null; trains: Train[] }

/** A failure worth showing to the user as is. */
export class RailError extends Error {}

/** "H:MM" or "HH:MM" (24h) as "HH:MM", or undefined when it isn't a valid time. */
export function parseHour(value: string): string | undefined {
  const m = /^(\d{1,2}):(\d{2})$/.exec(value.trim())
  if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) return undefined
  return `${m[1].padStart(2, "0")}:${m[2]}`
}

/** The API lists the whole day whatever the hour, but caches by a coarse hour, so noon is far more often cached. */
const CACHED_HOUR = "12:00"

/** Hours before 04:00 also list the previous service night, so they are sent as asked. */
export const cacheFriendlyHour = (hour: string) => {
  const h = parseHour(hour)
  return h === undefined || h < "04:00" ? hour : CACHED_HOUR
}

const colo = (res: Response) => res.headers.get("cf-ray")?.split("-")[1] ?? "?"
const httpError = (status: number) => new RailError(`Israel Railways API error (HTTP ${status})`)

async function post(body: object, key: string, deadline: number): Promise<Travel[]> {
  let last: unknown
  for (let attempt = 0; attempt < 2; attempt++) {
    const left = deadline - Date.now()
    if (left < 1000) break
    const started = Date.now()
    let res: Response, text: string
    try {
      res = await fetch(RAIL_URL, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          "User-Agent": USER_AGENT,
          "Ocp-Apim-Subscription-Key": key,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(Math.min(ATTEMPT_MS, left)),
      })
      text = await res.text()
    } catch (error) {
      console.log(JSON.stringify({ rail: "error", attempt, ms: Date.now() - started, error: String(error) }))
      last = error
      continue
    }
    const type = res.headers.get("content-type") ?? ""
    console.log(JSON.stringify({ rail: res.status, attempt, ms: Date.now() - started, railColo: colo(res), type }))

    if (res.status >= 500 && attempt === 0) {
      last = httpError(res.status)
      continue
    }
    if (!type.includes("json") || /^\s*</.test(text)) {
      throw new RailError(
        `Israel Railways refused the request (geo-block): HTTP ${res.status} HTML page via Cloudflare ${colo(res)}`,
      )
    }
    if (res.status === 401 || res.status === 403) {
      throw new RailError(`Israel Railways rejected the subscription key (HTTP ${res.status})`)
    }
    if (!res.ok) throw httpError(res.status)

    const json = JSON.parse(text) as { result?: { travels?: Travel[] }; errorMessages?: unknown }
    const travels = json.result?.travels
    if (!Array.isArray(travels)) {
      const detail = json.errorMessages ? `: ${JSON.stringify(json.errorMessages).slice(0, 200)}` : ""
      throw new RailError(`Israel Railways returned no timetable${detail}`)
    }
    return travels.filter((t) => Array.isArray(t?.trains) && t.trains.length > 0)
  }
  if (last instanceof RailError) throw last
  throw new RailError("Israel Railways didn't answer in time. Uncached searches can take ~15 s; try again.")
}

type Search = {
  from: number
  to: number
  date: string // YYYY-MM-DD
  /** The asked time (HH:MM). Without one, the whole day is listed. */
  hour?: string
  type: ScheduleType
  /** Epoch ms by which the whole search must be done. */
  deadline?: number
}

/** A timetable search: the whole asked day, plus the next day's trains when asked after the last one. */
export async function searchTimetable(key: string, s: Search): Promise<Travel[]> {
  const deadline = Math.min(s.deadline ?? Infinity, Date.now() + TOTAL_MS)
  const base = {
    methodName: "searchTrainLuzForDateTime",
    fromStation: s.from,
    toStation: s.to,
    date: s.date,
    systemType: "1",
    scheduleType: s.type,
    languageId: "Hebrew",
  }
  const sent = s.hour ? cacheFriendlyHour(s.hour) : CACHED_HOUR
  let travels = await post({ ...base, hour: sent }, key, deadline)

  // Asked after the day's last train, the API adds the next day's trains, which the noon answer lacks.
  const hour = s.hour
  const field = s.type === "ByArrival" ? "arrivalTime" : "departureTime"
  if (hour && sent !== hour && !travels.some((t) => t[field] >= `${s.date}T${hour}:00`)) {
    // The first answer still lists the asked day, so keep it if the second request fails.
    travels = await post({ ...base, hour }, key, deadline).catch(() => travels)
  }
  return travels
}

/**
 * The live delay in minutes at the train's boarding station. Older answers give trainPosition.calcDiffMinutes; since
 * December 2026 the API lists delays by station in etaDiffTimes, often without the boarding station. Then take the
 * closest station before it on the run, else the closest one after it (from rail-delays.ts).
 */
export function delayMinutes(train: Train): number | undefined {
  const direct = train.trainPosition?.calcDiffMinutes
  if (typeof direct === "number" && Number.isFinite(direct)) return Math.round(direct)
  const eta = train.etaDiffTimes
  if (!Array.isArray(eta) || eta.length === 0) return undefined
  const run = (train.routeStations ?? []).map((s) => s.stationId)
  const at = run.indexOf(train.orignStation)
  for (const id of [train.orignStation, ...run.slice(0, Math.max(at, 0)).reverse(), ...run.slice(at + 1)]) {
    const d = eta.find((e) => e?.stationId === id)?.difMin
    if (typeof d === "number" && Number.isFinite(d)) return Math.round(d)
  }
  return undefined
}
