import { computed, type Ref } from "vue"
import type { Transaction } from "#shared/api"

export function useTransactionSelection(props: { rows: Transaction[] }, selected: Ref<string[]>) {
  const editable = computed(() => props.rows.filter((row) => row.canEdit))
  const selectedIds = computed(() => new Set(selected.value))
  const allSelected = computed(() => editable.value.length > 0 && editable.value.every((row) => selectedIds.value.has(row.id)))
  const partiallySelected = computed(() => editable.value.some((row) => selectedIds.value.has(row.id)) && !allSelected.value)
  function toggle(id: string, value: boolean) {
    selected.value = value ? [...new Set([...selected.value, id])] : selected.value.filter((item) => item !== id)
  }
  function toggleAll(value: boolean) {
    const ids = new Set(editable.value.map((row) => row.id))
    selected.value = value ? [...new Set([...selected.value, ...ids])] : selected.value.filter((id) => !ids.has(id))
  }
  return { editable, selectedIds, allSelected, partiallySelected, toggle, toggleAll }
}
