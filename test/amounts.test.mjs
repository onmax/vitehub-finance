import assert from "node:assert/strict"
import { registerHooks } from "node:module"
import test from "node:test"
import { formatMoney, parseAmount } from "../shared/money.ts"

const aliases = registerHooks({
  resolve(specifier, context, next) {
    return next(specifier === "#shared/money" ? new URL("../shared/money.ts", import.meta.url).href : specifier, context)
  },
})
const { guessCsvColumns, mapCsvRows, suggestCsvMapping } = await import("../app/utils/csv.ts")
aliases.deregister()

test("pasting a displayed expense preserves its sign", () => {
  for (const locale of ["en-US", "es-ES"]) {
    assert.equal(parseAmount(formatMoney(-123456, "EUR", { locale })), -1234.56)
  }
  assert.equal(parseAmount("12,50−"), -12.5)
  assert.equal(parseAmount("−"), null)
})

test("a headerless bank export with minus signs imports as spending", () => {
  const { rows, mapping } = suggestCsvMapping("2026-03-01;−12,50 €;Lunch\n2026-03-02;−8,00 €;Bus")
  assert.equal(mapping.amount, 1)
  assert.equal(mapping.decimal, "auto")
  assert.deepEqual(mapCsvRows(rows, mapping).map((entry) => entry.row.amount), [-12.5, -8])
})

test("column detection handles a large bank export without a header", () => {
  const rows = Array(200_000).fill(["2026-03-01", "-1.50", "Bus"])
  const columns = guessCsvColumns(rows, false)
  assert.equal(columns.date, 0)
  assert.equal(columns.amount, 1)
  assert.equal(columns.description, 2)
})
