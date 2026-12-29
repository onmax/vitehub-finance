import assert from "node:assert/strict"
import test from "node:test"
import { effectScope, nextTick, shallowRef } from "vue"
import { useDrawnRows } from "../app/composables/useDrawnRows.ts"

const ids = (from, to) => Array.from({ length: to - from }, (_, index) => `a${from + index}`)

function setup(t, list, more) {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  let frames = new Map()
  let next = 0
  globalThis.requestAnimationFrame = (run) => (frames.set(++next, run), next)
  globalThis.cancelAnimationFrame = (id) => frames.delete(id)
  const paint = () => {
    const due = frames
    frames = new Map()
    for (const run of due.values()) run()
    t.mock.timers.tick(1)
  }
  const rows = shallowRef(list)
  const scope = effectScope()
  const drawn = scope.run(() => useDrawnRows(() => rows.value, more))
  t.after(() => scope.stop())
  return { rows, drawn, paint, scope, waiting: () => frames.size }
}

test("a short list is drawn whole", (t) => {
  const { drawn, waiting } = setup(t, ids(0, 25))
  assert.equal(drawn.value, 25)
  assert.equal(waiting(), 0)
})

test("a long list draws a screenful, then more after each paint until every row is there", (t) => {
  const { drawn, paint, waiting } = setup(t, ids(0, 180))
  assert.equal(drawn.value, 25)
  paint()
  assert.equal(drawn.value, 125)
  paint()
  assert.equal(drawn.value, 180)
  assert.equal(waiting(), 0)
})

test("the rest can come at once", (t) => {
  const { drawn, paint } = setup(t, ids(0, 600), Infinity)
  assert.equal(drawn.value, 25)
  paint()
  assert.equal(drawn.value, 600)
})

test("a refresh keeps every drawn row, and only new ones wait", async (t) => {
  const { rows, drawn, paint } = setup(t, ids(0, 60))
  paint()
  paint()
  rows.value = ids(0, 60)
  await nextTick()
  assert.equal(drawn.value, 60)
  rows.value = [...ids(0, 60), ...ids(100, 140)]
  await nextTick()
  assert.equal(drawn.value, 85)
  rows.value = ids(0, 10)
  await nextTick()
  assert.equal(drawn.value, 10)
  paint()
  assert.equal(drawn.value, 10)
})

test("leaving the page stops it", (t) => {
  const { drawn, paint, scope, waiting } = setup(t, ids(0, 600))
  scope.stop()
  assert.equal(waiting(), 0)
  paint()
  assert.equal(drawn.value, 25)
})
