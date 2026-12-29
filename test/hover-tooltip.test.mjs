import assert from "node:assert/strict"
import { registerHooks } from "node:module"
import test from "node:test"
import { createRenderer, h, nextTick } from "vue"

const aliases = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "#components") return { shortCircuit: true, url: 'data:text/javascript,export const UTooltip=(props,{slots})=>{globalThis.tooltips.push(props.text);return slots.default()}' }
    return next(specifier, context)
  },
})
const { default: HoverTooltip } = await import("../app/components/HoverTooltip.ts")
aliases.deregister()

test("a tooltip is built when a mouse reaches it, not on a tap", async () => {
  globalThis.tooltips = []
  let dot
  const renderer = createRenderer({
    createElement: () => (dot = {}), createComment: () => ({}), createText: () => ({}), insert() {}, remove() {},
    patchProp: (el, key, _old, value) => (el[key] = value), parentNode: () => ({}), nextSibling: () => null,
  })
  renderer.createApp({ render: () => h(HoverTooltip, { text: "Up to date" }, () => h("span", { "aria-label": "Up to date" })) }).mount({})
  assert.equal(dot["aria-label"], "Up to date")
  dot.onPointerenter({ pointerType: "touch" })
  await nextTick()
  assert.deepEqual(tooltips, [])
  dot.onPointerenter({ pointerType: "mouse" })
  await nextTick()
  assert.deepEqual([...new Set(tooltips)], ["Up to date"])
  assert.equal(dot["aria-label"], "Up to date")
})
