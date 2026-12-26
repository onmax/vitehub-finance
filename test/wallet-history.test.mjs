import assert from "node:assert/strict"
import { registerHooks } from "node:module"
import test from "node:test"

const reads = []
globalThis.walletCache = {
  async get(key) {
    reads.push(key)
    if (key === "price-history:EUR:XRP") return [null, { at: Date.now(), prices: { "2026-01-03": 3, "2026-01-01": 1 } }]
    if (key === "price:EUR:BTC") return [null, { at: Date.now(), price: 5 }]
    return [null, null]
  },
}
const mocks = {
  "vite-hub/kv": "export const kv = globalThis.walletCache",
  "vite-hub/env": "export const useServerEnv = () => ({ coingecko: {} })",
  "evlog": "export const log = { warn() {} }",
  "../providers/types": "export const USER_AGENT = 'test'",
  "./fx": "export const rates = () => ({})",
}
registerHooks({
  resolve(specifier, context, next) {
    if (specifier in mocks) return { url: `data:text/javascript,${encodeURIComponent(mocks[specifier])}`, shortCircuit: true }
    if (specifier === "#shared/money") return next("../../shared/money.ts", context)
    if (specifier === "./dates") return next("./dates.ts", context)
    return next(specifier, context)
  },
})
const { valueCoinTransactions, closingPrices } = await import("../server/utils/prices.ts")
const { quantityTimeline, valueTimeline } = await import("../server/utils/holdings-history.ts")

test("older transactions, gaps and dates after the last quote use history without a spot lookup", async () => {
  reads.length = 0
  const rows = ["2020-01-01", "2026-01-02", "2026-01-03", "2026-01-04"].map(date => ({ date, symbol: "xrp", quantity: 2 }))
  assert.deepEqual((await valueCoinTransactions(rows, "EUR")).map(row => row.amountMinor), [200, 200, 600, 600])
  assert.deepEqual(reads, ["price-history:EUR:XRP"])
  const close = await closingPrices(["XRP"], "EUR")
  assert.equal(close("XRP", "2026-01-02"), 3)
  assert.equal(close("XRP", "2020-01-01"), 1)
})

test("only the coin whose history failed needs today's price", async (t) => {
  reads.length = 0
  t.mock.method(globalThis, "fetch", async () => { throw new Error("offline") })
  t.mock.method(console, "warn", () => {})
  const rows = ["XRP", "BTC"].map(symbol => ({ date: "2026-01-01", symbol, quantity: 2 }))
  assert.deepEqual((await valueCoinTransactions(rows, "EUR")).map(row => row.amountMinor), [200, 1000])
  assert.deepEqual(reads, ["price-history:EUR:XRP", "price-history:EUR:BTC", "price:EUR:BTC"])
})

test("a busy day retains every movement and a missing price leaves that day out", () => {
  const changes = Array.from({ length: 2000 }, () => ({ date: "2026-01-02", symbol: "xrp", quantity: 1 }))
  const timeline = quantityTimeline([{ symbol: "XRP", quantity: 2001 }], { since: null, changes }, "2026-01-03", "2025-01-03")
  assert.deepEqual(timeline, [
    { date: "2026-01-01", quantities: { XRP: 1 } },
    { date: "2026-01-02", quantities: { XRP: 2001 } },
  ])
  assert.deepEqual(valueTimeline(timeline, () => null, 2), [])
})
