import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { stripTypeScriptTypes } from "node:module"
import test from "node:test"
import * as vue from "vue"
import { compileScript, parse } from "vue/compiler-sfc"

Object.assign(globalThis, vue, { errorStatus: error => error.status, translate: key => key })

const source = readFileSync(new URL("../app/components/ConnectionRuns.vue", import.meta.url), "utf8")
const script = compileScript(parse(source).descriptor, { id: "connection-runs" })
const js = stripTypeScriptTypes(script.content).replace(/from ['"]vue['"]/, `from "${import.meta.resolve("vue")}"`)
const { default: ConnectionRuns } = await import(`data:text/javascript,${encodeURIComponent(js)}`)

const saved = [{ id: "a" }, { id: "b" }]
const newer = [{ id: "c" }, ...saved]

/** Opens the history with `saved` loaded. `settle` ends a refresh the way Nuxt does: a failure empties the data. */
async function mount(t) {
  const data = vue.shallowRef([])
  const error = vue.shallowRef()
  globalThis.useScopedFetch = () => ({ data, error, status: vue.ref("success"), refresh() {} })
  let state
  const Runs = { ...ConnectionRuns, setup: (props, context) => { state = ConnectionRuns.setup(props, context); return () => null } }
  const app = vue.createRenderer({ createComment: () => ({}), insert() {}, remove() {} }).createApp(Runs, { connection: { id: "one" }, open: true })
  app.mount({})
  t.after(() => app.unmount())
  async function settle(rows, failure) {
    error.value = failure
    data.value = rows
    await vue.nextTick()
    return state.runs.value
  }
  assert.deepEqual(await settle(saved), saved)
  return settle
}

for (const failure of [new Error("offline"), { status: 500 }]) {
  test(`a dropped refresh keeps the loaded syncs until the next answer (${failure.status ?? failure.message})`, async t => {
    const settle = await mount(t)
    assert.deepEqual(await settle([], failure), saved)
    assert.deepEqual(await settle(newer), newer)
    assert.deepEqual(await settle([]), [])
  })
}

for (const status of [401, 403, 404]) {
  test(`losing access clears the loaded syncs (${status})`, async t => {
    const settle = await mount(t)
    assert.deepEqual(await settle([], { status }), [])
  })
}
