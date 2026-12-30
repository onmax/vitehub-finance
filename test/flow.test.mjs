import assert from "node:assert/strict"
import test from "node:test"
import { buildFlow } from "../server/utils/flow-core.ts"

const categories = new Map([
  ["salary", { kind: "income", name: "Salary", icon: "wallet", color: "green" }],
  ["food", { kind: "expense", name: "Food", icon: "basket", color: "blue" }],
])

test("repaying more income than arrived this month draws the difference from savings", () => {
  const flow = buildFlow([{ categoryId: "salary", inMinor: 100, outMinor: 150 }], categories)
  assert.equal(flow.inMinor, 0)
  assert.equal(flow.outMinor, 50)
  assert.deepEqual(flow.uses.map(node => [node.categoryId, node.kind, node.amountMinor]), [["salary", "expense", 50]])
  assert.deepEqual(flow.sources.map(node => [node.kind, node.amountMinor]), [["savings", 50]])
})

test("repayments and refunds net within their own categories before calculating what was kept", () => {
  const flow = buildFlow([
    { categoryId: "salary", inMinor: 100, outMinor: 100 },
    { categoryId: "food", inMinor: 50, outMinor: 30 },
  ], categories)
  assert.deepEqual(flow.sources.map(node => [node.name, node.amountMinor]), [["Food refunds", 20]])
  assert.deepEqual(flow.uses.map(node => [node.kind, node.amountMinor]), [["kept", 20]])
})
