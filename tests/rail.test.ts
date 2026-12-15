import assert from "node:assert/strict"
import { test } from "node:test"
import { cacheFriendlyHour, delayMinutes, parseHour, type Train } from "../src/rail.ts"

test("parseHour normalizes valid times and rejects others", () => {
  assert.equal(parseHour("9:05"), "09:05")
  assert.equal(parseHour(" 23:59 "), "23:59")
  assert.equal(parseHour("24:00"), undefined)
  assert.equal(parseHour("12:60"), undefined)
  assert.equal(parseHour("noon"), undefined)
})

test("cacheFriendlyHour asks at noon, except before 04:00", () => {
  assert.equal(cacheFriendlyHour("08:15"), "12:00")
  assert.equal(cacheFriendlyHour("23:55"), "12:00")
  assert.equal(cacheFriendlyHour("04:00"), "12:00")
  assert.equal(cacheFriendlyHour("03:59"), "03:59")
  assert.equal(cacheFriendlyHour("00:00"), "00:00")
})

const train = (extra: Partial<Train>): Train => ({
  trainNumber: 132,
  orignStation: 3700,
  destinationStation: 2300,
  originPlatform: 1,
  destPlatform: 1,
  departureTime: "2026-12-15T21:58:00",
  arrivalTime: "2026-12-15T22:49:00",
  routeStations: [4600, 3600, 3700, 2800, 2300].map((stationId) => ({ stationId, arrivalTime: "21:00", platform: 1 })),
  ...extra,
})

test("delayMinutes prefers trainPosition.calcDiffMinutes", () => {
  assert.equal(delayMinutes(train({ trainPosition: { calcDiffMinutes: 2 }, etaDiffTimes: [{ stationId: 3700, difMin: 5 }] })), 2)
})

test("delayMinutes reads the boarding station from etaDiffTimes", () => {
  assert.equal(delayMinutes(train({ trainPosition: null, etaDiffTimes: [{ stationId: 3700, difMin: 4.4 }] })), 4)
})

test("delayMinutes falls back to the closest station before, then after", () => {
  const eta = [
    { stationId: 4600, difMin: 1 },
    { stationId: 3600, difMin: 3 },
    { stationId: 2300, difMin: 7 },
  ]
  assert.equal(delayMinutes(train({ etaDiffTimes: eta })), 3)
  assert.equal(delayMinutes(train({ etaDiffTimes: [{ stationId: 2800, difMin: 6 }] })), 6)
})

test("delayMinutes is undefined without live data", () => {
  assert.equal(delayMinutes(train({ trainPosition: null, etaDiffTimes: [] })), undefined)
})
