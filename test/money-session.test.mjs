import assert from "node:assert/strict"
import { registerHooks } from "node:module"
import test from "node:test"
import { computed, createRenderer, h, nextTick, ref, shallowRef } from "vue"

const aliases = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "~/lib/i18n") return { shortCircuit: true, url: 'data:text/javascript,export const currentFormatLocale=()=>"en-US"' }
    if (specifier.startsWith("#shared/")) return next(new URL(`../shared/${specifier.slice(8)}.ts`, import.meta.url).href, context)
    return next(specifier, context)
  },
})
const { useDisplayCurrency, useFxRates } = await import("../app/composables/useDisplayCurrency.ts")
const { useMoney } = await import("../app/composables/useMoney.ts")
aliases.deregister()

const renderer = createRenderer({ createElement: () => ({}), createComment: () => ({}), insert() {}, remove() {}, parentNode: () => ({}), nextSibling: () => null })

test("budget rows share live currency settings within a page and retry a failed lookup on mount", async t => {
  const user = shallowRef({ id: "a", displayCurrency: "USD" })
  const me = shallowRef({ household: { currency: "EUR" } })
  const rates = shallowRef(null)
  const error = shallowRef(null)
  const profileError = shallowRef(null)
  const requests = []
  Object.assign(globalThis, {
    computed, useDisplayCurrency, useFxRates,
    useAuthSession: () => ({ user }),
    useNuxtApp: () => ({}),
    useNotify: () => ({}),
    useDemoPerson: () => ref(false),
    useState: () => ref(null),
    useMe: () => ({ data: me, error: profileError }),
    cachedUnlessRefreshed() {},
    useFetch: (_, options) => {
      requests.push(options.key)
      return { data: rates, error }
    },
  })
  const rows = []
  const count = ref(50)
  const Row = {
    setup() {
      rows.push(useMoney())
      return () => null
    },
  }
  const app = renderer.createApp({
    setup() {
      useMoney()
      return () => h("div", Array.from({ length: count.value }, () => h(Row)))
    },
  })
  app.mount({})
  t.after(() => app.unmount())
  assert.equal(rows.length, 50)
  assert.equal(requests.length, 1)
  assert.ok(rows.every(row => row.format(100) === "€1.00"))
  user.value = { ...user.value }
  assert.ok(rows.every(row => row.display === rows[0].display))
  error.value = new Error("offline")
  count.value++
  await nextTick()
  assert.equal(requests.length, 2)
  error.value = null
  rates.value = { currency: "USD", rates: { EUR: 0.5 } }
  assert.ok(rows.every(row => row.format(100) === "$2.00"))
  profileError.value = new Error("offline")
  count.value++
  await nextTick()
  assert.equal(requests.length, 3)
  profileError.value = null
  user.value = { id: "b", displayCurrency: null }
  me.value = { household: { currency: "GBP" } }
  assert.ok(requests.every(key => key.value === "fx:GBP"))
  assert.ok(rows.every(row => row.format(100) === "£1.00" && row.format(100, "EUR") === "€1.00"))
  rates.value = { currency: "GBP", rates: { EUR: 2 } }
  assert.ok(rows.every(row => row.format(100, "EUR") === "£0.50"))
})
