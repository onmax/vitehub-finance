import assert from "node:assert/strict"
import test from "node:test"
import { stripe } from "../packages/payments/src/stripe.ts"

const date = "2024-02-29"
const since = "2026-01-01"
const start = Date.parse(date) / 1000
const pendingIds = Array.from({ length: 1000 }, (_, i) => ({ id: `txn_${i}`, date }))
const movement = ({ id }) => ({
  id, created: start, available_on: start + 86400, currency: "eur", amount: 100, fee: 3, net: 97,
  status: "available", type: "charge", reporting_category: "charge", source: null,
})

function reader(revisit) {
  return stripe({ key: "rk_live_test" }, {
    async fetch(url, init) {
      if (url.pathname === "/v1/balance") return Response.json({ livemode: true, available: [], pending: [] })
      if (url.searchParams.get("created[gte]") === String(Date.parse(since) / 1000))
        return Response.json({ data: [], has_more: false })
      return revisit(url, init)
    },
  })
}

test("1,000 old settlements take ten sequential pages and retain input order", async () => {
  let calls = 0
  let active = 0
  const client = reader(async ({ searchParams: params }) => {
    assert.equal(++active, 1)
    await new Promise(resolve => setTimeout(resolve, 2))
    active--
    assert.equal(params.get("created[gte]"), String(start))
    assert.equal(params.get("created[lt]"), String(start + 86400))
    assert.equal(params.get("starting_after"), calls ? pendingIds[calls * 100 - 1].id : null)
    const data = pendingIds.slice(calls * 100, (calls + 1) * 100).map(movement)
    calls++
    return Response.json({ data, has_more: calls < 10 })
  })
  const reversed = pendingIds.toReversed()
  const result = await client.read({ since, pendingIds: [...reversed, reversed[0]] })
  assert.equal(calls, 10)
  assert.deepEqual(result.movements.map(row => row.id), reversed.map(row => row.id))
  assert.ok(result.movements.every(row => row.status === "available" && row.netMinor === 97))
})

test("a sparse page stops the scan, ignores unrelated history and looks up every missing ID", async () => {
  let pages = 0
  const singles = []
  const client = reader(url => {
    if (url.pathname === "/v1/balance_transactions") {
      assert.equal(++pages, 1)
      return Response.json({ data: [movement(pendingIds[0]), { id: "txn_other" }], has_more: true })
    }
    const id = url.pathname.split("/").pop()
    singles.push(id)
    return Response.json({ ...movement({ id }), status: "pending" })
  })
  const batch = pendingIds.slice(0, 25)
  const result = await client.read({ since, pendingIds: [...batch, "txn_old"] })
  assert.deepEqual(singles, [...batch.slice(1).map(row => row.id), "txn_old"])
  assert.equal(result.movements.length, 26)
  assert.equal(result.movements.at(-1).status, "pending")
})

for (const code of ["rate_limited", "unavailable"]) {
  test(`${code} stops revisits without returning partial settlements`, async () => {
    let calls = 0
    const client = reader(() => {
      if (++calls === 1) return Response.json({ data: pendingIds.slice(0, 100).map(movement), has_more: true })
      if (code === "rate_limited") return new Response(null, { status: 429 })
      throw new TypeError("connection dropped")
    })
    await assert.rejects(client.read({ since, pendingIds }), { code })
    assert.equal(calls, 2)
  })
}
