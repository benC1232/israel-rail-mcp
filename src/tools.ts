import Fuse from "fuse.js"
import stationsData from "./stations.json" with { type: "json" }
import { RailError, delayMinutes, parseHour, searchTimetable, type Train, type Travel } from "./rail.ts"

type Station = { id: number; he: string; en: string; alias?: string[] }
type Lang = "en" | "he"

const stations = stationsData as Station[]
const byId = new Map(stations.map((s) => [s.id, s]))
const name = (id: number, lang: Lang) => byId.get(id)?.[lang] ?? `#${id}`

/** A mistake in the tool call, shown to the model so it can fix it. */
class UserError extends Error {}

// ---------- Station search ----------

const norm = (s: string) =>
  s
    .toLowerCase()
    .replace(/[֑-ׇ]/g, "") // Hebrew vowel points
    .replace(/["'`״׳\-–—().,/]/g, " ")
    .replace(/\s+/g, " ")
    .trim()

const entries = stations.map((s) => ({ s, names: [s.en, s.he, ...(s.alias ?? [])].map(norm) }))
const fuse = new Fuse(entries, { keys: ["names"], threshold: 0.4, ignoreLocation: true })

/** Matches for a query, and how they matched: by id or full name, as part of a name, or fuzzily. */
function matchStations(query: string, limit = 5): { kind: "exact" | "partial" | "fuzzy"; found: Station[] } {
  const q = norm(query)
  if (!q) return { kind: "fuzzy", found: [] }
  const id = /^\d+$/.test(q) ? byId.get(Number(q)) : undefined
  if (id) return { kind: "exact", found: [id] }
  const exact = entries.filter((e) => e.names.includes(q))
  if (exact.length) return { kind: "exact", found: exact.map((e) => e.s) }
  const partial = entries.filter((e) => e.names.some((n) => n.includes(q)))
  if (partial.length) return { kind: "partial", found: partial.map((e) => e.s) }
  return { kind: "fuzzy", found: fuse.search(q, { limit }).map((r) => r.item.s) }
}

const describe = (s: Station) => `${s.id} · ${s.en} · ${s.he}${s.alias ? ` (${s.alias.join(", ")})` : ""}`

function resolveStation(query: unknown, field: string): Station {
  if (typeof query !== "string" && typeof query !== "number") throw new UserError(`"${field}" is required`)
  const { kind, found } = matchStations(String(query))
  if (found.length === 0) throw new UserError(`No station matches "${query}". Use find_station to look it up.`)
  if (kind === "partial" && found.length > 1) {
    throw new UserError(`"${query}" matches several stations; call again with the station id:\n${found.map(describe).join("\n")}`)
  }
  return found[0]
}

// ---------- Time helpers (Israel time) ----------

function israelNow() {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Jerusalem",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    })
      .formatToParts(new Date())
      .map((p) => [p.type, p.value]),
  )
  return { date: `${parts.year}-${parts.month}-${parts.day}`, time: `${parts.hour}:${parts.minute}` }
}

/** A YYYY-MM-DD date as a Date at noon UTC, safe from time-zone shifts when doing date arithmetic. */
const dateAt = (date: string) => new Date(`${date}T12:00:00Z`)

const addDays = (date: string, n: number) => {
  const d = dateAt(date)
  d.setUTCDate(d.getUTCDate() + n)
  return d.toISOString().slice(0, 10)
}

const dayLabel = (date: string, lang: Lang) =>
  dateAt(date).toLocaleDateString(lang === "he" ? "he-IL" : "en-GB", {
    weekday: "short",
    day: "numeric",
    month: "short",
    timeZone: "UTC",
  })

function parseDate(value: unknown, today: string): string {
  if (value === undefined || value === null || value === "") return today
  const v = String(value).trim().toLowerCase()
  if (v === "today") return today
  if (v === "tomorrow") return addDays(today, 1)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v) || Number.isNaN(Date.parse(v))) {
    throw new UserError(`Invalid date "${value}"; use YYYY-MM-DD`)
  }
  return v
}

function parseTime(value: unknown): string | undefined {
  if (value === undefined || value === null || value === "") return undefined
  const hour = parseHour(String(value))
  if (!hour) throw new UserError(`Invalid time "${value}"; use HH:MM (24h)`)
  return hour
}

