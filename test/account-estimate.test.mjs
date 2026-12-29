import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { stripTypeScriptTypes } from "node:module"
import test from "node:test"
import * as vue from "vue"
import { compileScript, parse } from "vue/compiler-sfc"
import { addDays } from "../server/utils/dates.ts"

const source = readFileSync(new URL("../app/pages/accounts/[id].vue", import.meta.url), "utf8")
const script = compileScript(parse(source).descriptor, { id: "account" })
const js = stripTypeScriptTypes(script.content)
  .replace(/from ['"]vue['"]/, `from "${import.meta.resolve("vue")}"`)
  .replace(/import .* from "#components"/, "const CsvImportModal = {}")
const { default: Account } = await import(`data:text/javascript,${encodeURIComponent(js)}`)

test("the estimated history follows the open account, its balance and its transactions without a second request", t => {
  const changes = [{ date: "2026-03-02", amountMinor: 10 }, { date: "2026-02-28", amountMinor: -40 }]
  const account = vue.shallowRef({ id: "a", balanceMinor: 100, history: [{ date: "2026-03-02", balanceMinor: 100 }], dailyChanges: changes })
  const refreshed = []
  Object.assign(globalThis, vue, {
    useRoute: () => ({ params: { id: "a" } }),
    useScopedFetch: () => ({ data: account }),
    useHead() {}, useShared() {}, useNotify() {}, useMoney: () => ({}), useOverlay() {},
    today: () => "2026-03-02",
    addDays,
    $fetch: (url) => refreshed.push(url),
  })
  const scope = vue.effectScope()
  t.after(() => scope.stop())
  const page = scope.run(() => Account.setup({}, { expose() {} }))
  const balances = () => page.history.value.map(day => [day.date, day.balanceMinor])
  assert.deepEqual(balances(), [["2026-02-28", 90], ["2026-03-01", 90], ["2026-03-02", 100]])
  account.value = { ...account.value, id: "b", balanceMinor: 500 }
  assert.deepEqual(balances(), [["2026-02-28", 490], ["2026-03-01", 490], ["2026-03-02", 500]])
  // A CSV import refreshes the same account.
  account.value = { ...account.value, dailyChanges: [{ date: "2026-03-01", amountMinor: 200 }] }
  assert.deepEqual(balances(), [["2026-03-01", 500], ["2026-03-02", 500]])
  account.value = { ...account.value, dailyChanges: [] }
  assert.deepEqual(balances(), [["2026-03-02", 100]])
  assert.deepEqual(refreshed, [])
})
