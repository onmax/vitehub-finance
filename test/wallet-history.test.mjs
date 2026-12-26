import assert from "node:assert/strict"
import { registerHooks } from "node:module"
import test from "node:test"

const reads = []
globalThis.walletCache = {
  async set() { return [null] },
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
const { valueCoinTransactions, closingPrices, quotes } = await import("../server/utils/prices.ts")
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

test("Kraken's whole ticker matches individual quotes, including legacy codes and unsupported pairs", async (t) => {
  const pairs = {
    XBTUSD: "XXBTZUSD", ETHUSD: "XETHZUSD", DOGEUSD: "XDGUSD", XRPUSD: "XXRPZUSD", USDTUSD: "USDTZUSD",
    XLMUSD: "XXLMZUSD", ZECUSD: "XZECZUSD", LTCUSD: "XLTCZUSD", ETCUSD: "XETCZUSD", XMRUSD: "XXMRZUSD",
    MLNUSD: "XMLNZUSD", XTZUSD: "XTZUSD", ZETAUSD: "ZETAUSD", "2ZUSD": "2ZUSD", DOGUSD: "DOGUSD",
  }
  const symbols = [...Object.keys(pairs).map(pair => pair === "XBTUSD" ? "BTC" : pair.slice(0, -3)), "UNKNOWN", "BAD", "ZERO"]
  const ticker = Object.fromEntries(Object.values(pairs).map((key, index) => [key, { c: [String(index + 1)] }]))
  Object.assign(ticker, { XXBTZEUR: { c: ["999"] }, BADUSD: { c: ["nan"] }, ZEROUSD: { c: ["0"] } })
  let calls = 0
  t.mock.method(globalThis, "fetch", async url => {
    if (url.includes("coingecko")) return Response.json({})
    calls++
    const pair = new URL(url).searchParams.get("pair")
    if (!pair) return Response.json({ result: ticker })
    const key = pairs[pair] ?? pair
    return Response.json(ticker[key] ? { result: { [key]: ticker[key] } } : { error: ["EQuery:Unknown asset pair"] })
  })
  const single = {}
  for (const symbol of symbols) Object.assign(single, await quotes([symbol], "USD"))
  assert.equal(calls, symbols.length)
  assert.equal(single.BTC, 1)
  assert.equal(single.UNKNOWN, null)
  assert.equal(single.BAD, null)
  assert.equal(single.ZERO, null)
  assert.deepEqual(await quotes(symbols, "USD"), single)
  assert.equal(calls, symbols.length + 1)
})

test("a slow Kraken snapshot prices a large account once and leaves CoinGecko quotes alone", async (t) => {
  const symbols = Array.from({ length: 500 }, (_, i) => "TOKEN" + i)
  const ticker = Object.fromEntries(symbols.map((symbol, i) => [symbol + "EUR", { c: [String(i + 1)] }]))
  let calls = 0
  t.mock.method(globalThis, "fetch", async (url, { signal }) => {
    if (url.includes("coingecko")) return Response.json({ token0: { eur: 99 } })
    calls++
    assert.ok(signal instanceof AbortSignal)
    await new Promise(resolve => setTimeout(resolve, 30))
    return Response.json({ result: ticker })
  })
  const prices = await quotes(symbols, "EUR")
  assert.equal(calls, 1)
  assert.deepEqual(Object.values(prices), symbols.map((_, i) => i ? i + 1 : 99))
})

test("a dropped Kraken snapshot keeps stale prices and leaves the next sync free to retry", async (t) => {
  const symbols = Array.from({ length: 100 }, (_, i) => "TOKEN" + i)
  t.mock.method(walletCache, "get", async () => [null, { at: 0, price: 42 }])
  const write = t.mock.method(walletCache, "set")
  let calls = 0
  t.mock.method(globalThis, "fetch", async url => {
    if (url.includes("coingecko")) return Response.json({})
    calls++
    if (calls <= 2) throw new TypeError("connection dropped")
    return Response.json({ result: { TOKEN0EUR: { c: ["77"] } } })
  })
  const prices = await quotes(symbols, "EUR")
  assert.equal(calls, 2)
  assert.equal(write.mock.callCount(), 0)
  assert.deepEqual(Object.values(prices), symbols.map(() => 42))
  assert.equal((await quotes(symbols, "EUR")).TOKEN0, 77)
  assert.equal(calls, 3)
})

test("new Kraken markets can use plain keys for assets with legacy USD keys", async (t) => {
  const market = { XBTCHF: { c: ["10"] }, ETHCHF: { c: ["2"] }, XDGCHF: { c: ["0.1"] }, XXBTZUSD: { c: ["11"] } }
  t.mock.method(globalThis, "fetch", async url => Response.json(url.includes("coingecko") ? {} : { result: market }))
  const prices = await quotes(["BTC", "ETH", "DOGE", "XBT", "XDG", "A", "B", "C", "D", "E"], "CHF")
  assert.deepEqual(prices, { BTC: 10, ETH: 2, DOGE: 0.1, XBT: 10, XDG: 0.1, A: null, B: null, C: null, D: null, E: null })
})

test("one dropped snapshot with a cold cache recovers under the original deadline", async (t) => {
  const symbols = Array.from({ length: 150 }, (_, i) => "TOKEN" + i)
  const ticker = Object.fromEntries(symbols.map(symbol => [symbol + "EUR", { c: ["5"] }]))
  const signals = []
  t.mock.method(globalThis, "fetch", async (url, { signal }) => {
    if (url.includes("coingecko")) return Response.json({})
    signals.push(signal)
    if (signals.length === 1) throw new TypeError("connection dropped")
    return Response.json({ result: ticker })
  })
  assert.deepEqual(Object.values(await quotes(symbols, "EUR")), symbols.map(() => 5))
  assert.equal(signals.length, 2)
  assert.ok(signals[0] instanceof AbortSignal)
  assert.equal(signals[1], signals[0])
})

test("Kraken errors never trigger per-pair retries or interfere with metal cache writes", async (t) => {
  const symbols = Array.from({ length: 10 }, (_, i) => "TOKEN" + i)
  t.mock.method(walletCache, "get", async () => [null, { at: 0, price: 42 }])
  const write = t.mock.method(walletCache, "set")
  let response
  let calls = 0
  t.mock.method(globalThis, "fetch", async url => {
    if (url.includes("coingecko")) return Response.json({})
    if (url.includes("gold-api")) return Response.json({ price: null })
    calls++
    return response
  })
  for (response of [
    new Response(null, { status: 429 }), new Response("{"), Response.json({ error: ["EAPI:Rate limit exceeded"], result: { TOKEN0USD: { c: ["1"] } } }),
    Response.json({ result: { TOKEN0USD: { c: ["nan"] } } }),
    Response.json(null), Response.json({}), Response.json({ result: {} }), Response.json({ result: [] }), Response.json({ result: { TOKEN0USD: { c: "123" } } }),
  ]) {
    calls = 0
    write.mock.resetCalls()
    const prices = await quotes([...symbols, "XAU"], "USD")
    assert.equal(calls, 1)
    assert.equal(prices.XAU, null)
    for (const symbol of symbols) assert.equal(prices[symbol], 42)
    assert.deepEqual(write.mock.calls.map(call => call.arguments[0]), ["price:USD:XAU"])
  }
})
