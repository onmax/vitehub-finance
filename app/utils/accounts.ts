// Account kinds as people read them, how /accounts groups them, and what each connection provider is called.
// Icons here must be in nuxt.config's `icon.clientBundle.icons`: the icon scanner reads .vue files, not .ts.
import { computed } from "vue"
import type { AccountKind, ConnectionStatus, ProviderId } from "#shared/api"
import type { ConnectPage } from "./connect-catalog"
import { CURRENCIES as SUPPORTED } from "#shared/money"

// All rows read the same reactive label for each kind, visibility and sync state.
function withLabel<const T extends object>(key: string, meta: T) {
  const label = computed(() => translate(key))
  return { ...meta, get label() { return label.value } }
}

export const ACCOUNT_VISIBILITY = {
  private: withLabel("private", { icon: "i-lucide-lock" }),
  household: withLabel("shared", { icon: "i-lucide-users" }),
}

export const ACCOUNT_KINDS: Record<AccountKind, { label: string; icon: string; group: AccountGroup }> = {
  checking: withLabel("checking", { icon: "i-lucide-landmark", group: "cash" }),
  savings: withLabel("savings", { icon: "i-lucide-piggy-bank", group: "cash" }),
  cash: withLabel("cash", { icon: "i-lucide-wallet", group: "cash" }),
  credit: withLabel("creditCard", { icon: "i-lucide-credit-card", group: "credit" }),
  loan: withLabel("loan", { icon: "i-lucide-hand-coins", group: "credit" }),
  investment: withLabel("investments", { icon: "i-lucide-trending-up", group: "investments" }),
  crypto: withLabel("crypto", { icon: "i-lucide-bitcoin", group: "crypto" }),
  other: withLabel("other", { icon: "i-lucide-box", group: "other" }),
}

export type AccountGroup = "cash" | "credit" | "investments" | "crypto" | "other"

export const ACCOUNT_GROUPS: Array<{ id: AccountGroup; label: string }> = [
  { id: "cash", get label() { return translate('cashGroup') } },
  { id: "credit", get label() { return translate('creditAndLoans') } },
  { id: "investments", get label() { return translate('investments') } },
  { id: "crypto", get label() { return translate('crypto') } },
  { id: "other", get label() { return translate('other') } },
]

export const ACCOUNT_KIND_ITEMS = (Object.keys(ACCOUNT_KINDS) as AccountKind[]).map((value) => ({
  value,
  get label() { return ACCOUNT_KINDS[value].label },
  icon: ACCOUNT_KINDS[value].icon,
}))

export const PROVIDERS: Record<ProviderId, { label: string; kind: "bank" | "exchange" | "wallet" | "broker" | "payment" | "manual" }> = {
  enable_banking: { get label() { return translate('bank') }, kind: "bank" },
  stripe: { label: "Stripe", kind: "payment" },
  kraken: { label: "Kraken", kind: "exchange" },
  binance: { label: "Binance", kind: "exchange" },
  coinbase: { label: "Coinbase", kind: "exchange" },
  bitcoin: { label: "Bitcoin", kind: "wallet" },
  ethereum: { label: "Ethereum", kind: "wallet" },
  polygon: { label: "Polygon", kind: "wallet" },
  solana: { label: "Solana", kind: "wallet" },
  xrpl: { label: "XRP Ledger", kind: "wallet" },
  nimiq: { label: "Nimiq", kind: "wallet" },
  ibkr: { label: "Interactive Brokers", kind: "broker" },
  myinvestor: { label: "MyInvestor", kind: "broker" },
  manual: { get label() { return translate('manual') }, kind: "manual" },
}

/** The connect page for a provider: banks and manual accounts, exchanges and wallets, or investment platforms. */
export function connectPageOf(provider: ProviderId): ConnectPage {
  const kind = PROVIDERS[provider].kind
  if (kind === "payment") return "/connect/payments"
  if (kind === "broker") return "/connect/investments"
  return kind === "exchange" || kind === "wallet" ? "/connect/crypto" : "/connect/banks"
}

/** A connection's state in words, and the semantic color its dot takes. */
export const MANUAL_STATUS = withLabel("manual", { color: "neutral" })
export const CONNECTION_STATUS: Record<ConnectionStatus, { label: string; color: "success" | "warning" | "error" | "neutral" }> = {
  active: withLabel("upToDate", { color: "success" }),
  pending: withLabel("waitingForTheBank", { color: "neutral" }),
  expired: withLabel("consentExpired", { color: "warning" }),
  error: withLabel("syncFailed", { color: "error" }),
  revoked: withLabel("disconnected", { color: "neutral" }),
}

/** For selects, which want a mutable list. */
export const CURRENCIES: string[] = [...SUPPORTED]
