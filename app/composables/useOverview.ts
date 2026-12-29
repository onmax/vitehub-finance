import type { Overview } from "#shared/api"

/** The overview's data for the current scope. */
export function useOverview() {
  return useScopedFetch<Overview | null>("/api/overview", { key: "overview", keep: true, default: () => null })
}
