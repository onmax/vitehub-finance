import assert from "node:assert/strict"
import test from "node:test"
import { effectScope } from "vue"
import { useTransactionSearch } from "../app/composables/useTransactionSearch.ts"
import { createMemoryHistory, createRouter } from "vue-router"
import { queryPatcher } from "../app/utils/query.ts"

async function open(path) {
  const router = createRouter({ history: createMemoryHistory(), routes: [{ path: "/transactions", component: {} }] })
  await router.push(path)
  const route = new Proxy({}, { get: (_, key) => router.currentRoute.value[key] })
  return { router, setQuery: queryPatcher(route, router) }
}
const settled = () => new Promise((resolve) => setTimeout(resolve, 10))

test("clear filters drops pending text and all filters in a single navigation", async (t) => {
  const { router, setQuery } = await open("/transactions?view=in&account=499&category=test&q=tea&from=2026-01-01&to=2026-02-01&excluded=show")
  const scope = effectScope()
  t.after(() => scope.stop())
  const changes = []
  router.afterEach((to) => changes.push(to.query))
  const { search, clearFilters } = scope.run(() => useTransactionSearch((key) => router.currentRoute.value.query[key] ?? "", setQuery))
  search.value = "coffee"
  clearFilters()
  assert.equal(search.value, "")
  await settled()
  assert.deepEqual(changes, [{ excluded: "show" }])
  await new Promise((resolve) => setTimeout(resolve, 350))
  assert.equal(changes.length, 1)
})

test("typing debounces trimmed text and leaving cancels pending searches", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const scope = effectScope()
  const patches = []
  const { search } = scope.run(() => useTransactionSearch(() => "", (patch) => patches.push(patch)))
  search.value = "te"
  t.mock.timers.tick(200)
  search.value = " tea "
  t.mock.timers.tick(299)
  assert.deepEqual(patches, [])
  t.mock.timers.tick(1)
  assert.deepEqual(patches, [{ q: "tea" }])
  search.value = "coffee"
  scope.stop()
  t.mock.timers.tick(300)
  assert.deepEqual(patches, [{ q: "tea" }])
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
