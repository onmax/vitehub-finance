import type { LocationQuery, RouteLocationNormalizedLoaded, Router } from "vue-router"

/**
 * Sets or removes (empty value) keys of the URL's query, keeping the rest. Updates made while one is still
 * navigating build on it, so clearing several filters at once doesn't leave the last update's view of the URL.
 */
export function queryPatcher(route: RouteLocationNormalizedLoaded, router: Router) {
  let pending: LocationQuery | undefined
  return (patch: Record<string, string>) => {
    const query = { ...(pending ?? route.query) }
    for (const [key, value] of Object.entries(patch)) {
      if (value) query[key] = value
      else delete query[key]
    }
    pending = query
    void router.replace({ query }).finally(() => {
      if (pending === query) pending = undefined
    })
  }
}
