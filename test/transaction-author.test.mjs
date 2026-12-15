import assert from "node:assert/strict"
import test from "node:test"
import * as v from "valibot"
import { activityView, transactionEvent, WriterAgent } from "../server/utils/transaction-author.ts"

const writer = { userId: "ada", via: "agent", clientName: "Gateway" }
const agent = { harness: "Codex", model: "test-model", session: { harness: "T3 Code", thread: "t3-thread://v2/env/thread" } }

test("only the writer gets the model and the link for that edit", () => {
  const claimed = v.parse(WriterAgent, { ...agent, principal: { id: "another" } })
  const edit = transactionEvent(writer, "edited", "tx-1", claimed)
  assert.deepEqual(edit.principal, { id: "ada" })
  assert.equal(edit.subject, "tx-1")
  assert.equal(edit.client, "Gateway")
  assert.deepEqual(activityView(edit, "Ada", "ada"), {
    action: "edited", author: "Codex (Ada)", at: edit.at, model: "test-model", link: "https://app.t3.codes/threads/env/thread",
  })
  const shared = activityView(edit, "Ada", "another")
  assert.equal(shared.author, "Codex (Ada)")
  assert.equal(shared.link, null)
  assert.equal(shared.model, undefined)
})

test("undoing in the browser has its own author and no agent session", () => {
  const undo = transactionEvent({ userId: "bea", via: "browser" }, "undone", "tx-1")
  assert.equal(undo.agent, undefined)
  assert.equal(activityView(undo, "Bea", "bea").author, "Bea")
  assert.equal(activityView(transactionEvent(writer, "imported", "tx-1"), "Ada", "ada").link, null)
})

test("a client cannot turn transaction history into an arbitrary link", () => {
  for (const thread of ["https://example.com", "t3-thread://v2/env/id?key=value"]) {
    assert.equal(v.safeParse(WriterAgent, { session: { thread } }).success, false)
  }
})

test("a script is attributed without disclosing the key name", () => {
  const change = transactionEvent({ userId: "ada", via: "api-key", clientName: "private identifier" }, "edited", "tx-1")
  assert.equal(activityView(change, "Ada", "another").author, "API (Ada)")
  assert.equal(JSON.stringify(change).includes("private identifier"), false)
})