const hhmm = (iso: string) => iso.slice(11, 16)
const addMinutes = (iso: string, n: number) => {
  const d = new Date(`${iso.slice(0, 19)}Z`)
  d.setUTCMinutes(d.getUTCMinutes() + n)
  return d.toISOString().slice(11, 16)
}
const minutesBetween = (a: string, b: string) => Math.round((Date.parse(`${b}Z`) - Date.parse(`${a}Z`)) / 60_000)

// ---------- Text ----------

const T = {
  en: {
    direct: "direct",
    changes: (n: number) => (n === 1 ? "1 change" : `${n} changes`),
    train: "train",
    pl: "pl.",
    late: (n: number) => `${n} min late`,
    early: (n: number) => `${-n} min early`,
    onTime: "on time",
    load: (p: number) => `~${p}% full`,
    duration: (m: number) => (m >= 60 ? `${Math.floor(m / 60)} h ${m % 60} min` : `${m} min`),
    departing: "departing from",
    arriving: "arriving by",
    now: "Israel time now",
    none: "No trains found.",
    noneArrive: "No train arrives by then on that day.",
    notices: "Notices",
    board: "board",
    alight: "get off",
    liveDelay: "live delay",
  },
  he: {
    direct: "ישירה",
    changes: (n: number) => (n === 1 ? "החלפה אחת" : `${n} החלפות`),
    train: "רכבת",
    pl: "רציף",
    late: (n: number) => `איחור ${n} דק׳`,
    early: (n: number) => `מקדימה ${-n} דק׳`,
    onTime: "בזמן",
    load: (p: number) => `תפוסה ~${p}%`,
    duration: (m: number) => (m >= 60 ? `${Math.floor(m / 60)} שע׳ ${m % 60} דק׳` : `${m} דק׳`),
    departing: "יציאה מהשעה",
    arriving: "הגעה עד",
    now: "השעה בישראל",
    none: "לא נמצאו רכבות.",
    noneArrive: "אין רכבת שמגיעה עד השעה הזו באותו יום.",
    notices: "הודעות",
    board: "עלייה",
    alight: "ירידה",
    liveDelay: "איחור בזמן אמת",
  },
}

const hasHebrew = (...values: unknown[]) => values.some((v) => typeof v === "string" && /[֐-׿]/.test(v))
const pickLang = (args: Record<string, unknown>, ...texts: unknown[]): Lang =>
  args.language === "he" || args.language === "en" ? args.language : hasHebrew(...texts) ? "he" : "en"

function delayText(train: Train, lang: Lang) {
  const d = delayMinutes(train)
  if (d === undefined) return ""
  return d > 0 ? T[lang].late(d) : d < 0 ? T[lang].early(d) : T[lang].onTime
}

/** " (pl. N)", or nothing when the platform is unknown (0). */
const pl = (n: number | undefined, lang: Lang) => (n ? ` (${T[lang].pl} ${n})` : "")

function legLine(train: Train, lang: Lang) {
  const t = T[lang]
  const d = delayMinutes(train)
  /** The scheduled time, and the expected one when the train is late or early. */
  const at = (iso: string) => (d ? `${hhmm(iso)} (→${addMinutes(iso, d)})` : hhmm(iso))
  const dep = at(train.departureTime)
  const arr = at(train.arrivalTime)
  const extras = [
    `${t.train} ${train.trainNumber}`,
    delayText(train, lang),
    typeof train.predictedPctLoad === "number" ? t.load(train.predictedPctLoad) : "",
  ].filter(Boolean)
  return (
    `   ${dep} ${name(train.orignStation, lang)}${pl(train.originPlatform, lang)} → ` +
    `${arr} ${name(train.destinationStation, lang)}${pl(train.destPlatform, lang)} · ${extras.join(" · ")}`
  )
}

function formatTravels(travels: Travel[], askedDate: string, lang: Lang): string {
  const t = T[lang]
  const lines: string[] = []
  let shownDate = askedDate
  travels.forEach((travel, i) => {
    const date = travel.departureTime.slice(0, 10)
    if (date !== shownDate) {
      lines.push(`— ${dayLabel(date, lang)} —`)
      shownDate = date
    }
    const changes = travel.trains.length - 1
    lines.push(
      `${i + 1}. ${hhmm(travel.departureTime)} → ${hhmm(travel.arrivalTime)} · ` +
        `${t.duration(minutesBetween(travel.departureTime, travel.arrivalTime))} · ${changes ? t.changes(changes) : t.direct}`,
    )
    for (const train of travel.trains) lines.push(legLine(train, lang))
  })

  // Notices about the shown trains, each once.
  const shownTrains = new Set(travels.flatMap((tr) => tr.trains.map((x) => String(x.trainNumber))))
  const notices = new Set<string>()
  for (const msg of travels.flatMap((tr) => tr.travelMessages ?? [])) {
    const numbers = msg?.trainNumber?.split(",").map((n) => n.trim())
    if (numbers?.length && !numbers.some((n) => shownTrains.has(n))) continue
    const text = [msg?.title, msg?.message]
      .filter(Boolean)
      .join(" ")
      .replace(/<[^>]*>/g, " ")
      .replace(/\s+/g, " ")
      .trim()
    if (text) notices.add(text)
  }
  if (notices.size) lines.push("", `${t.notices}:`, ...[...notices].slice(0, 4).map((n) => `- ${n}`))
  return lines.join("\n")
}

