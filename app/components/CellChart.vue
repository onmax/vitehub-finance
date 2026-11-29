<script setup lang="ts">
import type { CellChartOptions, CellItem } from "~/utils/cell-chart"

// A cell chart (app/utils/cell-chart.ts) sized to its box. `morph` tells the next change of `items` which cell splits
// into which, or which cells fold back into one.
const props = defineProps<{
  items: CellItem[]
  width: number
  height: number
  highlight?: string | string[] | null
  morph?: { split?: { from: string; into: string[] }; merge?: { from: string[]; into: string } }
  options?: Partial<CellChartOptions>
  label: string
}>()
const emit = defineEmits<{ select: [item: CellItem]; hover: [item: CellItem | null] }>()
const svg = useTemplateRef<SVGSVGElement>("svg")
const id = useId()
let chart: ReturnType<typeof createCellChart> | null = null

onMounted(() => {
  chart = createCellChart(svg.value!, {
    id: `cc${id.replace(/[^a-zA-Z0-9]/g, "")}`,
    width: props.width,
    height: props.height,
    ...props.options,
    onSelect: (item) => emit("select", item),
    onHover: (item) => emit("hover", item),
  })
  chart.set(props.items)
})
onBeforeUnmount(() => chart?.destroy())
watch(() => props.items, (items) => chart?.set(items, props.morph ?? {}))
watch(() => props.highlight, (ids) => chart?.highlight(ids ?? null))
</script>

<template>
  <svg ref="svg" class="cell-chart" role="group" :aria-label="label" />
</template>

<style scoped>
.cell-chart { display: block; width: 100%; height: auto; overflow: visible; touch-action: manipulation; user-select: none; }
.cell-chart :deep(.cc-rim circle) { fill: var(--ui-border-accented); }
.cell-chart :deep(.cc-mem circle) { fill: var(--ui-bg-elevated); }
.cell-chart :deep(.cc-cell) { cursor: pointer; outline: none; }
.cell-chart :deep(.cc-leaving) { pointer-events: none; }
.cell-chart :deep(.cc-shape) { stroke: transparent; stroke-width: 1.5; transition: fill 0.4s ease, stroke 0.15s ease, opacity 0.3s ease; }
.cell-chart :deep(.cc-lit .cc-shape) { stroke: var(--ui-text-highlighted); stroke-opacity: 0.35; }
.cell-chart :deep(.cc-cell:focus-visible .cc-shape) { stroke: var(--ui-primary); stroke-opacity: 1; stroke-width: 2.5; }
.cell-chart :deep(.cc-level) { pointer-events: none; }
.cell-chart :deep(.cc-label) { pointer-events: none; font-weight: 500; transition: opacity 0.25s ease; }
.cell-chart :deep(.cc-sub) { font-weight: 400; opacity: 0.7; font-variant-numeric: tabular-nums; }
.cell-chart :deep(.cc-dim .cc-shape) { opacity: 0.35; }
.cell-chart :deep(.cc-dim .cc-label) { fill-opacity: 0.45; }
.cell-chart :deep(.cc-warn .cc-shape) { stroke: var(--ui-error); stroke-opacity: 0.8; stroke-width: 2; }
.cell-chart :deep(.cc-warn .cc-sub) { fill: var(--ui-error); opacity: 1; font-weight: 500; }
</style>
