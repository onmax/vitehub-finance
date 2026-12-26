import assert from "node:assert/strict"
import test from "node:test"
import { ref } from "vue"
import { useTransactionSelection } from "../app/composables/useTransactionSelection.ts"

test("page selection counts only editable rows and preserves selections outside the page", () => {
  const props = { rows: [{ id: "a", canEdit: true }, { id: "b", canEdit: true }, { id: "locked", canEdit: false }] }
  const selected = ref(["elsewhere"])
  const { selectedIds, allSelected, partiallySelected, toggle, toggleAll } = useTransactionSelection(props, selected)
  assert.equal(partiallySelected.value, false)
  toggle("b", true)
  assert.equal(partiallySelected.value, true)
  assert.equal(allSelected.value, false)
  toggleAll(true)
  assert.equal(allSelected.value, true)
  assert.equal(partiallySelected.value, false)
  assert.deepEqual(selected.value, ["elsewhere", "b", "a"])
  toggleAll(false)
  assert.deepEqual(selected.value, ["elsewhere"])
  selected.value = []
  assert.equal(selectedIds.value.size, 0)
  assert.equal(partiallySelected.value, false)
})

test("a page without editable rows is never selected", () => {
  const props = ref({ rows: [{ id: "locked", canEdit: false }] })
  const { allSelected, partiallySelected } = useTransactionSelection(props.value, ref(["locked"]))
  assert.equal(allSelected.value, false)
  assert.equal(partiallySelected.value, false)
  props.value.rows = []
  assert.equal(allSelected.value, false)
})

test("a selection change updates offscreen rows without scanning the selected array per row", () => {
  const rows = Array.from({ length: 10000 }, () => ({ id: crypto.randomUUID(), canEdit: true }))
  const ids = rows.map(row => row.id)
  ids.includes = () => assert.fail("linear membership scan")
  const selected = ref(ids)
  const { selectedIds, allSelected, partiallySelected } = useTransactionSelection({ rows }, selected)
  assert.equal(allSelected.value, true)
  const last = rows.at(-1).id
  assert.equal(selectedIds.value.has(last), true)
  selected.value.pop()
  assert.equal(selectedIds.value.has(last), false)
  assert.equal(allSelected.value, false)
  assert.equal(partiallySelected.value, true)
})
