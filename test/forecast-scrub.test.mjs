import assert from "node:assert/strict"
import test from "node:test"
import { nearestForecastDay } from "../app/utils/forecast-scrub.ts"

test("scrubbing clamps to the chart and picks the earlier day halfway across a gap", () => {
  const times = ["2028-02-26", "2028-02-29", "2028-03-01"].map(Date.parse)
  const middle = Date.parse("2028-02-27T12:00Z")
  assert.equal(nearestForecastDay(times, times[0] - 1), 0)
  assert.equal(nearestForecastDay(times, middle), 0)
  assert.equal(nearestForecastDay(times, middle + 1), 1)
  assert.equal(nearestForecastDay(times, times[1]), 1)
  assert.equal(nearestForecastDay(times, times[2] + 1), 2)
  assert.equal(nearestForecastDay([times[0]], times[2]), 0)
})

test("a year of daily points takes logarithmic work per pointer move", () => {
  let reads = 0
  const times = Array.from({ length: 546 }, (_, i) => Date.UTC(2026, 0, i + 1))
  const tracked = new Proxy(times, {
    get(target, key) {
      if (key !== "length") reads++
      return target[key]
    },
  })
  for (const [index, time] of times.entries()) {
    reads = 0
    assert.equal(nearestForecastDay(tracked, time + 12 * 3600000), index)
    assert.ok(reads <= 2 * Math.ceil(Math.log2(times.length)))
  }
})
