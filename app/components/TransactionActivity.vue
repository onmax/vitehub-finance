<script setup lang="ts">
import type { TransactionActivity } from "#shared/review"

const props = defineProps<{ id: string; revision?: string }>()
const { data, error, status, refresh } = useFetch<TransactionActivity[]>(`/api/transactions/${encodeURIComponent(props.id)}/activity`, {
  default: () => [],
  // Each save adds an entry. Reloading in place keeps the list, and the drawer's scroll position, until it arrives.
  watch: [() => props.revision],
})
const labels = { imported: "transactionImported", edited: "transactionEdited", undone: "transactionUndone" } as const
</script>

<template>
  <section v-if="data.length || error || status === 'pending'" class="space-y-2 text-sm">
    <h3 class="font-medium">{{ $t('transactionActivity') }}</h3>
    <PageError v-if="error" :error="error" @retry="refresh()" />
    <USkeleton v-else-if="status === 'pending' && !data.length" class="h-5 w-48" />
    <ul class="divide-y divide-default">
      <li v-for="(entry, index) in data" :key="index" class="py-2 wrap-anywhere">
        {{ $t(labels[entry.action]) }} · {{ entry.author }}
        <p class="text-xs text-muted tabular-nums">
          {{ formatDateTime(new Date(entry.at)) }}<template v-if="entry.model"> · {{ entry.model }}</template>
          <a v-if="entry.link" :href="entry.link" target="_blank" rel="noopener noreferrer" class="underline underline-offset-2">{{ $t('openSession') }}</a>
        </p>
      </li>
    </ul>
  </section>
</template>
