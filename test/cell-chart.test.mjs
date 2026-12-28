import assert from "node:assert/strict"
import test from "node:test"
import { createCellChart } from "../app/utils/cell-chart.ts"

function mount(t, reduced = false) {
  const circles = [], buttons = [], frames = new Map()
  let id = 0
  function element(tag) {
    const el = {
      style: {}, events: {}, attrs: {},
      setAttribute(key, value) { this.attrs[key] = value },
      addEventListener(key, listener) { this.events[key] = listener },
      appendChild() {}, replaceChildren() {},
      remove() { this.removed = true },
    }
    if (tag === "circle") circles.push(el)
    if (tag === "g") buttons.push(el)
    return el
  }
  Object.assign(globalThis, {
    document: { createElementNS: (_, tag) => element(tag) },
    matchMedia: () => ({ matches: reduced }),
    requestAnimationFrame(callback) { frames.set(++id, callback); return id },
    cancelAnimationFrame(key) { frames.delete(key) },
  })
  t.after(() => {
    for (const key of ["document", "matchMedia", "requestAnimationFrame", "cancelAnimationFrame"]) delete globalThis[key]
  })
  const chart = createCellChart(element("svg"), { id: "budget", width: 720, height: 360, minR: 22, fontMax: 15 })
  function tick() {
    assert.equal(frames.size, 1)
    const [key, callback] = frames.entries().next().value
    frames.delete(key)
    callback(id * 100) // Slow frames
  }
  return { chart, frames, tick, circles, buttons }
}

const items = Array.from({ length: 9 }, (_, i) => ({ id: String(i), name: "Food", value: 100 + i % 7 * 120 }))
const skewed = [{ ...items[0], value: 1e7 }, ...items.slice(1)]

test("a settled chart paints once and hover wakes it again", (t) => {
  const { chart, frames, circles, buttons, tick } = mount(t)
  chart.set(items)
  const radius = Number(circles[0].attrs.r)
  assert.ok(radius > 0)
  assert.equal(frames.size, 0)
  buttons.find(el => el.attrs.role === "button").events.pointerenter()
  tick()
  assert.ok(Number(circles[0].attrs.r) > radius)
  chart.destroy()
  assert.equal(frames.size, 0)
})

test("a moving layout keeps animating unless motion is reduced", (t) => {
  const { chart, circles, tick } = mount(t)
  chart.set(skewed)
  const initial = circles.map(el => el.attrs.cx)
  tick()
  assert.notDeepEqual(circles.map(el => el.attrs.cx), initial)
  chart.destroy()
})

test("reduced motion paints immediately on first render and updates", (t) => {
  const { chart, frames, circles } = mount(t, true)
  chart.set(skewed)
  assert.equal(frames.size, 0)
  chart.set(items.slice(1))
  assert.ok(circles[0].removed)
  assert.equal(frames.size, 0)
})

test("split and merge restart animation and remove departing cells", (t) => {
  const { chart, frames, circles, tick } = mount(t)
  const parent = items.slice(0, 1), children = items.slice(1, 3)
  chart.set(parent)
  for (const [next, morph, leaving] of [
    [children, { split: { from: "0", into: ["1", "2"] } }, 0],
    [parent, { merge: { from: ["1", "2"], into: "0" } }, 2],
  ]) {
    chart.set(next, morph)
    assert.equal(frames.size, 1)
    for (let i = 0; i < 300 && frames.size; i++) tick()
    assert.ok(circles[leaving].removed)
    assert.equal(frames.size, 0)
  }
})

test("a large layout measures only cells near each other and keeps its shape", (t) => {
  const { chart, circles } = mount(t)
  const many = Array.from({ length: 100 }, (_, i) => ({ id: String(i), name: "Food", value: 100 + i % 7 * 120 }))
  const { hypot } = Math
  let distances = 0
  t.after(() => { Math.hypot = hypot })
  Math.hypot = (x, y) => { distances++; return hypot(x, y) }
  chart.set(many)
  assert.ok(distances < 1_000_000, `${distances} distances`)
  assert.deepEqual([0, 50, 99].map(i => [circles[i * 2].attrs.cx, circles[i * 2].attrs.cy].map(v => Number(v).toFixed(1))), [["339.0", "191.4"], ["483.8", "261.1"], ["446.1", "-12.5"]])
  chart.destroy()
})
