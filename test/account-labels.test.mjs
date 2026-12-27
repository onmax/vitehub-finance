import assert from "node:assert/strict"
import { registerHooks } from "node:module"
import test from "node:test"
import { createRenderer, nextTick, shallowRef } from "vue"
import en from "../app/locales/en.json" with { type: "json" }
import es from "../app/locales/es.json" with { type: "json" }

const aliases = registerHooks({
  resolve(specifier, context, next) {
    return next(specifier === "#shared/money" ? import.meta.resolve("../shared/money.ts") : specifier, context)
  },
})
const { ACCOUNT_KINDS, ACCOUNT_VISIBILITY, CONNECTION_STATUS, MANUAL_STATUS } = await import("../app/utils/accounts.ts")
aliases.deregister()

test("account labels follow catalog changes after the first row and then every row unmounts", async (t) => {
  const messages = shallowRef(en)
  globalThis.translate = t.mock.fn(key => messages.value[key])
  t.after(() => { delete globalThis.translate })
  const renderer = createRenderer({ createComment: () => ({}), insert() {}, remove() {}, parentNode() {}, nextSibling() {} })
  function mount() {
    const row = {}
    const app = renderer.createApp({
      render() {
        row.labels = [ACCOUNT_KINDS.savings.label, ACCOUNT_VISIBILITY.private.label, CONNECTION_STATUS.active.label, MANUAL_STATUS.label]
        return null
      },
    })
    app.mount({})
    return { row, app }
  }

  const first = mount()
  const second = mount()
  assert.equal(translate.mock.callCount(), 4)
  assert.deepEqual(second.row.labels, [en.savings, en.private, en.upToDate, en.manual])
  first.app.unmount()
  messages.value = es
  await nextTick()
  assert.deepEqual(second.row.labels, [es.savings, es.private, es.upToDate, es.manual])
  second.app.unmount()

  messages.value = { ...es, private: "Nuevo" }
  const last = mount()
  assert.deepEqual(last.row.labels, [es.savings, "Nuevo", es.upToDate, es.manual])
  last.app.unmount()
})
