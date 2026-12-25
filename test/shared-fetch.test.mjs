import assert from "node:assert/strict"
import { registerHooks } from "node:module"
import test from "node:test"

// Every component that calls useMe(), useCategories() or useFxRates() asks for the same key while the first request is
// still in flight. Nuxt's default (`cancel`) aborts that request and starts it again for each of them: about 50 requests
// on a cold load, 41 aborted, up to 159 on a slow computer.
const requests = []
const stubs = {
  useFetch: (url, options) => {
    const request = { url, options, refreshed: [] }
    requests.push(request)
    return { data: { value: undefined }, refresh: async (refreshOptions) => void request.refreshed.push(refreshOptions) }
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
const { useMe, refreshAfterChange, cachedUnlessRefreshed } = await import("../app/composables/useMe.ts")
Object.assign(globalThis, { useMe, refreshAfterChange, cachedUnlessRefreshed })
const { useCategories } = await import("../app/composables/useCategories.ts")
const { useFxRates } = await import("../app/composables/useDisplayCurrency.ts")
aliases.deregister()

const lastRequest = (url) => requests.findLast((request) => request.url === url)

test("components that mount while the first request is in flight share it", () => {
  useMe()
  useCategories()
  useFxRates()
  for (const url of ["/api/me", "/api/categories", "/api/fx"]) assert.equal(lastRequest(url).options.dedupe, "defer", url)
})

test("a refresh after a change starts a new request instead of joining one that began before the change", async () => {
  await useMe().refresh()
  await useCategories().refresh()
  assert.deepEqual(lastRequest("/api/me").refreshed, [{ dedupe: "cancel" }])
  assert.deepEqual(lastRequest("/api/categories").refreshed, [{ dedupe: "cancel" }])
})
