import assert from "node:assert/strict"
import test from "node:test"
import { createMemoryHistory, createRouter, isNavigationFailure, NavigationFailureType } from "vue-router"

test("offline navigation keeps the current page on a missed import and still opens cached pages", async (t) => {
  const messages = []
  Object.assign(globalThis, {
    defineNuxtRouteMiddleware: (guard) => guard,
    useToast: () => ({ add: ({ title }) => messages.push(title) }),
    translate: (key) => key,
    abortNavigation: () => false,
  })
  Object.defineProperty(navigator, "onLine", { configurable: true, value: false })
  t.after(() => {
    delete navigator.onLine
    for (const key of ["defineNuxtRouteMiddleware", "useToast", "translate", "abortNavigation"]) delete globalThis[key]
  })
  const { default: guard } = await import("../app/middleware/offline.global.ts")
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: "/", component: {} },
      { path: "/cached", component: async () => ({}) },
      { path: "/missing", component: async () => { throw new TypeError("Failed to fetch dynamically imported module") } },
    ],
  })
  router.beforeEach(guard)
  await router.push("/")
  const failure = await router.push("/missing")
  assert.ok(isNavigationFailure(failure, NavigationFailureType.aborted))
  assert.equal(router.currentRoute.value.path, "/")
  assert.deepEqual(messages, ["offlinePage"])
  await router.push("/cached")
  assert.equal(router.currentRoute.value.path, "/cached")
  assert.equal(messages.length, 1)
})
