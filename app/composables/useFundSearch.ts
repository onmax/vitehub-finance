import type { Ref } from "vue"
import type { FundMatch } from "#shared/api"

// Picking a fund clears the input. Keep recent matches for the next pick in this dialog only.
export function useFundSearch(query: Ref<string>) {
  const recent = new Map<string, FundMatch[]>()
  const matches = shallowRef<FundMatch[]>([])
  const searching = ref(false)
  const failed = ref(false)

  watch(query, (q, _, onCleanup) => {
    const cached = recent.get(q)
    matches.value = cached ?? []
    failed.value = false
    searching.value = !cached && q.length >= 3
    if (!searching.value) return

    const controller = new AbortController()
    const timer = setTimeout(async () => {
      try {
        const found = await $fetch<FundMatch[]>("/api/connect/funds", { query: { q }, signal: controller.signal })
        if (controller.signal.aborted) return
        matches.value = found
        if (found.length) {
          if (recent.size === 20) recent.delete(recent.keys().next().value!)
          recent.set(q, found)
        }
      } catch {
        if (!controller.signal.aborted) failed.value = true
      } finally {
        if (!controller.signal.aborted) searching.value = false
      }
    }, 350)
    onCleanup(() => {
      clearTimeout(timer)
      controller.abort()
    })
  })

  return { matches, searching, failed }
}
