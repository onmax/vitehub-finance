import assert from "node:assert/strict"
import { registerHooks } from "node:module"
import test from "node:test"
import { useOverlay } from "@nuxt/ui/composables/useOverlay"
import { effectScope } from "vue"

const aliases = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "#components") return { shortCircuit: true, url: "data:text/javascript,export const ConfirmModal = {}" }
    return next(specifier, context)
  },
})
const { useConfirm } = await import("../app/composables/useConfirm.ts")
aliases.deregister()

test("visiting connection lists leaves no unused dialogs and the same row can confirm twice", async () => {
  // The app's overlay provider outlives the pages. Share it explicitly in Node, where VueUse disables sharing.
  const provider = useOverlay()
  globalThis.useOverlay = () => provider
  for (let visit = 0; visit < 10; visit++) {
    const page = effectScope()
    page.run(() => Array.from({ length: 20 }, () => useConfirm()))
    page.stop()
    assert.equal(provider.overlays.length, 0)
  }

  const confirm = useConfirm()
  for (const confirmed of [false, true]) {
    const result = confirm({ title: "Remove connection?" })
    assert.equal(provider.overlays.length, 1)
    const [dialog] = provider.overlays
    assert.ok(dialog.isOpen)
    provider.close(dialog.id, confirmed ? { confirmed, checked: true } : undefined)
    provider.unmount(dialog.id)
    assert.deepEqual(await result, { confirmed, checked: confirmed })
    assert.equal(provider.overlays.length, 0)
  }
})
