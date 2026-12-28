import assert from "node:assert/strict"
import test from "node:test"
import { createMemoryHistory, createRouter } from "vue-router"
import { queryPatcher } from "../app/utils/query.ts"

async function open(path) {
  const router = createRouter({ history: createMemoryHistory(), routes: [{ path: "/transactions", component: {} }] })
  await router.push(path)
  const route = new Proxy({}, { get: (_, key) => router.currentRoute.value[key] })
  return { router, setQuery: queryPatcher(route, router) }
}
const settled = () => new Promise((resolve) => setTimeout(resolve, 10))

test("clearing several filters at once removes all of them from the URL", async () => {
  const { router, setQuery } = await open("/transactions?account=499&category=test&q=tea&excluded=show")
  // What "Clear filters" does: one update per filter, in the same tick.
  for (const key of ["view", "account", "category", "from", "to"]) setQuery({ [key]: "" })
  await settled()
  assert.deepEqual(router.currentRoute.value.query, { q: "tea", excluded: "show" })
  // The search box follows after its pause.
  setQuery({ q: "" })
  await settled()
  assert.deepEqual(router.currentRoute.value.query, { excluded: "show" })
})

test("a date preset sets both ends of the range", async () => {
  const { router, setQuery } = await open("/transactions?account=499")
  setQuery({ from: "2026-11-01" })
  setQuery({ to: "2026-11-30" })
  await settled()
  assert.deepEqual(router.currentRoute.value.query, { account: "499", from: "2026-11-01", to: "2026-11-30" })
})

test("updates after a finished navigation start from the new URL", async () => {
  const { router, setQuery } = await open("/transactions?account=499")
  setQuery({ category: "food" })
  await settled()
  await router.replace({ query: { view: "in" } })
  setQuery({ account: "7" })
  await settled()
  assert.deepEqual(router.currentRoute.value.query, { view: "in", account: "7" })
})
