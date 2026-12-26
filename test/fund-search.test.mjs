import assert from "node:assert/strict"
import test from "node:test"
import { effectScope, nextTick, ref, shallowRef, watch } from "vue"
import { useFundSearch } from "../app/composables/useFundSearch.ts"

Object.assign(globalThis, { ref, shallowRef, watch })

function dialog(t, fetch) {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  globalThis.$fetch = t.mock.fn(fetch)
  const scope = effectScope()
  t.after(() => {
    scope.stop()
    delete globalThis.$fetch
  })
  const query = ref("")
  const search = scope.run(() => useFundSearch(query))
  return {
    ...search,
    async enter(term, wait = 350) {
      query.value = term
      await nextTick()
      t.mock.timers.tick(wait)
      await nextTick()
    },
  }
}

test("a repeat after picking a fund shows the same choices immediately and cancels pending typing", async (t) => {
  const funds = [{ id: "A" }, { id: "B" }]
  const search = dialog(t, async () => funds)
  await search.enter("index")
  await search.enter("")
  assert.deepEqual(search.matches.value, [])
  await search.enter("ind", 200)
  await search.enter("index", 0)
  assert.deepEqual(search.matches.value, funds)
  assert.equal(search.searching.value, false)
  t.mock.timers.tick(500)
  assert.equal($fetch.mock.callCount(), 1)
})

test("a slow reply cannot replace a cached result", async (t) => {
  const slow = Promise.withResolvers()
  const search = dialog(t, (_, { query }) => query.q === "slow" ? slow.promise : Promise.resolve([{ id: "A" }]))
  await search.enter("index")
  await search.enter("slow")
  await search.enter("index", 0)
  assert.ok($fetch.mock.calls[1].arguments[1].signal.aborted)
  slow.resolve([{ id: "B" }])
  await nextTick()
  assert.deepEqual(search.matches.value, [{ id: "A" }])
})

test("dropped requests and empty results can be retried", async (t) => {
  let calls = 0
  const search = dialog(t, async () => {
    if (++calls === 1) throw new Error("dropped")
    return calls === 2 ? [] : [{ id: "A" }]
  })
  await search.enter("index")
  assert.equal(search.failed.value, true)
  await search.enter("")
  await search.enter("index")
  assert.equal(search.failed.value, false)
  assert.deepEqual(search.matches.value, [])
  await search.enter("")
  await search.enter("index")
  assert.deepEqual(search.matches.value, [{ id: "A" }])
})
