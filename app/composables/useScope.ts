import { createGlobalState, useDocumentVisibility, useOnline, useStorage } from "@vueuse/core"
import { computed, shallowRef, watch } from "vue"
import type { Scope } from "#shared/api"

/**
 * Personal (`me`) or Household: which accounts every view counts, switched in the sidebar's header and remembered on
 * this device. Personal by default: your own money first, the household's when you ask for it. Every data request sends
 * it as `?scope=` and puts it in its key, so views refetch when it changes. A switch in another tab reaches this one
 * when it is on screen and online: a hidden tab waits until it shows again, so one switch doesn't reload every open tab,
 * and an offline one keeps the view it already loaded.
 */
export const useScope = createGlobalState(() => {
  const saved = useStorage<Scope>("finance:view", "me")
  const visibility = useDocumentVisibility()
  const online = useOnline()
  const shown = shallowRef(saved.value)
  // Sync, so the sidebar's own check on return already asks for the new view.
  watch([saved, visibility, online], () => {
    if (visibility.value === "visible" && online.value) shown.value = saved.value
  }, { flush: "sync" })
  return computed<Scope>({
    get: () => shown.value,
    set: (scope) => { shown.value = saved.value = scope },
  })
})
