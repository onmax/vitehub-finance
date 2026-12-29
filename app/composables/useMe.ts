import type { MeResponse } from "#shared/api"

/**
 * The signed-in person, their household, its members, and whether email works. Fetched once and shared; call
 * `refresh()` after changing the household or profile.
 */
export function useMe() {
  const request = useFetch<MeResponse>("/api/me", {
    key: "me",
    default: () => undefined,
    getCachedData: cachedUnlessRefreshed,
    transform: expectJson,
    dedupe: "defer",
  })
  return { ...request, refresh: refreshAfterChange(request.refresh) }
}

/**
 * Components that mount while the first request is in flight share it (`dedupe: "defer"`). A refresh must not: a
 * request that started before the change would answer with the old data, so it starts a new one.
 */
export const refreshAfterChange = (refresh: (options: { dedupe: "cancel" }) => Promise<void>) => () => refresh({ dedupe: "cancel" })

/** Keeps a fetched value for the whole visit unless something calls `refresh()` or `refreshNuxtData(key)`. */
export function cachedUnlessRefreshed(key: string, nuxtApp: ReturnType<typeof useNuxtApp>, context: { cause: string }) {
  if (context.cause === "refresh:manual" || context.cause === "refresh:hook") return undefined
  return nuxtApp.payload.data[key] ?? nuxtApp.static.data[key]
}

/**
 * The signed-in person as the sidebar already loaded them, for what's repeated on every row of a list: `useMe` sets up
 * a request each time it's called, which adds up to seconds over hundreds of rows.
 */
export const useLoadedMe = () => useNuxtData<MeResponse>("me")

/** Whether the household has more than one person: owner labels and shared-account details only matter then. */
export function useShared() {
  const { data: me } = useLoadedMe()
  return computed(() => (me.value?.members.length ?? 1) > 1)
}
