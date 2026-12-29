<script setup lang="ts">
import type { Availability, CatalogProvider } from "~/utils/connect-catalog"

const props = defineProps<{ entry: CatalogProvider; availability: Availability }>()
defineEmits<{ open: []; connect: [] }>()
const state = computed(() => props.availability === "available" ? null : AVAILABILITY[props.availability])
</script>

<template>
  <li :id="`provider-${entry.id}`" class="flex flex-col gap-1 py-2 sm:flex-row sm:items-center sm:gap-4">
    <button
      type="button"
      aria-haspopup="dialog"
      :aria-label="$t('catalogDetails', { name: entry.name })"
      :aria-describedby="`description-${entry.id}`"
      class="group -mx-2 flex min-w-0 cursor-pointer items-center gap-3 rounded-md px-2 py-2 text-left hover:bg-elevated/50 focus-visible:outline-2 focus-visible:outline-primary active:bg-elevated active:scale-100 sm:flex-1"
      @click="$emit('open')"
    >
      <InstitutionMark :provider="entry.provider" :name="entry.name" :plain="entry.soon" />
      <span class="min-w-0 flex-1">
        <span class="flex flex-wrap items-baseline gap-x-2">
          <span class="text-sm font-medium text-highlighted">{{ entry.name }}</span>
          <span class="wrap-anywhere font-mono text-xs text-muted">{{ entry.domain }}</span>
        </span>
        <span :id="`description-${entry.id}`" class="block text-sm text-muted">
          {{ entry.description }}
          <span v-if="state" class="flex items-center gap-1.5 text-xs font-medium text-toned">
            <span v-if="state.dot" class="size-1.5 rounded-full" :class="state.dot" aria-hidden="true" />{{ state.label }}
          </span>
        </span>
      </span>
      <UIcon name="i-lucide-chevron-right" class="size-4 shrink-0 text-muted group-hover:text-highlighted" />
    </button>
    <button
      v-if="availability === 'available' || availability === 'connected'"
      type="button"
      aria-haspopup="dialog"
      class="min-h-11 cursor-pointer shrink-0 self-start rounded-md border border-default px-3 text-sm font-medium text-highlighted hover:bg-elevated focus-visible:outline-2 focus-visible:outline-primary active:bg-accented max-sm:ms-12 sm:self-center"
      @click="$emit('connect')"
    >
      {{ catalogAction(entry, availability) }}<span class="sr-only"> {{ entry.name }}</span>
    </button>
  </li>
</template>
