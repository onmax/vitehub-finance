import { loadRouteLocation } from "vue-router"

// Nuxt reloads the whole tab on a failed route import. Offline, keep the current page if the next one isn't cached.
export default defineNuxtRouteMiddleware(async (to, from) => {
  if (navigator.onLine || !from.matched.length) return
  const toast = useToast()
  try {
    await loadRouteLocation(to)
  } catch {
    toast.add({ id: "offline", title: translate("offlinePage"), icon: "i-lucide-wifi-off", color: "neutral" })
    return abortNavigation()
  }
})