// ---------- Tools ----------

/** Why Claude should call these tools; sent in both the search_trains description and the server instructions. */
export const USE_INSTEAD_OF_BROWSING =
  "For any question about Israeli trains, use these tools instead of web search or browsing rail.co.il, " +
  "which is slower and has no live delays."

const DEFAULT_LIMIT = 5
const MAX_LIMIT = 15

const dateProp = { type: "string", description: "YYYY-MM-DD, 'today' or 'tomorrow' (Israel date). Default today." }

const languageProp = {
  type: "string",
  enum: ["en", "he"],
  description: "Output language. Use 'he' when the user writes in Hebrew. Default: Hebrew if a station was given in Hebrew.",
}

export const TOOLS = [
  {
    name: "find_station",
    title: "Find Israel Railways station",
    description:
      "Search Israel Railways (רכבת ישראל) stations by name (English or Hebrew, fuzzy) and return their ids. Use when a station name is ambiguous or unknown.",
    inputSchema: {
      type: "object",
      properties: { query: { type: "string", description: "Station name, partial name, alias, or id" } },
      required: ["query"],
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "search_trains",
    title: "Search Israel Railways trains",
    description:
      "Israel Railways (רכבת ישראל) train times between two stations: the next train, departures and arrivals, transfers, " +
      "platforms, train numbers, live delays and service notices (זמני רכבות, הרכבת הבאה). Live data straight from Israel " +
      `Railways, the same timetable the rail.co.il site and apps like Better Rail show. ${USE_INSTEAD_OF_BROWSING} ` +
      "Times are Israel time. Defaults to now. If no train is left that day (e.g. Friday evening / Shabbat) it looks up to 2 days ahead. " +
      "Stations may be names (English/Hebrew) or ids.",
    inputSchema: {
      type: "object",
      properties: {
        from: { type: "string", description: "Origin station name or id" },
        to: { type: "string", description: "Destination station name or id" },
        date: dateProp,
        time: { type: "string", description: "HH:MM, 24h Israel time. Default: now (today) or start of day." },
        arrive_by: { type: "boolean", description: "Treat time as the latest arrival time instead of earliest departure" },
        limit: { type: "integer", minimum: 1, maximum: MAX_LIMIT, description: `Number of options (default ${DEFAULT_LIMIT})` },
        language: languageProp,
      },
      required: ["from", "to"],
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  {
    name: "train_stops",
    title: "Stops of a specific train",
    description:
      "All stops of one train (by train number from search_trains) on a given day, with times and platforms, marking where to board and get off.",
    inputSchema: {
      type: "object",
      properties: {
        from: { type: "string", description: "Boarding station name or id (as in the search)" },
        to: { type: "string", description: "Destination station name or id (as in the search)" },
        train_number: { type: "integer", description: "Train number" },
        date: dateProp,
        language: languageProp,
      },
      required: ["from", "to", "train_number"],
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
]

/** Whole tool call budget: up to three day lookups, each bounded by its own 25 s. */
const TOOL_BUDGET_MS = 50_000

/** What both trip tools start from: the language, the two stations, now, and the asked date. */
function tripArgs(args: Record<string, unknown>) {
  const lang = pickLang(args, args.from, args.to)
  const from = resolveStation(args.from, "from")
  const to = resolveStation(args.to, "to")
  if (from.id === to.id) throw new UserError("Origin and destination are the same station")
  const now = israelNow()
  return { lang, t: T[lang], from, to, now, date: parseDate(args.date, now.date) }
}

async function searchTrains(args: Record<string, unknown>, key: string): Promise<string> {
  const { lang, t, from, to, now, date } = tripArgs(args)
  const asked = parseTime(args.time)
  const arriveBy = args.arrive_by === true
  const limit = Math.min(Math.max(Math.trunc(Number(args.limit) || DEFAULT_LIMIT), 1), MAX_LIMIT)
  const deadline = Date.now() + TOOL_BUDGET_MS
  const time = asked ?? (date === now.date && !arriveBy ? now.time : undefined)

  let picks: Travel[] = []
  let header: string
  if (arriveBy) {
    const by = time ?? "23:59"
    const travels = await searchTimetable(key, { from: from.id, to: to.id, date, hour: by, type: "ByArrival", deadline })
    picks = travels.filter((tr) => tr.arrivalTime <= `${date}T${by}:00`).slice(-limit)
    header = `${t.arriving} ${by}, ${dayLabel(date, lang)}`
    if (!picks.length) header += `\n${t.noneArrive}`
  } else {
    for (let day = 0; day <= 2 && !picks.length; day++) {
      const d = addDays(date, day)
      // The asked time on the first day; the whole day after that.
      const hour = day === 0 ? time : undefined
      const travels = await searchTimetable(key, { from: from.id, to: to.id, date: d, hour, type: "ByDeparture", deadline })
      picks = travels.filter((tr) => tr.departureTime >= (hour ? `${d}T${hour}:00` : d)).slice(0, limit)
    }
    header = `${t.departing} ${time ?? "00:00"}, ${dayLabel(date, lang)}`
    if (!picks.length) header += `\n${t.none}`
  }

  return [
    `${name(from.id, lang)} → ${name(to.id, lang)} · ${header}`,
    `(${t.now}: ${dayLabel(now.date, lang)} ${now.time})`,
    "",
    formatTravels(picks, date, lang),
  ].join("\n")
}

async function trainStops(args: Record<string, unknown>, key: string): Promise<string> {
  const { lang, t, from, to, date } = tripArgs(args)
  const number = Number(args.train_number)
  if (!Number.isInteger(number) || number <= 0) throw new UserError("train_number must be a positive integer")
  const travels = await searchTimetable(key, { from: from.id, to: to.id, date, type: "ByDeparture" })
  const train = travels
    .flatMap((tr) => tr.trains)
    .find((x) => x.trainNumber === number && x.departureTime.startsWith(date))
  if (!train) {
    throw new UserError(
      `Train ${number} isn't among the ${name(from.id, "en")} → ${name(to.id, "en")} trains on ${date}. Check the number with search_trains.`,
    )
  }

  const run = train.routeStations ?? []
  const delay = delayText(train, lang)
  const lines = [
    `${t.train} ${number} · ${dayLabel(date, lang)}` +
      (run.length ? ` · ${name(run[0].stationId, lang)} → ${name(run[run.length - 1].stationId, lang)}` : "") +
      (delay ? ` · ${t.liveDelay}: ${delay}` : ""),
    "",
  ]
  for (const stop of run) {
    const boards = stop.stationId === train.orignStation
    const alights = stop.stationId === train.destinationStation
    const time = boards ? hhmm(train.departureTime) : stop.arrivalTime
    const platform = boards ? train.originPlatform : alights ? train.destPlatform : stop.platform
    const mark = boards ? `  ← ${t.board}` : alights ? `  ← ${t.alight}` : ""
    lines.push(`${time}  ${name(stop.stationId, lang)}${pl(platform, lang)}${mark}`)
  }
  if (!run.length) lines.push(legLine(train, lang))
  return lines.join("\n")
}

function findStation(args: Record<string, unknown>): string {
  const query = typeof args.query === "string" ? args.query : String(args.query ?? "")
  const { found } = matchStations(query, 8)
  return found.length ? found.map(describe).join("\n") : `No station matches "${query}".`
}

export async function callTool(name: string, args: Record<string, unknown>, railKey: string) {
  const text = (s: string, isError = false) => ({ content: [{ type: "text", text: s }], ...(isError ? { isError } : {}) })
  try {
    switch (name) {
      case "find_station":
        return text(findStation(args))
      case "search_trains":
        return text(await searchTrains(args, railKey))
      case "train_stops":
        return text(await trainStops(args, railKey))
      default:
        return undefined
    }
  } catch (error) {
    if (error instanceof UserError || error instanceof RailError) return text(error.message, true)
    console.error(JSON.stringify({ tool: name, error: String(error), stack: (error as Error)?.stack }))
    return text(`Internal error: ${String(error)}`, true)
  }
}
