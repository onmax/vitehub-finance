<script setup lang="ts">
import type { Recurring } from "#shared/api"

// Recurring payments by when they next happen ("Next 7 days", "Later this month", "November"…), each with its
// amount, what it was before a change, its cadence and account, and confirm or dismiss for detected ones.
const props = defineProps<{ items: Recurring[]; highlighted: string[]; shared?: boolean; pending: string[] }>()
const emit = defineEmits<{ status: [item: Recurring, status: Recurring["status"]] }>()
const { find } = useCategories()

const groups = computed(() => {
  const month = currentMonth()
  const order: string[] = []
  const map = new Map<string, Recurring[]>()
  const sorted = [...props.items].sort((a, b) => a.nextDate.localeCompare(b.nextDate))
  for (const item of sorted) {
    const days = daysFromToday(item.nextDate)
    const label =
      days < 0
        ? translate('overdue')
        : days <= 7
          ? translate('next7Days')
          : item.nextDate.startsWith(month)
            ? translate('laterThisMonth')
            : formatMonth(item.nextDate.slice(0, 7))
    if (!map.has(label)) order.push(label)
    map.set(label, [...(map.get(label) ?? []), item])
  }
  return order.map((label) => ({ label, items: map.get(label)! }))
})
</script>

<template>
  <div class="flex flex-col gap-8">
    <section v-for="group in groups" :key="group.label" :aria-label="group.label">
      <h3 class="border-b border-default pb-2 text-xs font-medium text-muted">{{ group.label }}</h3>
      <ul class="divide-y divide-default">
        <RecurringRow
          v-for="item in group.items"
          :key="item.id"
          :item="item"
          :category="find(item.categoryId)"
          :shared="shared"
          :highlighted="highlighted.includes(item.id)"
          :pending="pending.includes(item.id)"
          @status="(entry, status) => emit('status', entry, status)"
        />
      </ul>
    </section>
  </div>
</template>
