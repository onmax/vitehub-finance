import assert from "node:assert/strict"
import { registerHooks } from "node:module"
import test, { mock } from "node:test"

const HOUR = 60 * 60 * 1000
const calls = { rates: 0, banks: 0 }
let fails = false
let banks = null
globalThis.__RATES_MOCK__ = {
  fetchRates: async (base) => {
    calls.rates++
    if (fails) throw new Error("offline")
    return { at: Date.now(), rates: { [base]: 1, USD: 1 + calls.rates } }
  },
  get: async () => {
    calls.banks++
    return [null, banks]
  },
}
const mocks = {
  "vite-hub/cache": "export const defineCachedFunction = () => globalThis.__RATES_MOCK__.fetchRates",
  "vite-hub/kv": "export const kv = { get: globalThis.__RATES_MOCK__.get }",
  "evlog": "export const log = { warn() {} }",
  "../providers/types": "export const USER_AGENT = 'test'",
}
registerHooks({
  resolve(specifier, context, next) {
    if (specifier in mocks) return { url: `data:text/javascript,${encodeURIComponent(mocks[specifier])}`, shortCircuit: true }
    if (specifier.startsWith(".") && !/\.\w+$/.test(specifier)) return next(`${specifier}.ts`, context)
    return next(specifier, context)
  },
})
const { rates, ratesWithTime } = await import("../server/utils/fx.ts")
const { bankLogos } = await import("../server/utils/bank-logos.ts")
mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-26T08:00:00Z") })

test("rates are read once while they're fresh, then again after 12 hours", async () => {
  assert.equal((await rates("EUR")).USD, 2)
  mock.timers.tick(11 * HOUR)
  assert.equal((await rates("EUR")).USD, 2)
  assert.equal(calls.rates, 1)
  await rates("GBP")
  assert.equal(calls.rates, 2)
  mock.timers.tick(2 * HOUR)
  assert.equal((await rates("EUR")).USD, 4)
})

test("a failed read isn't kept", async () => {
  fails = true
  assert.deepEqual(await ratesWithTime("SEK"), { at: 0, rates: { SEK: 1 } })
  fails = false
  assert.ok((await ratesWithTime("SEK")).at > 0)
})

test("a country's logos show within a minute of its banks being cached, then stay in memory for ten", async () => {
  const bank = { institution: "ING", country: "ES" }
  assert.equal((await bankLogos([bank]))(bank), null)
  await bankLogos([bank])
  assert.equal(calls.banks, 1)
  mock.timers.tick(61 * 1000)
  banks = { at: 0, banks: [{ name: "ING", country: "ES", logo: "https://logos.example/ing.png" }] }
  assert.equal((await bankLogos([bank]))(bank), "https://logos.example/ing.png")
  const before = calls.banks
  await bankLogos([bank])
  assert.equal(calls.banks, before)
  mock.timers.tick(11 * 60 * 1000)
  await bankLogos([bank])
  assert.equal(calls.banks, before + 1)
})
