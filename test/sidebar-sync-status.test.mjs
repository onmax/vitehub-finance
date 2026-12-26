import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { stripTypeScriptTypes } from "node:module"
import test from "node:test"
import { compileScript, parse } from "vue/compiler-sfc"

// VueUse detects the browser at import time. Use real scope disposal, timers and visibility listeners.
globalThis.window = new EventTarget()
globalThis.document = Object.assign(new EventTarget(), { visibilityState: "visible", createElement: () => ({}) })
const vue = await import("vue")
const { useEventListener, useTimeoutFn } = await import("@vueuse/core")
Object.assign(globalThis, vue, { useEventListener, useTimeoutFn, useScope: () => vue.ref("me") })

const source = readFileSync(new URL("../app/components/SidebarSyncStatus.vue", import.meta.url), "utf8")
const script = compileScript(parse(source).descriptor, { id: "sidebar" })
const js = stripTypeScriptTypes(script.content).replace(/from ['"]vue['"]/, `from "${import.meta.resolve("vue")}"`)
const { default: Sidebar } = await import(`data:text/javascript,${encodeURIComponent(js)}`)

async function mount(t, refresh) {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const data = vue.ref(null)
  globalThis.useFetch = () => ({ data, refresh })
  const scope = vue.effectScope()
  scope.run(() => Sidebar.setup({}, { expose() {} }))
  t.after(() => scope.stop())
  await vue.nextTick()
  return { data, scope }
}

for (const outcome of ["resolve", "reject"]) {
  test(`leaving during a poll stops further requests when it settles (${outcome})`, async t => {
    const pending = Promise.withResolvers()
    const refresh = t.mock.fn(() => pending.promise)
    const { scope } = await mount(t, refresh)
    t.mock.timers.tick(60_000)
    assert.equal(refresh.mock.callCount(), 1)
    scope.stop()
    pending[outcome]()
    await new Promise(resolve => setImmediate(resolve))
    document.dispatchEvent(new Event("visibilitychange"))
    t.mock.timers.tick(60_000)
    assert.equal(refresh.mock.callCount(), 1)
  })
}

test("polling recovers from a drop, pauses while hidden and refreshes synced data once", async t => {
  const refresh = t.mock.fn(async () => {})
  refresh.mock.mockImplementationOnce(async () => { throw new Error("offline") })
  globalThis.refreshStems = t.mock.fn()
  const { data } = await mount(t, refresh)
  data.value = { syncing: [{}] }
  await vue.nextTick()
  for (const count of [1, 2]) {
    t.mock.timers.tick(3000)
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(refresh.mock.callCount(), count)
  }
  document.visibilityState = "hidden"
  t.mock.timers.tick(3000)
  assert.equal(refresh.mock.callCount(), 2)
  document.visibilityState = "visible"
  document.dispatchEvent(new Event("visibilitychange"))
  assert.equal(refresh.mock.callCount(), 3)
  data.value = { syncing: [] }
  await vue.nextTick()
  assert.equal(refreshStems.mock.callCount(), 1)
  t.mock.timers.tick(59_999)
  assert.equal(refresh.mock.callCount(), 3)
  t.mock.timers.tick(1)
  assert.equal(refresh.mock.callCount(), 4)
})

test("hidden tabs cancel the timer even when a pending refresh changes the polling interval", async t => {
  const pending = Promise.withResolvers()
  const refresh = t.mock.fn(() => pending.promise)
  const { data } = await mount(t, refresh)
  const timers = t.mock.method(globalThis, "setTimeout")
  const cancel = t.mock.method(globalThis, "clearTimeout")
  function visibility(state) {
    document.visibilityState = state
    document.dispatchEvent(new Event("visibilitychange"))
  }
  t.after(() => { document.visibilityState = "visible" })
  visibility("hidden")
  assert.equal(cancel.mock.callCount(), 1)
  t.mock.timers.tick(60_000)
  assert.equal(timers.mock.callCount(), 0)
  visibility("visible")
  assert.equal(refresh.mock.callCount(), 1)
  t.mock.timers.tick(60_000)
  assert.equal(refresh.mock.callCount(), 1)
  visibility("hidden")
  data.value = { syncing: [{}] }
  pending.resolve()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(timers.mock.callCount(), 0)
  visibility("visible")
  assert.equal(refresh.mock.callCount(), 2)
  await new Promise(resolve => setImmediate(resolve))
  t.mock.timers.tick(3000)
  assert.equal(refresh.mock.callCount(), 3)
})
