import assert from "node:assert/strict"
import { registerHooks } from "node:module"
import test from "node:test"

const aliases = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "../lib/i18n") return next("data:text/javascript,export const activeLocale = { value: 'en' }, currentFormatLocale = () => 'en-GB'", context)
    return next(specifier, context)
  },
})
const { datePresets } = await import("../app/utils/format.ts")
aliases.deregister()

const ranges = () => Object.fromEntries(datePresets().map(preset => [preset.key, [preset.from, preset.to]]))

test("the date presets follow the clock past midnight, a new month and a new year", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date(2026, 11, 31, 23, 59) })
  assert.deepEqual(ranges(), {
    thisMonth: ["2026-12-01", ""],
    lastMonth: ["2026-11-01", "2026-11-30"],
    last30Days: ["2026-12-02", ""],
    last90Days: ["2026-10-03", ""],
    thisYear: ["2026-01-01", ""],
  })
  t.mock.timers.tick(2 * 60_000)
  assert.deepEqual(ranges(), {
    thisMonth: ["2027-01-01", ""],
    lastMonth: ["2026-12-01", "2026-12-31"],
    last30Days: ["2026-12-03", ""],
    last90Days: ["2026-10-04", ""],
    thisYear: ["2027-01-01", ""],
  })
})
