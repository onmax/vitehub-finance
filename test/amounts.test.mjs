import assert from "node:assert/strict"
import { registerHooks } from "node:module"
import test from "node:test"
import { formatMoney, parseAmount } from "../shared/money.ts"

const aliases = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "#shared/import") return next(new URL("../shared/import.ts", import.meta.url).href, context)
    if (specifier === "@vitehub-finance/banking") return next(new URL("../packages/banking/src/index.ts", import.meta.url).href, context)
    return next(specifier === "#shared/money" ? new URL("../shared/money.ts", import.meta.url).href : specifier, context)
  },
})
const { csvRowError, detectCsvDelimiter, detectCsvHeader, guessCsvColumns, mapCsvRows, suggestCsvMapping } = await import("../app/utils/csv.ts")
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

test("the CSV preview uses the account's minor units for each imported amount", () => {
  for (const [currency, input, minor] of [["JPY", "-500", -500], ["JPY", "-1.5", -2], ["EUR", "1.005", 101], ["KWD", "12.345", 12345]]) {
    const { rows, mapping } = suggestCsvMapping(`Date;Amount;Description\n2026-03-01;${input};Bus`)
    const [entry] = mapCsvRows(rows, { ...mapping, decimal: "." }, currency)
    assert.equal(entry.amountMinor, minor, currency)
    assert.equal(entry.row.amount, Number(input))
  }
})

test("auto detection keeps a third decimal for dinars and grouping for euros", () => {
  const { rows, mapping } = suggestCsvMapping("Date;Debit;Credit;Description\n2026-03-01;0,007;;Bus\n2026-03-02;;12,345;Refund")
  const dinars = mapCsvRows(rows, mapping, "BHD")
  assert.deepEqual(dinars.map((entry) => entry.row.amount), [-0.007, 12.345])
  assert.deepEqual(dinars.map((entry) => entry.amountMinor), [-7, 12345])
  assert.deepEqual(mapCsvRows(rows, mapping, "EUR").map((entry) => entry.row.amount), [-7, 12345])
})

test("CSV delimiter detection counts the first 20 nonblank lines", () => {
  const sample = "\uFEFF" + "  \r\n".repeat(25) + 'Date;"Details, with commas";Amount\r\n'.repeat(20)
  assert.equal(detectCsvDelimiter(sample + "a,b,c,d,e,f,g,h,i,j,k,l,m,n,o\n".repeat(100)), ";")
  assert.equal(detectCsvDelimiter("  \n\r\n"), ",")
  assert.equal(detectCsvDelimiter('a|b|c\n1|"two\nlines"|3'), "|")
  assert.equal(detectCsvDelimiter("a\tb\tc\n1\t2\t3"), "\t")
})

test("CSV header detection checks only the five rows after the first", () => {
  const label = ["Date", "Amount"]
  const data = ["2026-03-01", "12.00"]
  assert.equal(detectCsvHeader([]), false)
  assert.equal(detectCsvHeader([label]), false)
  assert.equal(detectCsvHeader([data, data]), false)
  assert.equal(detectCsvHeader([...Array(5).fill(label), data]), true)
  assert.equal(detectCsvHeader([...Array(6).fill(label), data]), false)
})

test("CSV errors are translated only for displayed rows, including after a mapping change", (t) => {
  const { rows, mapping } = suggestCsvMapping([
    "Date;Amount;Description",
    "2026-03-01 10:30;12.34;Card   purchase",
    ";1.00;Bus",
    "2026-02-29;1.00;Bus",
    "2026-03-01;bad;Bus",
    "2026-03-01;1.00;",
    ...Array(500).fill("invalid;1.00;Bus"),
  ].join("\n"))
  mapping.dateFormat = "YYYY-MM-DD"
  const calls = []
  globalThis.translate = (...args) => calls.push(args)
  t.after(() => { delete globalThis.translate })
  const wrong = mapCsvRows(rows, { ...mapping, date: 2 })
  const parsed = mapCsvRows(rows, mapping)
  assert.equal(calls.length, 0)
  assert.equal(parsed.filter(row => row.ok).length, 1)
  assert.equal(parsed[0].row.date, "2026-03-01")
  csvRowError(wrong[0])
  parsed.slice(1, 5).forEach(csvRowError)
  assert.deepEqual(calls, [
    ["isnTADate", { value1: "Card purchase", value2: "YYYY-MM-DD" }],
    ["noDate"],
    ["isnTADate", { value1: "2026-02-29", value2: "YYYY-MM-DD" }],
    ["noAmount"],
    ["noDescription"],
  ])
})
