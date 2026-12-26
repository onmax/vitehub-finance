import type { ComputedRef } from "vue"
import type { FxRates } from "#shared/api"
import { type Currency, isCurrency } from "#shared/money"

const storageKey = "finance.currency"
const stored = () => {
  try {
    const value = localStorage.getItem(storageKey)
    return isCurrency(value) ? value : null
  } catch { return null }
}

/**
 * The currency this person sees amounts in. Saved on their profile (the demo's people keep it in this browser); unset,
 * it follows the household's. Totals are computed in the household's currency and every amount is converted for display
 * at today's ECB rate.
 */
export function useDisplayCurrency() {
  const { $auth } = useNuxtApp()
  const session = useAuthSession()
  const demo = useDemoPerson()
  const notify = useNotify()
  const { data: me, error: profileError } = useMe()
  const local = useState<Currency | null>("display-currency", stored)
  const pending = useState("display-currency-pending", () => false)
  const household = computed(() => me.value?.household.currency ?? "EUR")
  const saved = computed(() => (demo.value || !session.user.value ? local.value : session.user.value.displayCurrency ?? null))
  /** What the person picked, or null to follow the household. */
  const chosen = computed<Currency | null>(() => (isCurrency(saved.value) ? saved.value : null))
  const currency = computed<string>(() => chosen.value ?? household.value)

  async function select(next: Currency | null) {
    // Picking the household's own currency means following it, so a later household change carries over.
    const value = next === household.value ? null : next
    pending.value = true
    try {
      if (!demo.value && session.user.value) {
        const result = await $auth.updateUser({ displayCurrency: value })
        if (result.error) throw result.error
        await session.refresh()
      }
      local.value = value
      try {
        if (value) localStorage.setItem(storageKey, value)
        else localStorage.removeItem(storageKey)
      } catch { /* This visit still uses it. */ }
    } catch (error) { notify.error(error) }
    finally { pending.value = false }
  }

  return { currency, chosen, household, select, pending, profileError }
}

/** Today's rates into the display currency, fetched once per currency and shared. */
export function useFxRates(currency: ComputedRef<string>) {
  return useFetch<FxRates | null>("/api/fx", {
    key: computed(() => `fx:${currency.value}`),
    query: computed(() => ({ to: currency.value })),
    default: () => null,
    getCachedData: cachedUnlessRefreshed,
    dedupe: "defer",
  })
}
