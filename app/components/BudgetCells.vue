<script setup lang="ts">
import type { Budget } from "#shared/api"
import type { CellItem } from "~/utils/cell-chart"

// The month's budgets as cells: each sized by its limit and filled from the bottom by what's spent, so a full cell is a
// used-up budget and an outlined red one went over. A cell opens that category's transactions for the month.
const props = defineProps<{ budgets: Budget[]; currency: string; month: string }>()
const { format } = useMoney()
const { find } = useCategories()
const lit = ref<string | null>(null)

const items = computed<CellItem[]>(() =>
  props.budgets.map((budget) => {
    const category = find(budget.categoryId)
    const limit = budget.availableMinor ?? budget.amountMinor
    const tone = cellTone(category?.color)
    const over = budget.spentMinor > limit
    return {
      id: budget.id,
      name: category?.name ?? translate("deletedCategory"),
      sub: over ? translate("budgetCellOver", { amount: format(budget.spentMinor - limit, props.currency) }) : translate("budgetCellLeft", { amount: format(limit - budget.spentMinor, props.currency) }),
      value: limit,
      level: limit > 0 ? budget.spentMinor / limit : 1,
      shapeClass: tone.shape,
      inkClass: tone.ink,
      levelClass: tone.level,
      cls: over ? "cc-warn" : undefined,
    }
  }),
)
function select(item: CellItem) {
  const budget = props.budgets.find((entry) => entry.id === item.id)
  if (!budget) return
  navigateTo({ path: "/transactions", query: { category: budget.categoryId, from: `${props.month}-01`, to: addDays(`${addMonths(props.month, 1)}-01`, -1), view: "out" } })
}
</script>

<template>
  <CellChart :items="items" :width="720" :height="360" :highlight="lit" :label="$t('budgets')" :options="{ minR: 22, fontMax: 15 }" @select="select" @hover="lit = $event?.id ?? null" />
</template>
