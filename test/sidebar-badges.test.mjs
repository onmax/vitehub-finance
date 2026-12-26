import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { stripTypeScriptTypes } from "node:module"
import test from "node:test"
import * as vue from "vue"
import { compileScript, parse } from "vue/compiler-sfc"

function component(path) {
  const source = readFileSync(new URL(path, import.meta.url), "utf8")
  const script = compileScript(parse(source).descriptor, { id: "layout" })
  const js = stripTypeScriptTypes(script.content).replace(/from ['"]vue['"]/, `from "${import.meta.resolve("vue")}"`)
  return import(`data:text/javascript,${encodeURIComponent(js)}`)
}
const { default: Layout } = await component("../app/layouts/default.vue")
const { default: Sidebar } = await component("../app/components/SidebarSyncStatus.vue")

test("connection badges follow the existing status request without subscribing to the overview", async t => {
  const data = vue.shallowRef(null)
  const scope = vue.ref("household")
  const effects = vue.effectScope()
  t.after(() => effects.stop())
  const refreshStems = t.mock.fn()
  Object.assign(globalThis, vue, {
    refreshStems,
    document: new EventTarget(),
    useRoute: () => ({ path: "/transactions" }),
    useFetch: (url, options) => {
      assert.equal(url, "/api/sync/status")
      assert.equal(options.key, "sync-status")
      assert.equal(options.query.scope, scope)
      return { data, clear: () => { data.value = null } }
    },
    useTimeoutFn: () => ({ start() {} }),
    useEventListener() {},
    useNuxtData: key => {
      assert.equal(key, "sync-status")
      return { data }
    },
    useScope: () => scope,
    useAlerts: () => ({}),
    useAccounts: () => ({}),
    useDemoPerson: () => false,
    provideAccountMarks() {},
    defineShortcuts() {},
    connectPageOf: provider => provider === "bitcoin" ? "/connect/crypto" : "/connect/banks",
    MAIN_PAGES: [],
    CONNECT_PAGES: [{ to: "/connect/banks" }, { to: "/connect/crypto" }],
    SECONDARY_PAGES: [],
  })
  const { connect } = effects.run(() => {
    const layout = Layout.setup({}, { expose() {} })
    Sidebar.setup({}, { expose() {} })
    return layout
  })
  const counts = () => connect.value.slice(1).map(item => item.badge?.label)
  assert.deepEqual(counts(), [undefined, undefined])
  data.value = { syncing: [{}], attention: [{ provider: "bitcoin" }, { provider: "bitcoin" }, { provider: "enable_banking" }] }
  assert.deepEqual(counts(), ["1", "2"])
  await vue.nextTick()
  scope.value = "me"
  assert.deepEqual(counts(), [undefined, undefined])
  await vue.nextTick()
  assert.equal(refreshStems.mock.callCount(), 0)
  data.value = { attention: [{ provider: "bitcoin" }] }
  assert.deepEqual(counts(), [undefined, "1"])
  data.value = null
  assert.deepEqual(counts(), [undefined, undefined])
})
