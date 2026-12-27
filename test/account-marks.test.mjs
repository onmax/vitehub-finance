import assert from "node:assert/strict"
import test from "node:test"
import { createRenderer, h, ref, shallowRef } from "vue"
import { provideAccountMarks, useAccountMark } from "../app/composables/useAccounts.ts"

test("row icons follow the layout's accounts without fetching or keeping the previous scope", () => {
  const accounts = shallowRef([{ id: "a" }, { id: "b" }])
  const status = ref("success")
  const id = ref("a")
  const marks = []
  const Row = {
    setup() {
      marks.push(useAccountMark(() => id.value))
      return () => null
    },
  }
  const renderer = createRenderer({ createElement: () => ({}), createComment: () => ({}), insert() {}, remove() {} })
  const app = renderer.createApp({
    setup() {
      provideAccountMarks(accounts, status)
      return () => h("div", Array.from({ length: 100 }, () => h(Row)))
    },
  })
  app.mount({})
  assert.equal(marks.length, 100)
  assert.ok(marks.every(mark => mark.value === accounts.value[0]))
  id.value = null
  assert.ok(marks.every(mark => mark.value === undefined))
  id.value = "b"
  assert.equal(marks[0].value, accounts.value[1])

  status.value = "pending"
  assert.ok(marks.every(mark => mark.value === undefined))
  status.value = "error"
  assert.equal(marks[0].value, undefined)
  accounts.value = [{ id: "a" }]
  status.value = "success"
  assert.equal(marks[0].value, undefined)
  accounts.value = [{ id: "b", institution: "new" }]
  assert.equal(marks[0].value.institution, "new")
  app.unmount()
})
