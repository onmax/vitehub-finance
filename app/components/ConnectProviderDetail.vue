<script setup lang="ts">
import type { Availability, CatalogProvider } from "~/utils/connect-catalog"

// One provider's page, as a slideover: what it is, its state, what it reads, what it can't do, how it signs in, and its
// own docs, with one action at the bottom (Executor's integration detail and Codex plugin card). A platform that can't
// be connected yet says so and offers the CSV import instead.
const props = defineProps<{ entry: CatalogProvider; availability: Availability }>()
const open = defineModel<boolean>("open", { default: false })
defineEmits<{ connect: []; import: [] }>()
const status = computed(() => {
  if (props.availability === "soon") return translate('catalogSoonStatus', { name: props.entry.name })
  if (props.availability === "setup") return translate('catalogSetupStatus')
  if (props.availability === "connected" && props.entry.auth !== "holdings") return translate('catalogConnectedStatus')
  return null
})
</script>

<template>
  <USlideover v-model:open="open" :ui="{ content: 'max-w-md', body: 'flex flex-col gap-6', footer: 'justify-end gap-2' }">
    <template #title>
      <span class="flex items-center gap-3">
        <InstitutionMark :provider="entry.provider" :name="entry.name" :plain="entry.soon" size="lg" />
        <span class="min-w-0">
          <span class="block text-base font-semibold text-highlighted">{{ entry.name }}</span>
          <span class="block font-mono text-[11px] font-normal tracking-wider text-muted uppercase">{{ CONNECT_KINDS[entry.kind].one }}</span>
        </span>
      </span>
    </template>
    <template #description>
      <span class="sr-only">{{ entry.description }}</span>
    </template>

    <template #body>
      <div class="flex flex-col gap-1.5">
        <p class="text-sm text-pretty text-toned">{{ entry.description }}</p>
        <ULink :to="`https://${entry.domain}`" target="_blank" rel="noopener" class="inline-flex items-center gap-1 self-start font-mono text-xs text-muted hover:text-highlighted">
          {{ entry.domain }}<UIcon name="i-lucide-arrow-up-right" class="size-3" />
        </ULink>
      </div>

      <p v-if="status" class="text-sm text-pretty text-toned">{{ status }}</p>

      <ConnectFacts v-if="!entry.soon" :entry="entry" />

      <ULink v-if="entry.docs" :to="entry.docs" target="_blank" rel="noopener" class="inline-flex items-center gap-1 self-start text-sm font-medium text-highlighted underline-offset-4 hover:underline">
        {{ $t('catalogDocs', { name: entry.name }) }}<UIcon name="i-lucide-arrow-up-right" class="size-3.5" />
      </ULink>
    </template>

    <template #footer>
      <UButton v-if="entry.soon" class="min-h-11" color="neutral" variant="outline" icon="i-lucide-file-up" :label="$t('importACsv')" @click="$emit('import')" />
      <UButton
        v-else-if="availability !== 'setup'"
        class="min-h-11"
        :label="catalogAction(entry, availability)"
        @click="$emit('connect')"
      />
    </template>
  </USlideover>
</template>
