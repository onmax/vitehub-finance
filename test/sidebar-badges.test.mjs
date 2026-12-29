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

test("sidebar badges follow existing status and alert data without starting requests", async t => {
  const data = vue.shallowRef(null)
  const alerts = vue.shallowRef(null)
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
      if (key === "alerts") return { data: alerts }
      assert.equal(key, "sync-status")
      return { data }
    },
    useScope: () => scope,
    useAccounts: () => ({ data: vue.ref([]) }),
    useDrawnRows: () => vue.ref(25),
    useDemoPerson: () => false,
    provideAccountMarks() {},
    defineShortcuts() {},
    connectPageOf: provider => provider === "bitcoin" ? "/connect/crypto" : "/connect/banks",
    MAIN_PAGES: [{ to: "/alerts" }],
    CONNECT_PAGES: [{ to: "/connect/banks" }, { to: "/connect/crypto" }],
    SECONDARY_PAGES: [],
  })
  const { connect, main } = effects.run(() => {
    const layout = Layout.setup({}, { expose() {} })
    Sidebar.setup({}, { expose() {} })
    return layout
  })
  assert.equal(main.value[0].badge, undefined)
  alerts.value = { open: 3, severity: "critical" }
  assert.equal(main.value[0].badge.label, "3")
  alerts.value = { open: 0 }
  assert.equal(main.value[0].badge, undefined)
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

test("the header loads alerts once outside the inbox and the balance breakdown uses the page's accounts", async t => {
  const { default: Navbar } = await component("../app/components/PageNavbar.vue")
  const { default: NetWorth } = await component("../app/components/OverviewNetWorth.vue")
  const route = { path: "/" }
  const alerts = vue.ref({ open: 2 })
  const useAlerts = t.mock.fn(() => ({ data: alerts }))
  Object.assign(globalThis, vue, {
    useRoute: () => route,
    useMe: () => ({}),
    useScope: () => vue.ref("me"),
    useAlerts,
    useMoney: () => ({}),
    useAccounts: () => assert.fail("the chart must not fetch accounts again"),
    ACCOUNT_KINDS: { checking: { group: "cash" } },
  })
  const context = { expose() {} }
  assert.equal(Navbar.setup({}, context).alerts, alerts)
  route.path = "/alerts"
  Navbar.setup({}, context)
  assert.equal(useAlerts.mock.callCount(), 1)

  const props = vue.shallowReactive({ accounts: [] })
  const { parts } = NetWorth.setup(props, context)
  assert.deepEqual(parts.value, [])
  props.accounts = [{ id: "bank", name: "Bank", kind: "checking", includeInNetWorth: true, balanceBaseMinor: 1200 }]
  assert.equal(parts.value[0].value, 1200)
  props.accounts = []
  assert.deepEqual(parts.value, [])
})

test("account links survive unrelated navigation and follow the current account and scope", () => {
  const route = vue.reactive({ path: "/" })
  const data = vue.shallowRef([])
  Object.assign(globalThis, vue, {
    useRoute: () => route,
    useNuxtData: () => ({ data: vue.ref(null) }),
    useAccounts: () => ({ data }),
    useDrawnRows: () => vue.ref(25),
    useDemoPerson: () => false,
    provideAccountMarks() {},
    defineShortcuts() {},
    MAIN_PAGES: [{ to: "/accounts" }],
    CONNECT_PAGES: [],
    SECONDARY_PAGES: [],
  })
  const { main } = Layout.setup({}, { expose() {} })
  const accounts = () => main.value[0]
  assert.equal(accounts().children, undefined)
  data.value = [
    { id: "a", connectionId: "bank", institution: "Bank", name: "Bank Cash" },
    { id: "b", name: "Manual" },
    { id: "c", connectionId: "bank", name: "Bank Savings" },
  ]
  const links = accounts().children
  assert.deepEqual(links.map(item => item.label), ["Bank", "Manual"])
  assert.deepEqual(links[0].children.map(item => item.label), ["Cash", "Savings"])
  route.path = "/goals"
  assert.equal(accounts().children, links)
  route.path = "/accounts/c"
  assert.equal(accounts().children[0].defaultOpen, true)
  assert.deepEqual(accounts().children[0].children.map(item => item.active), [false, true])
  route.path = "/accounts/b"
  assert.equal(accounts().children[0].defaultOpen, false)
  assert.equal(accounts().children[1].active, true)
  route.path = "/transactions"
  assert.equal(accounts().children[1].active, false)
  data.value = [data.value[1]]
  assert.deepEqual(accounts().children.map(item => item.label), ["Manual"])
})
