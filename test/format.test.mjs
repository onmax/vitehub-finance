import assert from "node:assert/strict"
import { registerHooks } from "node:module"
import test from "node:test"
import { FORMAT_LOCALES } from "../shared/locale.ts"

const activeLocale = { value: "en" }
globalThis.formatLocale = () => FORMAT_LOCALES[activeLocale.value]
globalThis.testLocale = activeLocale
globalThis.translate = key => key
const aliases = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "../lib/i18n") return next("data:text/javascript,export const activeLocale = globalThis.testLocale, currentFormatLocale = globalThis.formatLocale", context)
    return next(specifier, context)
  },
})
const { formatCoins, formatCount, formatDate, formatDateTime, formatDay, formatMonth, formatPercent, formatQuantity, timeAgo } = await import("../app/utils/format.ts")
aliases.deregister()

test("changing language updates grouping, exact coin fractions and month names", () => {
  for (const language of [...Object.keys(FORMAT_LOCALES), "en"]) {
    activeLocale.value = language
    const locale = FORMAT_LOCALES[language]
    const numbers = new Intl.NumberFormat(locale)
    const mark = numbers.formatToParts(1.5).find(part => part.type === "decimal").value
    assert.equal(formatCoins("-12345678901234567890.123459", 5), `−${numbers.format(12345678901234567890n)}${mark}12345`)
    assert.equal(formatCoins("-0.000000001"), "−0")
    assert.equal(formatCount(123456), numbers.format(123456))
    assert.equal(formatDate("2024-03-19"), new Intl.DateTimeFormat(locale, {
      day: "numeric", month: language === "es" ? "long" : "short", year: "numeric",
    }).format(new Date(2024, 2, 19)))
  }
})

test("holding quantities and shares keep their precision, signs and locale across rows", t => {
  const NumberFormat = Intl.NumberFormat
  let created = 0
  t.mock.method(Intl, "NumberFormat", function (...args) {
    created++
    return new NumberFormat(...args)
  })
  for (const language of [...Object.keys(FORMAT_LOCALES), "en"]) {
    activeLocale.value = language
    const locale = FORMAT_LOCALES[language]
    const quantity = new NumberFormat(locale, { maximumSignificantDigits: 8 })
    const start = created
    for (const value of [0, -0.0000000123456789, 12345678.91, 0.12345]) {
      assert.equal(formatQuantity(value), quantity.format(value))
      for (const [signed, digits] of [[false, 1], [true, 1], [false, 0]]) {
        const percent = new NumberFormat(locale, { style: "percent", maximumFractionDigits: digits, signDisplay: signed ? "exceptZero" : "auto" })
        assert.equal(formatPercent(value, { signed, digits }), percent.format(value).replace("-", "−"))
      }
    }
    assert.equal(created - start, 4)
  }
  for (const value of [null, Infinity, NaN]) assert.equal(formatPercent(value), null)
})

test("sync labels share a formatter until the language changes", t => {
  const RelativeTimeFormat = Intl.RelativeTimeFormat
  let created = 0
  t.mock.method(Intl, "RelativeTimeFormat", function (...args) {
    created++
    return new RelativeTimeFormat(...args)
  })
  t.mock.timers.enable({ apis: ["Date"], now: new Date(2026, 0, 15, 12) })
  for (const language of [...Object.keys(FORMAT_LOCALES), "en"]) {
    activeLocale.value = language
    const expected = new RelativeTimeFormat(FORMAT_LOCALES[language], { numeric: "auto" })
    const start = created
    assert.equal(timeAgo(null), "never")
    assert.equal(timeAgo(new Date()), "justNow")
    const old = new Date(Date.now() - 7 * 86_400_000)
    assert.equal(timeAgo(old), formatDate(old))
    assert.equal(created, start)
    assert.equal(timeAgo(new Date(Date.now() - 60_000)), expected.format(-1, "minute"))
    assert.equal(timeAgo(new Date(Date.now() - 7_200_000).toISOString()), expected.format(-2, "hour"))
    assert.equal(timeAgo(new Date(Date.now() - 86_400_000)), expected.format(-1, "day"))
    assert.equal(created, start + 1)
  }
})

test("warm formatters follow the local zone across midnight and both DST transitions", t => {
  const previous = process.env.TZ
  t.after(() => {
    if (previous === undefined) delete process.env.TZ
    else process.env.TZ = previous
  })
  activeLocale.value = "es"
  for (const zone of ["Europe/Madrid", "America/New_York", "Asia/Kathmandu"]) {
    process.env.TZ = zone
    const expected = new Intl.DateTimeFormat("es-ES", { day: "numeric", month: "long", hour: "2-digit", minute: "2-digit" })
    for (const iso of ["2024-03-31T00:59Z", "2024-03-31T01:00Z", "2024-10-27T00:59Z", "2024-10-27T01:00Z", "2024-12-31T23:59Z"])
      assert.equal(formatDateTime(iso), expected.format(new Date(iso)))
  }
})

test("relative labels and abbreviated dates follow the year rollover", t => {
  activeLocale.value = "en"
  t.mock.timers.enable({ apis: ["Date"], now: new Date(2025, 11, 31, 12) })
  const day = () => formatDay("2026-01-01", { relative: false })
  const month = () => formatMonth("2026-01", "short")
  assert.equal(formatDay("2026-01-01"), "tomorrow")
  assert.match(day(), /2026/)
  assert.match(month(), /2026/)
  t.mock.timers.tick(86_400_000)
  assert.equal(formatDay("2026-01-01"), "today")
  assert.equal(formatDay("2025-12-31"), "yesterday")
  assert.doesNotMatch(day(), /2026/)
  assert.doesNotMatch(month(), /2026/)
})
