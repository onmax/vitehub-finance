import assert from "node:assert/strict"
import { registerHooks } from "node:module"
import test from "node:test"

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
