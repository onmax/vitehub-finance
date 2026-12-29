import assert from "node:assert/strict"
import { createServer } from "node:http"
import { registerHooks } from "node:module"
import test from "node:test"
import { typesafe } from "vite-hub/gateways"

const aliases = registerHooks({
  resolve(specifier, context, next) {
    return next(specifier === "../../shared/money" ? specifier + ".ts" : specifier, context)
  },
})
const { classify } = await import("../server/utils/ai-categorize-core.ts")
aliases.deregister()

test("each option uses the first eight unmasked examples once across rows and batches", async () => {
  const keywords = ["Alex", " fruit  shop ", "12345678", " ", "bakery", "[ref]", "tea", "rice", "milk", "eggs", "bread", "fish"]
  Object.defineProperty(keywords, keywords.length, { get() { throw new Error("read past eight usable keywords") } })
  let reads = 0
  const categories = [
    { id: "a", name: "Food", kind: "expense", get keywords() { reads++; return keywords } },
    { id: "b", name: "Food", kind: "expense", keywords: ["Alex"] },
  ]
  const rows = ["1", "2", "3"].map((id) => ({
    id, amountMinor: -100, currency: "EUR", accountKind: "bank", description: "Alex", counterparty: null,
  }))
  const criteria = []
  const gateway = {
    async ask(state, questions) {
      for (const [index, row] of state.transactions.entries()) {
        assert.equal(row.description, "[person]")
        criteria.push(Object.entries(questions[`category_${index}`].criteria))
      }
      return [null, { category_0: { choice: "Food (2)", confidence: 1 }, fits_0: { chance: 1 } }]
    },
  }
  const { decisions } = await classify(rows, categories, { names: ["Alex"], batchSize: 2, gateway })
  const first = ["Food", "Money spent on food. For example: fruit shop, bakery, tea, rice, milk, eggs, bread, fish."]
  const second = ["Food (2)", "Money spent on food."]
  assert.deepEqual(criteria, [[first, second], [second, first], [first, second]])
  assert.equal(decisions[0].categoryId, "b")
  assert.equal(reads, 1)
})

// The real gateway client against a local server: `reply` gets each request's number and response, and may never answer.
async function hangingGateway(t, reply) {
  const calls = { asked: 0, open: 0 }
  const server = createServer((request, response) => {
    request.resume()
    calls.open++
    response.on("close", () => calls.open--)
    reply(++calls.asked, response)
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  t.after(() => { server.closeAllConnections(); server.close() })
  const url = `http://127.0.0.1:${server.address().port}`
  // A short deadline in place of the real one.
  const deadlines = []
  const timeout = AbortSignal.timeout
  t.mock.method(AbortSignal, "timeout", (ms) => { deadlines.push(ms); return timeout.call(AbortSignal, 300) })
  const gateway = typesafe({ apiKey: "stub", fetch: (_url, init) => fetch(url, init) })
  return { calls, deadlines, gateway }
}

const food = ["Food", "Travel"].map((name) => ({ id: name, name, kind: "expense", keywords: [] }))
const payments = (count) => Array.from({ length: count }, (_, index) => ({
  id: String(index), amountMinor: -100, currency: "EUR", accountKind: "bank", description: "shop", counterparty: null,
}))
const answered = JSON.stringify({ model: "jev", usage: { input_tokens: 1, output_tokens: 1 }, answers: {
  category_0: { type: "choice", choice: "Food", confidence: 1, probabilities: { Food: 1, Travel: 0 } }, fits_0: { type: "chance", chance: 1 },
} })
const until = async (done) => { while (!done()) await new Promise((resolve) => setTimeout(resolve, 5)) }

for (const [name, reply] of [
  ["never answers", () => {}],
  ["stops halfway through its answer", (_, response) => { response.writeHead(200, { "Content-Type": "application/json" }); response.write("{") }],
]) {
  test(`a gateway that ${name} is cancelled, and nothing else is asked`, { timeout: 10_000 }, async (t) => {
    const { calls, deadlines, gateway } = await hangingGateway(t, reply)
    await assert.rejects(classify(payments(10), food, { batchSize: 1, gateway }), { name: "TimeoutError" })
    await until(() => calls.open === 0)
    assert.equal(calls.asked, 3)
    assert.deepEqual(deadlines, [30_000, 30_000, 30_000])
  })
}

test("answers that came before a request hung are kept", { timeout: 10_000 }, async (t) => {
  const { calls, gateway } = await hangingGateway(t, (asked, response) => {
    if (asked <= 3) response.writeHead(200, { "Content-Type": "application/json" }).end(answered)
  })
  const { decisions, usage } = await classify(payments(10), food, { batchSize: 1, gateway })
  await until(() => calls.open === 0)
  assert.equal(calls.asked, 6)
  assert.deepEqual(decisions.map((decision) => decision.categoryId), ["Food", "Food", "Food"])
  assert.equal(usage.failedCalls, 3)
})
