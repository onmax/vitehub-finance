import assert from "node:assert/strict"
import test from "node:test"
import { bitcoin, ethereum, polygon, solana } from "../packages/crypto/src/index.ts"

const address = "0x" + "a".repeat(40)
const btc = "1" + "a".repeat(30)

// No bytes arrive after the headers. Waiting for the body would leave the test pending.
function stalled(status, cancel) {
  return new Response(new ReadableStream({ cancel }), { status })
}

for (const [provider, symbols] of [
  [ethereum, ["ETH", "USDC", "USDT", "DAI", "WETH"]],
  [polygon, ["POL", "USDC", "USDC.e", "USDT", "DAI", "WETH"]],
]) {
  test(`${symbols[0]} retries only the failed calls and releases their stalled bodies`, async () => {
    let cancelled = 0
    const calls = []
    const client = provider(address, { fetch: async (url, init) => {
      calls.push(init.body)
      if (url.includes("publicnode")) return stalled(503, () => cancelled++)
      return Response.json({ result: "0x1" })
    } })
    assert.deepEqual((await client.balances()).map(row => row.symbol), symbols)
    assert.equal(cancelled, symbols.length)
    assert.equal(calls.length, symbols.length * 2)
    for (let i = 0; i < calls.length; i += 2) assert.equal(calls[i], calls[i + 1])
  })
}

test("all nodes failing keeps diagnostics ordered and stops before token calls", async () => {
  let calls = 0
  const client = ethereum(address, { fetch: async () => {
    if (++calls === 1) return Response.json({ error: { message: "busy" } }, { status: 503 })
    throw new Error("offline")
  } })
  await assert.rejects(client.balances(), { code: "unavailable", message: /ethereum-rpc\.publicnode\.com: busy; rpc\.flashbots\.net didn't answer$/ })
  assert.equal(calls, 2)
})

test("a custom node's failure stays private and retains the RPC error", async () => {
  const calls = []
  const rpcUrl = "https://node.example/secret"
  const client = polygon(address, { rpcUrl, fetch: async url => {
    calls.push(url)
    return Response.json({ error: { message: "busy" } }, { status: 429 })
  } })
  await assert.rejects(client.balances(), { code: "unavailable", message: /Details: node.example: busy$/ })
  assert.deepEqual(calls, [rpcUrl])
})

test("Bitcoin and Solana discard unused bodies but keep address diagnostics", async () => {
  let cancelled = 0
  const fetch = async () => stalled(429, () => cancelled++)
  await assert.rejects(bitcoin(btc, { fetch }).transactions(), { code: "rate_limited" })
  await assert.rejects(solana("a".repeat(32), { fetch }).balances(), { code: "rate_limited" })
  assert.equal(cancelled, 2)
  const client = bitcoin(btc, { fetch: async () => new Response("wrong network", { status: 400 }) })
  await assert.rejects(client.balances(), { code: "invalid_address", message: /wrong network/ })
})
