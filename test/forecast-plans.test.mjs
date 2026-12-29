import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { stripTypeScriptTypes } from "node:module"
import test from "node:test"
import * as vue from "vue"

const source = readFileSync(new URL("../app/composables/useForecastPlans.ts", import.meta.url), "utf8")
const js = stripTypeScriptTypes(source)
  .replace(/import \{ useStorage \} from .*/, "const useStorage = (key, value) => ref(value)")
  .replace("'valibot'", `"${import.meta.resolve("valibot")}"`)
  .replace(/'#shared\/([\w-]+)'/g, (_, name) => `"${new URL(`../shared/${name}.ts`, import.meta.url)}"`)
Object.assign(globalThis, vue, {
  translate: key => key,
  useMe: () => ({ data: vue.ref({ user: { id: "me" }, household: { id: "home" } }) }),
  useScope: () => vue.ref("me"),
})
const { useForecastPlans } = await import(`data:text/javascript,${encodeURIComponent(js)}`)

/** A server that keeps scenarios, behind a list read that works like Nuxt's: a failure empties the list. */
function open({ loaded = true } = {}) {
  const server = [{ id: "old", name: "Old", ownerId: "me", visibility: "private", scenario: { skip: [], incomeChange: 0, oneOff: null } }]
  const list = { data: vue.shallowRef(loaded ? [...server] : []), status: vue.ref(loaded ? "success" : "pending") }
  let finish
  const reading = new Promise(resolve => { finish = () => { list.data.value = [server[0]]; list.status.value = "success"; resolve() } })
  list.refresh = async options => {
    if (options?.dedupe === "defer" && list.status.value === "pending") return reading
    list.data.value = []
    list.status.value = "error"
  }
  globalThis.useFetch = () => list
  globalThis.$fetch = async (url, { method, body }) => {
    const id = url.split("/")[4]
    if (method === "DELETE") return void server.splice(server.findIndex(plan => plan.id === id), 1)
    const plan = { ...body, id: id ?? `new${server.length}`, ownerId: "me" }
    if (id) server[server.findIndex(item => item.id === id)] = plan
    else server.push(plan)
    return plan
  }
  return { ...useForecastPlans(), finish, names: () => server.map(plan => plan.name) }
}

test("saving, editing and deleting scenarios works while the list can't be read", async () => {
  const page = open()
  await page.save("Trip", "private")
  assert.equal(page.active.value.name, "Trip")
  assert.deepEqual(page.plans.value.map(plan => plan.name), ["Old", "Trip"])

  await page.save("Long trip", "private")
  assert.deepEqual(page.names(), ["Old", "Long trip"])
  assert.deepEqual(page.plans.value.map(plan => plan.name), ["Old", "Long trip"])

  await page.remove()
  assert.equal(page.active.value, null)
  assert.deepEqual(page.names(), ["Old"])
  assert.deepEqual(page.plans.value.map(plan => plan.name), ["Old"])
})

test("a scenario saved before the list loads stays in it", async () => {
  const page = open({ loaded: false })
  const saving = page.save("Trip", "private")
  await new Promise(setImmediate)
  page.finish()
  await saving
  assert.deepEqual(page.plans.value.map(plan => plan.name), ["Old", "Trip"])
  assert.equal(page.active.value.name, "Trip")
})
