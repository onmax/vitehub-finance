import assert from "node:assert/strict"
import test from "node:test"
import { compileRules, ruleActions, ruleActionsFromHaystack } from "../server/providers/dedupe.ts"

test("reused rule snapshots match the linear scan across word boundaries and fields", () => {
  const rules = [
    { match: "fee", categoryId: "first" },
    { match: "tax", categoryId: "second" },
    { match: "FEE", categoryId: "third", exclude: true },
    { match: "bank fee", categoryId: "longest" },
    { match: "bank", categoryId: null, exclude: true },
    { match: "İ", categoryId: "short" },
    { match: "i\u0307", categoryId: "expanded" },
    { match: "   ", categoryId: "blank", exclude: true },
    { match: "øL", categoryId: "beer" },
    { match: "🏦", categoryId: "emoji" },
    ...Array.from({ length: 100 }, (_, i) => ({ match: "store " + i, categoryId: String(i) })),
  ]
  const compiled = compileRules(rules)
  const other = rules.map(rule => ({ ...rule, categoryId: null, exclude: false }))
  for (const snapshot of [rules, other]) {
    for (let i = 0; i < 40; i++) ruleActions(snapshot, { description: "store 42" })
  }
  for (const prefix of ["", "é", "３", "!", "𐐀", "a_", "a   "]) {
    for (const text of ["Tax fee", "bank fee", "coffee", "İ", "ØL", "🏦", "store 99", "bank", ""]) {
      for (const counterparty of [null, "FEE", "tax", "store 12"]) {
        const description = prefix + text
        const expected = ruleActionsFromHaystack(compiled, description.toLowerCase() + "\n" + (counterparty ?? "").toLowerCase())
        assert.deepEqual(ruleActions(rules, { description, counterparty }), expected)
        assert.deepEqual(ruleActions(other, { description, counterparty }), { categoryId: null, exclude: false })
      }
    }
  }
})
