import { computed, type ComputedRef } from "vue"
import { i18n } from "../lib/i18n"

// Rows share a label until the composer changes language or replaces its messages.
const labels = new Map<string, ComputedRef<string>>()

/** Also usable from utility functions and asynchronous event handlers outside Vue setup. */
export function translate(key: string, values?: Record<string, unknown>, count?: number) {
  if (count !== undefined) return i18n.global.t(key, values ?? {}, count)
  if (values !== undefined) return i18n.global.t(key, values)

  let label = labels.get(key)
  if (!label) {
    if (!i18n.global.te(key)) return i18n.global.t(key)
    label = computed(() => i18n.global.t(key))
    labels.set(key, label)
  }
  return label.value
}
