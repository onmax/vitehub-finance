<script setup lang="ts">
import type { Overview, TransactionPage } from "#shared/api"
import type { CellItem } from "~/utils/cell-chart"

// This month's spending as a cell chart: one cell per category, sized by what it took. Tapping a cell splits it into the
// places the money went (this month's transactions of that category, by counterparty); the crumb or Esc folds it back.
// `wide` gives it a full row: the cells beside the list instead of above it.
const props = defineProps<{ overview: Overview; wide?: boolean }>()
const { format } = useMoney()
const currency = computed(() => props.overview.currency)
const keyOf = (id: string | null) => id ?? "none"
const categories = computed(() => props.overview.spending.slice(0, 9))
const total = computed(() => props.overview.spending.reduce((sum, item) => sum + item.amountMinor, 0))
const from = computed(() => `${props.overview.month.month}-01`)

const open = ref<string | null>(null)
const places = ref<Array<{ id: string; name: string; amountMinor: number; count: number }>>([])
const loading = ref(false)
const lit = ref<string | null>(null)
const morph = ref<{ split?: { from: string; into: string[] }; merge?: { from: string[]; into: string } }>()
const openCategory = computed(() => categories.value.find((item) => keyOf(item.categoryId) === open.value))

const items = computed<CellItem[]>(() =>
  categories.value.flatMap((item): CellItem[] => {
    const id = keyOf(item.categoryId)
    const tone = cellTone(item.categoryId ? item.color : "neutral")
    const name = item.categoryId ? item.name : translate("uncategorized")
    if (id === open.value && places.value.length)
      return places.value.map((place) => ({
        id: place.id, name: place.name, sub: format(place.amountMinor, currency.value), value: place.amountMinor, boost: 1.3,
        shapeClass: tone.shape, inkClass: tone.ink,
      }))
    return [{
      id, name, sub: format(item.amountMinor, currency.value), value: item.amountMinor,
      shapeClass: tone.shape, inkClass: tone.ink, cls: open.value && open.value !== id ? "cc-dim" : undefined,
    }]
  }),
)

async function select(item: CellItem) {
  if (item.id.includes(":")) return close()
  if (open.value === item.id) return close()
  if (open.value) close()
  loading.value = true
  try {
    const page = await $fetch<TransactionPage>("/api/transactions", {
      query: { category: item.id, from: from.value, to: today(), direction: "out", limit: 200, totals: 0 },
    })
    const groups = new Map<string, { amountMinor: number; count: number }>()
    for (const row of page.items) {
      if (row.excluded) continue
      const name = (row.counterparty || row.description).trim()
      const group = groups.get(name) ?? { amountMinor: 0, count: 0 }
      group.amountMinor += Math.abs(row.amountMinor)
      group.count++
      groups.set(name, group)
    }
    const sorted = [...groups].sort((a, b) => b[1].amountMinor - a[1].amountMinor)
    const top = sorted.slice(0, 7)
    const rest = sorted.slice(7).reduce((sum, [, group]) => ({ amountMinor: sum.amountMinor + group.amountMinor, count: sum.count + group.count }), { amountMinor: 0, count: 0 })
    const list = top.map(([name, group], index) => ({ id: `${item.id}:${index}`, name, ...group }))
    if (rest.count) list.push({ id: `${item.id}:rest`, name: translate("other"), ...rest })
    if (list.length < 2) return void navigateTo(link(item.id))
    places.value = list
    morph.value = { split: { from: item.id, into: list.map((place) => place.id) } }
    open.value = item.id
  } finally {
    loading.value = false
  }
}
function close() {
  if (!open.value) return
  morph.value = { merge: { from: places.value.map((place) => place.id), into: open.value } }
  open.value = null
  places.value = []
}
onKeyStroke("Escape", () => open.value && close())

const link = (id: string) => ({ path: "/transactions", query: { category: id, from: from.value, to: today(), view: "out" } })
const rows = computed(() =>
  open.value
    ? places.value.map((place) => ({ id: place.id, name: place.name, amountMinor: place.amountMinor, icon: openCategory.value?.icon ?? null, color: openCategory.value?.color ?? null, note: translate("transactionsCount", { count: place.count }, place.count) }))
    : categories.value.map((item) => ({ id: keyOf(item.categoryId), name: item.categoryId ? item.name : translate("uncategorized"), amountMinor: item.amountMinor, icon: item.categoryId ? item.icon : null, color: item.color, note: `${Math.round((item.amountMinor / Math.max(1, total.value)) * 100)}%` })),
)
const size = computed(() => (props.wide ? { width: 560, height: 400 } : { width: 360, height: 300 }))
</script>

<template>
  <SectionCard :title="$t('spendingByCategory')" to="/budgets" :link-label="$t('budgets')">
    <template v-if="open" #action>
      <UButton icon="i-lucide-arrow-left" :label="$t('allCategories')" color="neutral" variant="link" size="sm" class="-me-1.5 text-muted" @click="close()" />
    </template>
    <p v-if="categories.length === 0" class="py-6 text-center text-sm text-muted">{{ $t('noSpendingThisMonthYet') }}</p>
    <div v-else :class="wide ? 'grid items-center gap-8 md:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]' : 'flex flex-col gap-3'">
      <div class="relative" :class="loading && 'opacity-70 transition-opacity'">
        <CellChart
          :items="items"
          :morph="morph"
          :width="size.width"
          :height="size.height"
          :highlight="lit"
          :label="$t('spendingByCategory')"
          @select="select"
          @hover="lit = $event?.id ?? null"
        />
      </div>
      <div>
        <p v-if="open && openCategory" class="mb-2 text-sm">
          <Money :minor="openCategory.amountMinor" :currency="currency" class="font-medium text-highlighted" />
          <span class="text-muted"> · {{ openCategory.name }}</span>
        </p>
        <ul class="-mx-2 flex flex-col">
          <li v-for="row in rows" :key="row.id">
            <component
              :is="open ? 'NuxtLink' : 'button'"
              :to="open ? link(open) : undefined"
              type="button"
              class="flex min-h-10 w-full items-center gap-3 rounded-md px-2 py-1 text-start transition-colors duration-150 hover:bg-elevated/60 focus-visible:outline-2 focus-visible:outline-primary"
              :class="lit === row.id && 'bg-elevated/60'"
              @pointerenter="lit = row.id"
              @pointerleave="lit = null"
              @click="!open && select({ id: row.id, name: row.name, value: row.amountMinor })"
            >
              <CategoryIcon :icon="row.icon" :color="row.color" size="sm" />
              <span class="min-w-0 flex-1 truncate text-sm text-default">{{ row.name }}</span>
              <span class="text-xs text-muted tabular-nums">{{ row.note }}</span>
              <Money :minor="row.amountMinor" :currency="currency" class="w-20 text-end text-sm text-highlighted" />
            </component>
          </li>
        </ul>
        <p class="mt-3 text-xs text-muted">
          <span class="money">{{ format(total, currency) }}</span> {{ $t('spentIn', { count: formatCount(overview.spending.length) }, overview.spending.length) }}
        </p>
      </div>
    </div>
  </SectionCard>
</template>
