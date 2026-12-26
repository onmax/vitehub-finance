import assert from "node:assert/strict"
import test from "node:test"
import { CURRENCIES, convertWithRates, currencyDigits, formatMoney } from "../shared/money.ts"

test("a 90-day history reuses currency precision and repeated labels reuse their formatter", async (t) => {
  const money = await import("../shared/money.ts?history")
  const format = t.mock.method(Intl, "NumberFormat")
  for (let day = 1; day <= 90; day++) {
    const minor = money.convertWithRates({ JPY: 160 }, day * 160, "JPY", "EUR")
    assert.equal(minor, day * 100)
    money.formatMoney(minor, "EUR", { locale: "es-ES", signed: true })
  }
  assert.equal(format.mock.callCount(), 3)

  for (const currency of Intl.supportedValuesOf("currency")) money.formatMoney(100, currency)
  const before = format.mock.callCount()
  money.formatMoney(100, "EUR", { locale: "es-ES", signed: true })
  assert.ok(format.mock.callCount() > before)
})

test("formatting keeps currency precision, locale, sign and rounding independent", () => {
  for (const currency of [...CURRENCIES, "kwd", "CLF", "ZZZ"]) {
    const digits = new Intl.NumberFormat("en", { style: "currency", currency }).resolvedOptions().maximumFractionDigits
    assert.equal(currencyDigits(currency), digits)
    for (const locale of [undefined, "en-US", "es-ES", "fr-FR", "de-DE", "pt-PT"]) {
      for (const signed of [true, false]) {
        for (const compact of [true, false]) {
          const expected = new Intl.NumberFormat(locale, {
            style: "currency", currency, useGrouping: "always", signDisplay: signed ? "exceptZero" : "auto",
            ...(compact && { minimumFractionDigits: 0, maximumFractionDigits: 0 }),
          })
          for (const minor of [123456, -123456, 0, -0, Number.MAX_SAFE_INTEGER]) {
            assert.equal(formatMoney(minor, currency, { locale, signed, compact }), expected.format(minor / 10 ** digits).replace("-", "−"))
          }
        }
      }
    }
  }
})

test("invalid inputs still throw after valid calls and missing rates still skip conversion", () => {
  formatMoney(100, "EUR")
  for (let i = 0; i < 2; i++) {
    assert.throws(() => formatMoney(100, "EU"), RangeError)
    assert.throws(() => formatMoney(100, "EUR", { locale: "" }), RangeError)
  }
  assert.equal(convertWithRates({}, 100, "USD", "EUR"), null)
  assert.equal(convertWithRates({}, 100, "JPY", "JPY"), 100)
})
