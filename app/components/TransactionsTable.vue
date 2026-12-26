<script setup lang="ts">
import type { TableColumn } from "@nuxt/ui"
import { defaultRangeExtractor, useVirtualizer } from "@tanstack/vue-virtual"
import type { Range } from "@tanstack/vue-virtual"
import type { Transaction } from "#shared/api"

// Mercury's transactions table: date, who and what (with a monogram), category (changeable in place), account and
// owner, and the amount on the right. On phones it becomes a list grouped by day. A row opens its details. A list of
// up to WINDOW_FROM rows is drawn whole, so find-in-page and the keyboard reach every row. A longer one scrolls inside
// the dashboard panel's body and only draws the rows on screen (and a few around them), plus the focused row, if it is
// not far, so scrolling does not drop the focus.
const WINDOW_FROM = 100
const FOCUS_SPAN = 100
const props = defineProps<{ rows: Transaction[]; loading?: boolean; shared?: boolean }>()
const selected = defineModel<string[]>("selected", { default: () => [] })
const emit = defineEmits<{ open: [transaction: Transaction]; category: [transaction: Transaction, categoryId: string | null] }>()

const desktop = useMediaQuery("(min-width: 768px)")
const root = useTemplateRef<HTMLElement>("root")
const scroller = () => root.value?.closest<HTMLElement>("[data-slot='body']") ?? null
const { find } = useCategories()
const title = (row: Transaction) => row.counterparty || row.description

const editable = computed(() => props.rows.filter((row) => row.canEdit))
const allSelected = computed(() => editable.value.length > 0 && editable.value.every((row) => selected.value.includes(row.id)))
const partiallySelected = computed(() => editable.value.some((row) => selected.value.includes(row.id)) && !allSelected.value)
function toggle(id: string, value: boolean) {
  selected.value = value ? [...new Set([...selected.value, id])] : selected.value.filter((item) => item !== id)
}
function toggleAll(value: boolean) {
  const ids = new Set(editable.value.map((row) => row.id))
  selected.value = value ? [...new Set([...selected.value, ...ids])] : selected.value.filter((id) => !ids.has(id))
}
const columns = computed<TableColumn<Transaction>[]>(() => [
  { id: "select", meta: { class: { th: "w-12", td: "w-12" } } },
  { accessorKey: "date", header: translate('date'), meta: { class: { th: "w-24", td: "w-24 money text-muted" } } },
  { id: "description", header: translate('description'), meta: { class: { td: "max-w-0" } } },
  { id: "category", header: translate('category'), meta: { class: { th: "w-48", td: "w-48 py-1.5" } } },
  { id: "account", header: translate('account'), meta: { class: { th: "w-48 hidden xl:table-cell", td: "w-48 hidden xl:table-cell" } } },
  { accessorKey: "amountMinor", header: translate('amount'), meta: { class: { th: "w-36 text-right", td: "w-36 text-right" } } },
])

// The phone list is flat: a day's heading (its date), then that day's rows.
const items = computed(() => props.rows.flatMap((row, index) => (row.date === props.rows[index - 1]?.date ? [row] : [row.date, row])))
// The row that has keyboard focus, found again by its id when rows load or change.
const focused = ref<string>()
function trackFocus({ target }: FocusEvent) {
  const index = Number((target as HTMLElement).closest<HTMLElement>("[data-index]")?.dataset.index)
  const item = (desktop.value ? props.rows : items.value)[index]
  focused.value = typeof item === "object" ? item.id : undefined
}
// The indexes to draw. A table's rows must stay next to each other, so on desktop the rows between the window and the
// focused one are drawn too. Phone rows are placed one by one, so the focused one is just added.
function rangeExtractor(range: Range) {
  if (props.rows.length <= WINDOW_FROM) return Array.from({ length: range.count }, (_, index) => index)
  const indexes = defaultRangeExtractor(range)
  const list = desktop.value ? props.rows : items.value
  const at = focused.value ? list.findIndex((item) => typeof item === "object" && item.id === focused.value) : -1
  if (at < 0 || indexes.includes(at)) return indexes
  if (!desktop.value) return [...indexes, at].sort((a, b) => a - b)
  const [first, last] = [indexes[0]!, indexes.at(-1)!]
  if (at < first && first - at <= FOCUS_SPAN) return [...Array.from({ length: first - at }, (_, i) => at + i), ...indexes]
  if (at > last && at - last <= FOCUS_SPAN) return [...indexes, ...Array.from({ length: at - last }, (_, i) => last + 1 + i)]
  return indexes
}

const virtualizer = useVirtualizer(computed(() => ({
  count: desktop.value ? 0 : items.value.length,
  getScrollElement: () => (desktop.value ? null : scroller()),
  estimateSize: (index: number) => (typeof items.value[index] === "string" ? 29 : 57),
  getItemKey: (index: number) => { const item = items.value[index]!; return typeof item === "string" ? `day:${(items.value[index + 1] as Transaction).id}` : item.id },
  rangeExtractor,
  overscan: 12,
})))
const visible = computed(() => virtualizer.value.getVirtualItems().map(({ key, index, start }) => ({ key: String(key), index, start, item: items.value[index]! })))
const measure = (el: unknown) => { if (el instanceof Element) virtualizer.value.measureElement(el) }

