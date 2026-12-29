import { computed, inject, provide, type ComputedRef, type InjectionKey, type Ref } from "vue"
import type { AccountSummary } from "#shared/api"

/** The accounts the caller sees in the current scope (archived ones only when asked). */
export function useAccounts(options: { archived?: MaybeRefOrGetter<boolean> } = {}) {
  return useScopedFetch<AccountSummary[]>("/api/accounts", {
    key: "accounts",
    query: () => ({ archived: toValue(options.archived) ? 1 : undefined }),
    default: () => [],
    keep: true,
  })
}

// Virtual rows mount throughout a scroll. Read the layout's scoped list without fetching it again for each icon.
const accountMarks: InjectionKey<ComputedRef<Map<string, AccountSummary> | undefined>> = Symbol("account-marks")

export function provideAccountMarks(accounts: Ref<AccountSummary[]>, status: Ref<string>) {
  // Nuxt can carry the previous scope’s data while it loads the new key.
  provide(accountMarks, computed(() => status.value === "success" ? new Map(accounts.value.map((account) => [account.id, account])) : undefined))
}

export function useAccountMark(id: () => string | null) {
  const marks = inject(accountMarks)
  return computed(() => {
    const accountId = id()
    return accountId ? marks?.value?.get(accountId) : undefined
  })
}
