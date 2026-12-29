import assert from "node:assert/strict"
import { registerHooks } from "node:module"
import test from "node:test"
import { effectScope, nextTick, reactive, ref, shallowRef } from "vue"

// Signing out in one tab left the others showing that person's accounts and transactions, even after someone else signed
// in on the same browser.
const document = Object.assign(new EventTarget(), { visibilityState: "visible" })
const window = Object.assign(new EventTarget(), { document, navigator: { onLine: true } })
for (const [name, value] of Object.entries({ document, navigator: window.navigator, window })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true })
}
const aliases = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "vite-hub/auth/vue") return { shortCircuit: true, url: "data:text/javascript,export const loadAuthClient=async(client)=>client" }
    return next(specifier, context)
  },
})
const { usePersonChange } = await import("../app/composables/usePersonChange.ts")
aliases.deregister()
const { needsSession, safeRedirect } = await import("../app/utils/navigation.ts")
Object.assign(globalThis, { needsSession, safeRedirect })
const settle = async () => { for (let i = 0; i < 10; i++) await nextTick() }

/** One open tab, with Ada signed in on `path`. */
async function openTab(t, path = "/transactions", { demo = false, visible = true } = {}) {
  const session = { ready: ref(true), error: shallowRef(null), user: shallowRef({ id: "ada" }), refresh: async () => void tab.reads++ }
  const currentRoute = shallowRef({ path, fullPath: path, query: {} })
  const atom = { value: { data: { user: { id: "ada" } } }, get: () => atom.value, set(next) { atom.value = next; session.error.value = next.error; session.user.value = next.data?.user ?? null } }
  const tab = reactive({ cleared: 0, reads: 0, online: true })
  Object.assign(globalThis, {
    useNuxtApp: () => ({ $auth: { $store: { atoms: { session: atom } } } }),
    useAuthSession: () => session,
    useRouter: () => ({ currentRoute }),
    useToast: () => ({ clear() {} }),
    useDemoBuild: () => demo,
    clearNuxtData: () => void tab.cleared++,
    navigateTo: async (to) => {
      if (!tab.online) return
      const next = typeof to === "string" ? { path: to, query: {} } : to
      currentRoute.value = { ...next, fullPath: next.path }
    },
  })
  const show = async (on) => {
    document.visibilityState = on ? "visible" : "hidden"
    document.dispatchEvent(new Event("visibilitychange"))
    await settle()
  }
  await show(visible)
  const scope = effectScope()
  const gone = scope.run(() => usePersonChange())
  t.after(() => scope.stop())
  const signOutElsewhere = async () => {
    window.dispatchEvent(Object.assign(new Event("storage"), { key: "better-auth.message", newValue: '{"event":"session","data":{"trigger":"signout"}}' }))
    await settle()
  }
  const connect = async (online) => { tab.online = online; window.dispatchEvent(new Event(online ? "online" : "offline")); await settle() }
  const signedIn = async (id) => { session.error.value = null; session.user.value = id && { id }; await settle() }
  return { tab, session, gone, show, signOutElsewhere, connect, signedIn, route: currentRoute }
}

test("a tab on screen goes to sign-in when another tab signs out, without reading the session", async (t) => {
  const { tab, gone, route, signOutElsewhere } = await openTab(t)
  await signOutElsewhere()
  assert.equal(route.value.path, "/login")
  assert.deepEqual(route.value.query, { redirect: "/transactions" })
  assert.equal(gone.value, false)
  assert.ok(tab.cleared > 0)
  assert.equal(tab.reads, 0)
})

test("a hidden tab drops the page at once and goes to sign-in when it shows", async (t) => {
  const { tab, gone, route, show, signOutElsewhere } = await openTab(t, "/transactions", { visible: false })
  await signOutElsewhere()
  assert.equal(gone.value, true)
  assert.equal(route.value.path, "/transactions")
  assert.equal(tab.reads, 0)
  await show(true)
  assert.equal(route.value.path, "/login")
  assert.equal(gone.value, false)
})

test("offline, the page stays away until sign-in can open", async (t) => {
  const { gone, route, connect, signOutElsewhere } = await openTab(t)
  await connect(false)
  await signOutElsewhere()
  assert.equal(gone.value, true)
  await connect(true)
  assert.equal(route.value.path, "/login")
  assert.equal(gone.value, false)
})

test("another person's sign-in replaces the page, in a hidden tab once it shows", async (t) => {
  const { tab, gone, route, show, signedIn } = await openTab(t, "/budgets", { visible: false })
  await signedIn("bob")
  assert.equal(gone.value, true)
  assert.ok(tab.cleared > 0)
  await show(true)
  assert.equal(gone.value, false)
  assert.equal(route.value.path, "/budgets")
})

test("a failed read, or the same person again, keeps the page", async (t) => {
  const { tab, session, gone, route, connect, signedIn } = await openTab(t)
  session.error.value = { status: 503 }
  await connect(false)
  await connect(true)
  await signedIn("ada")
  assert.equal(gone.value, false)
  assert.equal(route.value.path, "/transactions")
  assert.equal(tab.cleared, 0)
})

test("a tab left on sign-in opens the app once someone signs in elsewhere", async (t) => {
  const { route, signOutElsewhere, signedIn } = await openTab(t, "/goals")
  await signOutElsewhere()
  await signedIn("ada")
  assert.equal(route.value.path, "/goals")
})

test("public pages and the demo stay open", async (t) => {
  for (const [path, options] of [["/invite/1", {}], ["/", { demo: true }]]) {
    const { gone, route, signOutElsewhere } = await openTab(t, path, options)
    await signOutElsewhere()
    assert.equal(gone.value, false)
    assert.equal(route.value.path, path)
  }
})
