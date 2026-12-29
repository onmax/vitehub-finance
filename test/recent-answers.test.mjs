import assert from "node:assert/strict"
import test from "node:test"
import { computed, effectScope, ref, shallowRef, toValue, watch } from "vue"

// Switching between Personal and Household, or back to an account, showed the other view's numbers or a skeleton until
// the server answered again. `keep` shows the last answer at once. It must never outlive a change, a refusal, or the
// person it was for.
const nuxtApp = { payload: { data: {} } }
const user = ref({ id: "ana" })
const scope = ref("me")
let requests = []

Object.assign(globalThis, {
  computed,
  toValue,
  watch,
  translate: (key) => key,
  errorStatus: (error) => error.status,
  useNuxtApp: () => nuxtApp,
  useScope: () => scope,
  useAuthSession: () => ({ user }),
  clearNuxtData: (key) => (key ? delete nuxtApp.payload.data[key] : (nuxtApp.payload.data = {})),
  refreshNuxtData: async () => {},
  $fetch: (url, { query, signal }) => new Promise((resolve, reject) => requests.push({ url, query, signal, resolve, reject })),
  // Nuxt's part: a new key keeps the old data, cancels the old request and starts its own.
  useAsyncData(key, handler, options) {
    const data = shallowRef(options.default())
    const error = shallowRef()
    let controller
    const execute = async () => {
      controller?.abort()
      const { signal } = (controller = new AbortController())
      try {
        const answer = await handler(nuxtApp, { signal })
        if (!signal.aborted) data.value = answer
      } catch (cause) {
        if (!signal.aborted) [data.value, error.value] = [options.default(), cause]
      }
    }
    watch(key, execute, { flush: "sync", immediate: true })
    return { data, error, refresh: execute }
  },
})
const { forgetRecent, refreshStems, useScopedFetch } = await import("../app/composables/useApi.ts")

// Not strings: a page of HTML is how a missing route answers, and useScopedFetch refuses it.
const [mine, ours, fresh] = [1, 2, 3]
const settle = () => new Promise((resolve) => setImmediate(resolve))
const answer = async (value) => { requests.at(-1).resolve(value); await settle() }
const fail = async (error) => { requests.at(-1).reject(error); await settle() }

function open(t, options = {}) {
  nuxtApp.payload.data = {}
  user.value = { id: "ana" }
  scope.value = "me"
  requests = []
  t.mock.timers.enable({ apis: ["Date"] })
  const page = effectScope()
  t.after(() => page.stop())
  return page.run(() => useScopedFetch("/api/accounts", { key: "accounts", default: () => null, keep: true, ...options }))
}
async function visitBoth(view) {
  await answer(mine)
  scope.value = "household"
  await answer(ours)
  assert.equal(view.data.value, ours)
}

test("coming back shows the last answer at once and asks for a fresh one, once", async (t) => {
  const view = open(t)
  await visitBoth(view)
  scope.value = "me"
  assert.equal(view.data.value, mine)
  assert.equal(requests.length, 3)
  await answer(fresh)
  assert.equal(view.data.value, fresh)
})

test("a fresh answer that says the same doesn't draw the view again", async (t) => {
  const view = open(t)
  const first = { name: "Main", balance: 1 }
  await answer(first)
  scope.value = "household"
  await answer(ours)
  scope.value = "me"
  await answer({ name: "Main", balance: 1 })
  assert.equal(view.data.value, first)
  scope.value = "household"
  scope.value = "me"
  await answer({ name: "Main", balance: 2 })
  assert.deepEqual(view.data.value, { name: "Main", balance: 2 })
})

test("a view that doesn't ask for it remembers nothing", async (t) => {
  const view = open(t, { keep: undefined })
  await visitBoth(view)
  scope.value = "me"
  assert.equal(view.data.value, ours)
  assert.deepEqual(nuxtApp.payload.data, {})
})

for (const [name, change] of [
  ["a change", () => refreshStems("overview")],
  ["signing out or changing households", () => clearNuxtData()],
  ["another person signing in", () => (user.value = { id: "bo" })],
  ["five minutes", (t) => t.mock.timers.tick(5 * 60_000)],
])
  test(`${name} forgets the last answers`, async (t) => {
    const view = open(t)
    await visitBoth(view)
    change(t)
    scope.value = "me"
    assert.notEqual(view.data.value, mine)
  })

test("an answer the server refuses is forgotten; a dropped connection keeps it", async (t) => {
  const view = open(t)
  await visitBoth(view)
  scope.value = "me"
  await fail(new Error("offline"))
  scope.value = "household"
  scope.value = "me"
  assert.equal(view.data.value, mine)
  await fail(Object.assign(new Error("gone"), { status: 404 }))
  assert.equal(view.data.value, null)
  scope.value = "household"
  scope.value = "me"
  assert.notEqual(view.data.value, mine)
})

test("an answer that crossed a change is asked for again", async (t) => {
  const view = open(t)
  forgetRecent()
  await answer(mine)
  assert.equal(requests.length, 2)
  assert.equal(view.data.value, null)
  await answer(fresh)
  assert.equal(view.data.value, fresh)
  assert.equal(requests.length, 2)
})

test("a request someone left isn't remembered", async (t) => {
  const view = open(t)
  const left = requests[0]
  scope.value = "household"
  await answer(ours)
  left.reject(new DOMException("left", "AbortError"))
  await settle()
  scope.value = "me"
  assert.equal(view.data.value, ours)
})

test("remembers a bounded number of answers, dropping the oldest", async (t) => {
  const month = ref(0)
  const view = open(t, { query: () => ({ month: month.value }) })
  await answer(0)
  for (month.value = 1; month.value < 40; month.value++) await answer(month.value)
  assert.equal(nuxtApp.payload.data["recent-answers"].answers.size, 24)
  month.value = 0
  assert.notEqual(view.data.value, 0)
  month.value = 30
  assert.equal(view.data.value, 30)
})