// UTable rows are buttons for the mouse; Enter and Space open them from the keyboard too.
function onKeydown(event: KeyboardEvent) {
  const target = event.target as HTMLElement
  if ((event.key !== "Enter" && event.key !== " ") || target.dataset.slot !== "tr") return
  event.preventDefault()
  target.click()
}
</script>

<template>
  <div ref="root" @focusin="trackFocus" @focusout="focused = undefined">
    <template v-if="loading && rows.length === 0">
      <div class="divide-y divide-default" aria-busy="true" :aria-label="$t('loadingTransactions')">
        <div v-for="index in 8" :key="index" class="flex h-[53px] items-center gap-3 px-4">
          <USkeleton class="hidden h-4 w-14 md:block" />
          <USkeleton class="size-8 rounded-md" />
          <div class="flex flex-1 flex-col gap-1.5">
            <USkeleton class="h-3.5 w-40 max-w-full" />
            <USkeleton class="h-3 w-24 md:hidden" />
          </div>
          <USkeleton class="hidden h-6 w-32 md:block" />
          <USkeleton class="h-4 w-20" />
        </div>
      </div>
    </template>

    <UTable
      v-else-if="desktop"
      :data="rows"
      :columns="columns"
      :get-row-id="(row: Transaction) => row.id"
      sticky
      :virtualize="{ estimateSize: 53, getScrollElement: scroller, rangeExtractor }"
      :on-select="(_event: Event, row: { original: Transaction }) => emit('open', row.original)"
      :ui="{
        base: 'table-fixed',
        // The header sticks inside the panel's body, whose padding would leave a gap above it.
        thead: 'bg-default/90 -top-6',
        th: 'px-4 first:ps-4 sm:first:ps-6 last:pe-4 sm:last:pe-6',
        td: 'px-4 first:ps-4 sm:first:ps-6 last:pe-4 sm:last:pe-6 text-default',
        tr: 'cursor-pointer',
      }"
      @keydown="onKeydown"
    >
      <template #select-header>
        <UCheckbox :model-value="partiallySelected ? 'indeterminate' : allSelected" :aria-label="$t('transactionSelectPage')" :disabled="!editable.length" @update:model-value="(value) => toggleAll(value === true)" @click.stop />
      </template>
      <template #select-cell="{ row }">
        <UCheckbox :model-value="selected.includes(row.original.id)" :aria-label="$t('transactionSelectOne', { name: title(row.original) })" :disabled="!row.original.canEdit" @update:model-value="(value) => toggle(row.original.id, value === true)" @click.stop />
      </template>
      <template #date-cell="{ row }">{{ formatDay(row.original.date) }}</template>
      <template #description-cell="{ row }">
        <div class="flex min-w-0 items-center gap-3" :class="row.original.excluded && 'opacity-60'">
          <Monogram :name="title(row.original)" />
          <div class="min-w-0">
            <p class="flex items-center gap-1.5 truncate font-medium text-highlighted" :title="title(row.original)">
              <span class="truncate">{{ title(row.original) }}</span>
              <UIcon v-if="row.original.note" name="i-lucide-sticky-note" class="size-3.5 shrink-0 text-dimmed" :aria-label="$t('hasANote')" />
            </p>
            <p v-if="row.original.transferWith" class="flex items-center gap-1 truncate text-xs text-muted">
              <UIcon name="i-lucide-arrow-left-right" class="size-3 shrink-0" />
              <span class="truncate">{{ row.original.amountMinor < 0 ? $t('to3') : $t('from') }} {{ row.original.transferWith }}</span>
            </p>
            <p v-else-if="row.original.counterparty && row.original.description !== row.original.counterparty" class="truncate text-xs text-muted" :title="row.original.description">
              {{ row.original.description }}
            </p>
          </div>
          <UBadge v-if="row.original.status === 'pending'" color="neutral" variant="outline" size="sm" :label="$t('pending')" class="shrink-0" />
          <UIcon v-if="row.original.review?.reviewedAt" name="i-lucide-circle-check" class="size-4 shrink-0 text-success" :aria-label="$t('transactionReviewed')" />
          <UBadge v-if="row.original.review?.assignedTo" color="neutral" variant="outline" size="sm" icon="i-lucide-user-round-check" :label="$t('transactionAssigned')" />
          <UBadge v-if="row.original.excluded" color="neutral" variant="outline" size="sm" icon="i-lucide-eye-off" :label="$t('excluded')" class="shrink-0" />
          <UBadge v-if="row.original.hidden" color="neutral" variant="outline" size="sm" icon="i-lucide-lock" :label="$t('onlyYou')" class="shrink-0" />
        </div>
      </template>
      <template #category-cell="{ row }">
        <div class="flex items-center">
          <CategorySelect
            v-if="row.original.canEdit && !row.original.review?.splits.length"
            :model-value="row.original.categoryId"
            variant="ghost"
            size="sm"
            :suggested="row.original.categorySource === 'ai'"
            class="min-w-0 flex-1"
            :aria-label="$t('categoryFor', { value1: title(row.original) })"
            @update:model-value="(value) => emit('category', row.original, value ?? null)"
          />
          <span v-else class="flex min-w-0 flex-1 items-center gap-2 text-sm" :title="$t('thisAccountIsSharedViewOnly')">
            <CategoryIcon :icon="find(row.original.categoryId)?.icon" :color="find(row.original.categoryId)?.color" size="sm" />
            <span class="truncate">{{ row.original.review?.splits.length ? $t('transactionSplitCount', { count: row.original.review.splits.length }) : find(row.original.categoryId)?.name ?? $t('uncategorized') }}</span>
            <UIcon v-if="row.original.categorySource === 'ai'" name="i-lucide-sparkles" class="size-3 shrink-0 text-dimmed" :aria-label="$t('suggestedByAi')" />
          </span>
        </div>
      </template>
      <template #account-cell="{ row }">
        <span class="flex min-w-0 items-center gap-2">
          <AccountMark :account-id="row.original.accountId" />
          <span class="truncate text-muted" :title="row.original.accountName">{{ row.original.accountName }}</span>
          <OwnerAvatar v-if="shared" :name="row.original.ownerName" :user-id="row.original.ownerId" size="3xs" class="shrink-0" />
        </span>
      </template>
      <template #amountMinor-cell="{ row }">
        <Money
          :minor="row.original.amountMinor"
          :currency="row.original.currency"
          tone="in"
          original="below"
          class="font-medium"
          :class="row.original.excluded && 'text-dimmed line-through'"
        />
      </template>
    </UTable>

    <div v-else role="list" class="relative" :style="{ height: `${virtualizer.getTotalSize()}px` }">
      <div
        v-for="{ key, index, start, item } in visible"
        :key="key"
        :ref="measure"
        :data-index="index"
        :role="typeof item === 'string' ? undefined : 'listitem'"
        class="absolute inset-x-0 top-0"
        :style="{ transform: `translateY(${start}px)` }"
      >
        <h3 v-if="typeof item === 'string'" class="border-b border-default bg-muted px-4 py-1.5 text-xs font-medium text-muted">
          {{ formatDay(item) }}
        </h3>
        <div v-else class="flex items-center ps-4" :class="typeof items[index - 1] !== 'string' && index > 0 && 'border-t border-default'">
          <UCheckbox :model-value="selected.includes(item.id)" :aria-label="$t('transactionSelectOne', { name: title(item) })" :disabled="!item.canEdit" @update:model-value="(value) => toggle(item.id, value === true)" />
          <button
            type="button"
            class="flex min-h-14 w-full cursor-pointer items-center gap-3 px-4 py-2 text-left transition-colors duration-150 active:bg-elevated"
            :class="item.excluded && 'opacity-60'"
            @click="emit('open', item)"
          >
            <CategoryIcon :icon="find(item.categoryId)?.icon" :color="find(item.categoryId)?.color" />
            <span class="min-w-0 flex-1">
              <span class="flex items-center gap-1.5 text-sm font-medium text-highlighted">
                <span class="truncate">{{ title(item) }}</span>
                <UIcon v-if="item.review?.reviewedAt" name="i-lucide-circle-check" class="size-3.5 shrink-0 text-success" :aria-label="$t('transactionReviewed')" />
                <UIcon v-if="item.review?.assignedTo" name="i-lucide-user-round-check" class="size-3.5 shrink-0 text-muted" :aria-label="$t('transactionAssigned')" />
                <UIcon v-if="item.hidden" name="i-lucide-lock" class="size-3.5 shrink-0 text-dimmed" :aria-label="$t('onlyYouSeeThis')" />
              </span>
              <span class="flex items-center gap-1.5 truncate text-xs text-muted">
                <span v-if="item.transferWith" class="truncate">{{ item.accountName }} {{ item.amountMinor < 0 ? "→" : "←" }} {{ item.transferWith }}</span>
                <span v-else class="truncate">
                  {{ item.review?.splits.length ? $t('transactionSplitCount', { count: item.review.splits.length }) : find(item.categoryId)?.name ?? $t('uncategorized') }}
                  <UIcon v-if="item.categorySource === 'ai'" name="i-lucide-sparkles" class="size-3 align-[-1px]" :aria-label="$t('suggestedByAi')" />
                  · {{ item.accountName }}
                </span>
                <span v-if="item.status === 'pending'" class="shrink-0">{{ $t('pending2') }}</span>
              </span>
            </span>
            <Money :minor="item.amountMinor" :currency="item.currency" tone="in" original="below" class="text-sm font-medium" :class="item.excluded && 'line-through'" />
          </button>
        </div>
      </div>
    </div>
  </div>
</template>
