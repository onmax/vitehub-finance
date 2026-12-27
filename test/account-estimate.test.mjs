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

test("only the current account can finish estimating its history", async t => {
  const account = vue.shallowRef({ id: "a", balanceMinor: 100, history: [] })
  const requests = []
  Object.assign(globalThis, vue, {
    useRoute: () => ({ params: { id: "a" } }),
    useScopedFetch: () => ({ data: account }),
    useHead() {}, useShared() {}, useNotify() {}, useMoney: () => ({}), useOverlay() {},
    today: () => "2026-03-02",
    addDays,
    $fetch: (_, { signal }) => {
      const request = Promise.withResolvers()
      requests.push({ ...request, signal })
      return request.promise
    },
  })
  const scope = vue.effectScope()
  t.after(() => scope.stop())
  const page = scope.run(() => Account.setup({}, { expose() {} }))
  account.value = { ...account.value, id: "b", balanceMinor: 500 }
  await vue.nextTick()
  const items = ["2026-03-02", "2026-03-01"].map(date => ({ date, amountMinor: 10, status: "booked" }))
  requests[1].resolve({ items })
  await new Promise(setImmediate)
  assert.equal(page.history.value[0].balanceMinor, 490)
  requests[0].resolve({ items })
  await new Promise(setImmediate)
  assert.equal(page.history.value[0].balanceMinor, 490)
  assert.ok(requests[0].signal.aborted)
  account.value = { ...account.value, id: "c" }
  await vue.nextTick()
  scope.stop()
  assert.ok(requests[2].signal.aborted)
})
