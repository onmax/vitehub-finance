import assert from "node:assert/strict"
import { registerHooks } from "node:module"
import test from "node:test"
import { createRenderer, h, shallowRef } from "vue"

// Every component that calls useMe(), useCategories() or useFxRates() asks for the same key while the first request is
// still in flight. Nuxt's default (`cancel`) aborts that request and starts it again for each of them: about 50 requests
// on a cold load, 41 aborted, up to 159 on a slow computer.
const requests = []
const stubs = {
  translate: (key) => key,
  useFetch: (url, options) => {
    const request = { url, options, refreshed: [] }
    requests.push(request)
    return { data: shallowRef(), refresh: async (refreshOptions) => void request.refreshed.push(refreshOptions) }
  },
  computed: (get) => ({ get value() { return get() } }),
  expectJson: (value) => value,
  useNuxtApp: () => ({ $auth: {} }),
  useAuthSession: () => ({ user: { value: null } }),
  useDemoPerson: () => ({ value: false }),
  useNotify: () => ({}),
  useState: (_key, init) => ({ value: init() }),
}
Object.assign(globalThis, stubs)

const aliases = registerHooks({
  resolve(specifier, context, next) {
    if (specifier.startsWith("#shared/")) return next(new URL(`../shared/${specifier.slice(8)}.ts`, import.meta.url).href, context)
    return next(specifier, context)
  },
})
const { useMe, useShared, refreshAfterChange, cachedUnlessRefreshed } = await import("../app/composables/useMe.ts")
Object.assign(globalThis, { useMe, refreshAfterChange, cachedUnlessRefreshed })
const { useCategories } = await import("../app/composables/useCategories.ts")
const { useFxRates } = await import("../app/composables/useDisplayCurrency.ts")
aliases.deregister()

const renderer = createRenderer({ createElement: () => ({}), createComment: () => ({}), insert() {}, remove() {} })

function mountCategories(t, count = 0) {
  let list
  const rows = []
  const Row = {
    setup() {
      rows.push(useCategories())
      return () => null
    },
  }
  const app = renderer.createApp({
    setup() {
      list = useCategories()
      return () => h("div", Array.from({ length: count }, () => h(Row)))
    },
  })
  app.mount({})
  t.after(() => app.unmount())
  return { list, rows }
}

const lastRequest = (url) => requests.findLast((request) => request.url === url)

test("components that mount while the first request is in flight share it", (t) => {
  useMe()
  mountCategories(t)
  useFxRates({ value: "EUR" })
  for (const url of ["/api/me", "/api/categories", "/api/fx"]) assert.equal(lastRequest(url).options.dedupe, "defer", url)
})

test("rows read the signed-in person without setting up a request each", (t) => {
  const me = shallowRef({ members: [{}, {}] })
  t.after(() => delete globalThis.useNuxtData)
  globalThis.useNuxtData = (key) => ({ data: key === "me" ? me : shallowRef() })
  const before = requests.length
  assert.equal(useShared().value, true)
  assert.equal(requests.length, before)
})

test("a refresh after a change starts a new request instead of joining one that began before the change", async (t) => {
  await useMe().refresh()
  await mountCategories(t).list.refresh()
  assert.deepEqual(lastRequest("/api/me").refreshed, [{ dedupe: "cancel" }])
  assert.deepEqual(lastRequest("/api/categories").refreshed, [{ dedupe: "cancel" }])
})

test("rows share category choices within a tree and follow refreshes and language changes", (t) => {
  let label = "Uncategorized"
  t.mock.method(globalThis, "translate", () => label)
  const before = requests.length
  const { list, rows } = mountCategories(t, 50)
  assert.equal(requests.length - before, 1)
  assert.equal(rows.length, 50)
  list.categories.value = [{ id: "b", name: "Pay", kind: "income" }, { id: "a", name: "Food", kind: "expense" }]
  assert.ok(rows.every(row => row.items.value === list.items.value && row.byId.value === list.byId.value))
  assert.deepEqual(rows[0].items.value.map(item => item.name), ["Uncategorized", "Food", "Pay"])
  label = "Sin categoría"
  assert.equal(rows[1].items.value[0].name, label)
  list.categories.value = [{ id: "a", name: "Meals", kind: "expense" }]
  assert.equal(rows[2].find("a").name, "Meals")
  assert.equal(rows[3].find("b"), undefined)
  assert.equal(rows[4].items.value[1].name, "Meals")

  const other = mountCategories(t, 1)
  other.list.categories.value = [{ id: "a", name: "Travel", kind: "expense" }]
  assert.equal(other.rows[0].find("a").name, "Travel")
  list.categories.value = []
  assert.equal(rows[0].find("a"), undefined)
  assert.equal(rows[0].items.value.length, 1)
})

test("a docs page that loaded is kept, and one that failed loads again", () => {
  const nuxtApp = { payload: { data: { "docs:/docs/read": { nodes: [] }, "docs:/docs/failed": null } }, static: { data: {} } }
  assert.deepEqual(cachedUnlessRefreshed("docs:/docs/read", nuxtApp, { cause: "initial" }), { nodes: [] })
  assert.equal(cachedUnlessRefreshed("docs:/docs/failed", nuxtApp, { cause: "initial" }), undefined)
})
