import assert from "node:assert/strict"
import test from "node:test"
import { nextTick } from "vue"

// Every open tab used to load all its data again when one of them switched between Personal and Household: with ten
// tabs open, 28 requests instead of 5.
class Storage {
  items = new Map()
  getItem(key) { return this.items.get(key) ?? null }
  setItem(key, value) { this.items.set(key, String(value)) }
  removeItem(key) { this.items.delete(key) }
}
class StorageEvent extends Event {
  constructor(type, init) { super(type); Object.assign(this, init) }
}
const localStorage = new Storage()
const document = Object.assign(new EventTarget(), { visibilityState: "visible" })
const navigator = { onLine: true }
const window = Object.assign(new EventTarget(), { document, localStorage, navigator })
for (const [name, value] of Object.entries({ Storage, StorageEvent, localStorage, document, navigator, window })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true })
}
const { useScope } = await import("../app/composables/useScope.ts")
const scope = useScope()

const show = (visibilityState) => {
  document.visibilityState = visibilityState
  document.dispatchEvent(new Event("visibilitychange"))
}
const connect = (onLine) => {
  navigator.onLine = onLine
  window.dispatchEvent(new Event(onLine ? "online" : "offline"))
}
async function switchInAnotherTab(value) {
  const oldValue = localStorage.getItem("finance:view")
  localStorage.setItem("finance:view", value)
  window.dispatchEvent(new StorageEvent("storage", { key: "finance:view", oldValue, newValue: value, storageArea: localStorage }))
  await nextTick()
}

test("a tab follows its own switch at once and remembers it", async () => {
  scope.value = "household"
  assert.equal(scope.value, "household")
  await nextTick()
  assert.equal(localStorage.getItem("finance:view"), "household")
  assert.equal(useScope(), scope)
})

test("a tab on screen follows a switch in another tab", async () => {
  await switchInAnotherTab("me")
  assert.equal(scope.value, "me")
})

test("a hidden tab follows a switch once it shows", async () => {
  show("hidden")
  await switchInAnotherTab("household")
  assert.equal(scope.value, "me")
  show("visible")
  assert.equal(scope.value, "household")
})

test("a tab shown while offline keeps its view until the connection is back", async () => {
  show("hidden")
  await switchInAnotherTab("me")
  connect(false)
  show("visible")
  assert.equal(scope.value, "household")
  connect(true)
  assert.equal(scope.value, "me")
})
