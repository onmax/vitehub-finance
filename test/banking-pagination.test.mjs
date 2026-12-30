import assert from "node:assert/strict"
import { generateKeyPairSync } from "node:crypto"
import test from "node:test"
import { enableBanking } from "../packages/banking/src/enable-banking/index.ts"

const { privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
})

test("a bank cycling between page keys returns each page once per account", async () => {
  const calls = []
  const bank = enableBanking({
    appId: "pagination",
    privateKey,
    fetch: async (url) => {
      const key = new URL(url).searchParams.get("continuation_key")
      calls.push(key)
      return Response.json({
        transactions: [{
          entry_reference: key ?? "first",
          booking_date: "2026-01-01",
          transaction_amount: { amount: "12.50", currency: "EUR" },
        }],
        continuation_key: key === "a" ? "b" : "a",
      })
    },
  })

  for (const account of ["checking", "savings"]) {
    const rows = await bank.transactions("session", account)
    assert.deepEqual(rows.map((row) => row.externalId), ["first", "a", "b"])
  }
  assert.deepEqual(calls, [null, "a", "b", null, "a", "b"])
})
