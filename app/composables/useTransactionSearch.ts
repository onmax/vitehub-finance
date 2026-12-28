import { useDebounceFn } from "@vueuse/core"
import { computed, onScopeDispose, ref, watch } from "vue"

export function useTransactionSearch(read: (key: string) => string, setQuery: (patch: Record<string, string>) => void) {
  const text = ref(read("q"))
  const apply = useDebounceFn((q: string) => setQuery({ q }), 300)
  onScopeDispose(apply.cancel)
  const search = computed({
    get: () => text.value,
    set(value: string) {
      text.value = value
      void apply(value.trim())
    },
  })
  watch(() => read("q"), (q) => {
    if (q !== text.value.trim()) {
      apply.cancel()
      text.value = q
    }
  })

  // Clearing everything is one navigation. Otherwise the old text runs against all accounts first.
  function clearFilters() {
    apply.cancel()
    text.value = ""
    setQuery({ view: "", q: "", account: "", category: "", from: "", to: "" })
  }
  return { search, clearFilters }
}
