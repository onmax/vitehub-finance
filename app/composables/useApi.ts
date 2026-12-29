type Query = Record<string, string | number | boolean | null | undefined>

export interface ScopedFetchOptions<T> {
  /** The cache key's stem; the scope and query complete it. */
  key: string
  query?: MaybeRefOrGetter<Query>
  default?: () => T
  /** Leave out `?scope=` (routes that don't take it). */
  unscoped?: boolean
  immediate?: boolean
  lazy?: boolean
  /**
   * Show the last answer at once when someone comes back to it, while a fresh one loads. Only for views that just read:
   * a list people edit or page through would lose that work when the fresh answer replaces the first.
   */
  keep?: boolean
}

/** Answers `keep` views show again, newest last: a few minutes old at most, and only for the person who got them. */
interface Recent {
  person: string | undefined
  answers: Map<string, { data: unknown; at: number }>
}
const RECENT = "recent-answers"
const RECENT_LIMIT = 24
const RECENT_AGE = 5 * 60_000

/** Lives in Nuxt's data, so `clearNuxtData()` (signing out, changing households) drops it with everything else. */
function recentAnswers(nuxtApp: { payload: { data: Record<string, unknown> } }) {
  const person = useAuthSession().user.value?.id
  let recent = nuxtApp.payload.data[RECENT] as Recent | undefined
  if (!recent || recent.person !== person) nuxtApp.payload.data[RECENT] = recent = { person, answers: new Map() }
  return recent.answers
}

/**
 * `useFetch` for a view's data: adds `?scope=`, drops empty query values, and keys the cache by both, so a scope or
 * filter change refetches (and `keep` makes switching back instant). Lazy by default: pages render their skeletons at once.
 */
export function useScopedFetch<T>(url: MaybeRefOrGetter<string>, options: ScopedFetchOptions<T>) {
  const scope = useScope()
  const query = computed(() => {
    const entries = Object.entries(toValue(options.query) ?? {}).filter(([, value]) => value !== undefined && value !== null && value !== "")
    if (!options.unscoped) entries.unshift(["scope", scope.value])
    return Object.fromEntries(entries) as Record<string, string | number | boolean>
  })
  const key = computed(() => `${options.key}:${toValue(url)}:${new URLSearchParams(query.value as Record<string, string>).toString()}`)
  const nuxtApp = useNuxtApp()
  async function load(signal: AbortSignal): Promise<T> {
    if (!options.keep) return expectJson(await request<T>(toValue(url), { query: query.value, signal }))
    const [asked, answers] = [key.value, recentAnswers(nuxtApp)]
    try {
      let data = expectJson(await request<T>(toValue(url), { query: query.value, signal }))
      // Something changed while this was on its way, so it may hold the old data.
      if (answers !== recentAnswers(nuxtApp) && asked === key.value && !signal.aborted) return load(signal)
      // The same object when nothing changed, so the view already showing it doesn't draw again.
      const last = answers.get(asked)?.data as typeof data
      if (JSON.stringify(last) === JSON.stringify(data)) data = last
      answers.delete(asked)
      answers.set(asked, { data, at: Date.now() })
      if (answers.size > RECENT_LIMIT) answers.delete(answers.keys().next().value!)
      return data
    } catch (error) {
      // The server refused it (an account made private or deleted). A dropped connection says nothing about it.
      if (errorStatus(error)) answers.delete(asked)
      throw error
    }
  }
  // A reactive key: Nuxt fetches again whenever the scope or a filter changes it.
  const view = useAsyncData(
    key,
    (_nuxtApp, { signal }) => load(signal),
    {
      default: options.default ?? ((): T => undefined as T),
      lazy: options.lazy ?? true,
      immediate: options.immediate,
      // The sidebar and a page can ask for the same key at once (the account list): share one request.
      dedupe: "defer",
    },
  )
  // After useAsyncData's own watcher, which moves `view` to the new key and starts its request.
  if (options.keep)
    watch(key, (next) => {
      const recent = recentAnswers(nuxtApp).get(next)
      if (recent && Date.now() - recent.at < RECENT_AGE) view.data.value = recent.data as T
    }, { immediate: true, flush: "sync" })
  return view
}

/** Forgets what `keep` views would show again: call it once something changed. `refreshStems` does. */
export function forgetRecent() {
  clearNuxtData(RECENT)
}

/** $fetch without Nitro's route typing, which can't resolve a URL that's only known at runtime. */
const request = $fetch as unknown as <R>(url: string, options?: { query?: Record<string, unknown>; signal?: AbortSignal }) => Promise<R>

/**
 * Fails a request that answered with the app's HTML instead of JSON: an /api route that doesn't exist (yet) falls
 * through to the SPA. Without this the page would treat a string as its data.
 */
export function expectJson<T>(value: T): T {
  if (typeof value === "string") throw new Error(translate('thisServerDoesnTHaveThisFeatureYetReloadThe'))
  return value
}

/** Refreshes every cached request whose key starts with one of `stems` ("accounts", "overview"…). */
export function refreshStems(...stems: string[]) {
  const nuxtApp = useNuxtApp()
  forgetRecent()
  const keys = Object.keys(nuxtApp.payload.data).filter((key) => stems.some((stem) => key === stem || key.startsWith(`${stem}:`)))
  return refreshNuxtData(keys)
}

/** How long a toast stays: long enough to read it (about 15 characters a second on top of 4 s), 6 to 15 s. */
const readingTime = (...texts: Array<string | undefined>) => Math.min(15_000, Math.max(6_000, 4_000 + texts.join(" ").length * 65))

/** Toasts an action's failure, worded by the server when it can, and reports it to the server's logs. */
export function useNotify() {
  const toast = useToast()
  return {
    error: (error: unknown, title = translate('thatDidnTWork')) => {
      // The read-only demo refusing an edit isn't a failure: say why, calmly, and leave the logs alone.
      if (isDemoLocked(error)) {
        const [lockedTitle, description] = [translate('notAvailableInTheDemo'), translate('demoLockedHint')]
        return toast.add({ id: "demo-locked", title: lockedTitle, description, color: "neutral", icon: "i-lucide-lock", duration: readingTime(lockedTitle, description) })
      }
      reportClientError("toast", error, { title })
      const description = errorText(error)
      return toast.add({ title, description, color: "error", icon: "i-lucide-circle-alert", duration: readingTime(title, description) })
    },
    success: (title: string, description?: string) =>
      toast.add({ title, description, icon: "i-lucide-circle-check", duration: readingTime(title, description) }),
  }
}
