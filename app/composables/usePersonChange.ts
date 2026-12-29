import { useDocumentVisibility, useEventListener, useOnline, useStorage } from "@vueuse/core"
import { computed, shallowRef, watch } from "vue"
import { loadAuthClient } from "vite-hub/auth/vue"

/**
 * Takes the page away when the person it was loaded for is no longer the one signed in: they signed out in another tab,
 * their session ended, or someone else signed in. `gone` is true until the page can show again, as /login or with the
 * new person's data. A tab in the background waits until it shows, so a switch doesn't load every open tab at once.
 * A read that failed says nothing about who is signed in, so a dropped connection changes nothing.
 */
export function usePersonChange() {
  const { $auth } = useNuxtApp()
  const { ready, error, user, refresh } = useAuthSession()
  const { currentRoute } = useRouter()
  const toast = useToast()
  const visibility = useDocumentVisibility()
  const online = useOnline()
  const gone = shallowRef(false)
  const person = computed(() => (ready.value && !error.value ? (user.value?.id ?? null) : undefined))
  // Who the last tab to read the session found. Better Auth doesn't tell the other tabs about a sign-in.
  const signedIn = useStorage("finance:person", "")
  let loadedFor = person.value
  let reading: Promise<void> | undefined
  if (loadedFor) signedIn.value = loadedFor

  async function forgetSession() {
    const { session } = (await loadAuthClient($auth)).$store.atoms
    session!.set({ ...session!.get(), data: null, error: null, isPending: false })
    return session!.get()
  }

  // Better Auth tells the other tabs once the server ended the session, and they read it again. That read can fail or
  // wait for the connection, so forget the session first.
  useEventListener("storage", (event) => {
    if (event.key === "better-auth.message" && event.newValue?.includes('"signout"')) void forgetSession()
  })

  // Someone else signed in over this person. Reading again also drops an answer still on its way for the old session.
  watch(signedIn, (id) => {
    if (!loadedFor || id === loadedFor || useDemoBuild()) return
    reading = forgetSession().then((session) => session.refetch()).finally(() => (reading = undefined))
  }, { flush: "sync" })

  // Sync, so nothing renders the old data under the new session. The demo's people are made up, and share one browser.
  watch(person, (id) => {
    if (id === undefined) return
    const before = loadedFor
    loadedFor = id
    if (id) signedIn.value = id
    if (!before || before === id || useDemoBuild()) return
    // Open pages stay, but the shell's data outlives the page that asked for it.
    if (needsSession(currentRoute.value.path)) gone.value = true
    else clearNuxtData(["me", "categories"])
  }, { flush: "sync" })

  // After the page is gone, so clearing its data doesn't load it again. Runs again when the connection returns: offline,
  // /login may not be in the browser's cache.
  watch([gone, person, visibility, online, () => currentRoute.value.path], async (_now, [, , before]) => {
    if (gone.value) {
      clearNuxtData()
      toast.clear()
    }
    if (visibility.value !== "visible") return
    // Someone may have signed in while this tab was in the background.
    if (gone.value && !loadedFor) await (reading ?? (before === "visible" ? undefined : refresh()))
    const { path, fullPath, query } = currentRoute.value
    if (gone.value && (loadedFor || !needsSession(path))) gone.value = false
    else if (gone.value) await navigateTo({ path: "/login", query: fullPath === "/" ? {} : { redirect: fullPath } }, { replace: true })
    // Signed in again in another tab.
    else if (person.value && path === "/login" && query.step !== "2fa") await navigateTo(safeRedirect(query.redirect))
  }, { flush: "post" })

  return gone
}
