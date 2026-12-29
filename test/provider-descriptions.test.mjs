import assert from "node:assert/strict"
import { registerHooks } from "node:module"
import test from "node:test"

const mocks = {
  "@vitehub-finance/crypto": "export class CryptoError extends Error {}; export const connect = wallet => wallet",
  "@vitehub-finance/brokers": "export const ibkr = broker => broker",
  "./types": "export const USER_AGENT = 'test', mapped = run => run(), asProviderError = error => error",
}
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier in mocks) return { url: `data:text/javascript,${encodeURIComponent(mocks[specifier])}`, shortCircuit: true }
    if (specifier === "../../shared/money") return next("../../shared/money.ts", context)
    if (specifier === "@vitehub-finance/banking") return next("../../packages/banking/src/index.ts", context)
    return next(specifier, context)
  },
})
const { cryptoProvider } = await import("../server/providers/crypto.ts")
const { ibkrProvider } = await import("../server/providers/ibkr.ts")
const { dedupeKeys } = await import("../server/providers/dedupe.ts")
hooks.deregister()

const values = [1e-12, -0.000000005, 123456789.12345678, -1.234567895, 1.23455, -0, NaN, Infinity, -Infinity]
const date = "2026-01-02"

test("wallet descriptions keep absolute quantities and reuse one formatter across reads", async (t) => {
  const format = t.mock.method(Intl, "NumberFormat")
  const rows = values.map((quantity, id) => ({ id: String(id), date, quantity, fee: 0, symbol: "BTC", kind: "send" }))
  const read = cryptoProvider({ balances: async () => [], transactions: async () => rows })
  for (let i = 0; i < 2; i++) {
    const { accounts: [account] } = await read({}, { since: null })
    assert.deepEqual(account.coinTransactions.map(row => row.description),
      values.map(value => `Sent ${Math.abs(value).toLocaleString("en-US", { maximumFractionDigits: 8 })} BTC`))
    assert.deepEqual(await dedupeKeys(account.coinTransactions), rows.map(row => `id:${row.id}`))
  }
  assert.equal(format.mock.callCount(), 1)
})

test("IBKR prices keep signed rounding and duplicate keys for trades without IDs", async (t) => {
  const format = t.mock.method(Intl, "NumberFormat")
  const trades = [...values, values[0]].map(price => ({ date, price, quantity: -2, symbol: "ABC", netCash: 12, currency: "USD" }))
  const broker = { accounts: async () => [{ positions: [], cash: [], trades, cashMovements: [] }] }
  const expected = trades.map(({ price }) => ({
    date, amountMinor: 1200, description: `Sell 2 ABC at ${price.toLocaleString("en", { maximumFractionDigits: 4 })} USD`,
  }))
  for (let i = 0; i < 2; i++) {
    const { accounts: [account] } = await ibkrProvider(broker)
    assert.deepEqual(account.transactions.map(row => row.description), expected.map(row => row.description))
    assert.deepEqual(await dedupeKeys(account.transactions), await dedupeKeys(expected))
  }
  assert.equal(format.mock.calls.filter(call => call.arguments[1].maximumFractionDigits === 4).length, 1)
})

test("unavailable history keeps balances and failed broker reads propagate", async (t) => {
  t.mock.method(console, "warn", () => {})
  const offline = async () => { throw new Error("offline") }
  const read = cryptoProvider({ balances: async () => [{ symbol: "BTC", quantity: 1 }], transactions: offline })
  const { accounts: [account] } = await read({}, { since: null })
  assert.equal(account.holdings[0].quantity, 1)
  assert.deepEqual(account.coinTransactions, [])
  assert.equal(account.coinHistory, undefined)
  await assert.rejects(ibkrProvider({ accounts: offline }), /offline/)
})
