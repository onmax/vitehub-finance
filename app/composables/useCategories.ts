import { computed, inject, provide, type InjectionKey } from "vue"
import type { Category } from "#shared/api"

const categoryList: InjectionKey<ReturnType<typeof fetchCategories>> = Symbol("categories")

/** The household's categories, fetched once, with lookups by id. */
export function useCategories() {
  // Editable rows can reuse their table's request, sorted choices and index until the table unmounts.
  const inherited = inject(categoryList, null)
  if (inherited) return inherited
  const list = fetchCategories()
  provide(categoryList, list)
  return list
}

function fetchCategories() {
  const request = useFetch<Category[]>("/api/categories", {
    key: "categories",
    default: () => [],
    getCachedData: cachedUnlessRefreshed,
    lazy: true,
    transform: expectJson,
    dedupe: "defer",
  })
  const byId = computed(() => new Map(request.data.value.map((category) => [category.id, category])))
  const find = (id: string | null | undefined) => (id ? byId.value.get(id) : undefined)
  /** Items for a USelectMenu: expense, income, and transfer categories, with Uncategorized first. */
  const items = computed(() => [
    { id: null as string | null, get name() { return translate('uncategorized') }, icon: "i-lucide-circle-help", color: "neutral", kind: "expense" as const },
    ...[...request.data.value].sort((a, b) => kindOrder(a.kind) - kindOrder(b.kind) || a.name.localeCompare(b.name)),
  ])
  return { ...request, refresh: refreshAfterChange(request.refresh), categories: request.data, byId, find, items }
}

const kindOrder = (kind: Category["kind"]) => ({ expense: 0, income: 1, transfer: 2 })[kind]
