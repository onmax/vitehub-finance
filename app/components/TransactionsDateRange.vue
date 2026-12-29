<script setup lang="ts">
// A date range for the transactions filter: quick presets and two date fields, in a popover. Empty means any date.
const from = defineModel<string>("from", { default: "" })
const to = defineModel<string>("to", { default: "" })
const open = ref(false)
const draft = reactive({ from: from.value, to: to.value })
// A tab can stay open past midnight, so the presets are as of the last time the popover opened.
const presets = shallowRef(datePresets())
watch(open, (value) => {
  if (!value) return
  Object.assign(draft, { from: from.value, to: to.value })
  presets.value = datePresets()
})

function apply(range: { from: string; to: string }) {
  from.value = range.from
  to.value = range.to
  open.value = false
}

const label = computed(() => {
  const preset = presets.value.find((item) => item.from === from.value && item.to === to.value)
  if (preset) return translate(preset.key)
  if (from.value && to.value) return `${formatDay(from.value, { relative: false })} – ${formatDay(to.value, { relative: false })}`
  if (from.value) return translate('since2', { value1: formatDay(from.value, { relative: false }) })
  if (to.value) return translate('until', { value1: formatDay(to.value, { relative: false }) })
  return translate('anyDate')
})
const active = computed(() => Boolean(from.value || to.value))
</script>

<template>
  <UPopover v-model:open="open" :content="{ align: 'start', sideOffset: 6 }">
    <UButton
      color="neutral"
      :variant="active ? 'soft' : 'outline'"
      icon="i-lucide-calendar"
      :label="label"
      trailing-icon="i-lucide-chevron-down"
      class="money shrink-0"
      :ui="{ trailingIcon: 'text-dimmed size-4' }"
    />
    <template #content>
      <div class="flex w-72 flex-col gap-3 p-3">
        <div class="grid grid-cols-2 gap-1">
          <UButton
            v-for="preset in presets"
            :key="preset.key"
            color="neutral"
            variant="ghost"
            size="sm"
            :label="$t(preset.key)"
            class="justify-start"
            @click="apply(preset)"
          />
        </div>
        <USeparator />
        <div class="grid grid-cols-2 gap-2">
          <UFormField :label="$t('from')" size="sm">
            <DateInput v-model="draft.from" size="sm" class="w-full" :max="draft.to || undefined" />
          </UFormField>
          <UFormField :label="$t('to3')" size="sm">
            <DateInput v-model="draft.to" size="sm" class="w-full" :min="draft.from || undefined" />
          </UFormField>
        </div>
        <div class="flex justify-between gap-2">
          <UButton color="neutral" variant="ghost" size="sm" :label="$t('anyDate')" :disabled="!active && !draft.from && !draft.to" @click="apply({ from: '', to: '' })" />
          <UButton size="sm" :label="$t('apply')" @click="apply(draft)" />
        </div>
      </div>
    </template>
  </UPopover>
</template>
