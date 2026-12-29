// The REST API's response shapes, shared by server/api and the app. Money is integer minor units plus a currency.
// Lists the server builds for a `scope` (`me` | `household`) only ever contain accounts the caller may see.
import type { Scope } from "./access"
import type { TransactionReviewState } from "./review"

export type { Scope }

export type AccountKind = "checking" | "savings" | "credit" | "investment" | "crypto" | "cash" | "loan" | "other"
export type ProviderId =
  | "enable_banking"
  | "kraken"
  | "binance"
  | "coinbase"
  | "bitcoin"
  | "ethereum"
  | "polygon"
  | "solana"
  | "xrpl"
  | "nimiq"
  | "ibkr"
  | "myinvestor"
  | "stripe"
  | "manual"
export type ConnectionStatus = "pending" | "active" | "expired" | "error" | "revoked"
export type Cadence = "weekly" | "monthly" | "quarterly" | "yearly"

export interface Person {
  userId: string
  name: string
  email: string
  image: string | null
  role: "owner" | "member"
}

/** Units of each currency per one `currency`, from the ECB; `updatedAt` is null until the first fetch worked. */
export interface FxRates {
  currency: string
  rates: Record<string, number>
  updatedAt: string | null
}

export interface MeResponse {
  user: { id: string; name: string; email: string; image: string | null }
  household: {
    id: string
    name: string
    currency: string
    shareNewAccounts: boolean
    /** AI categories for what the rules miss, when the household or the server has a key (`ai`). */
    aiCategorize: boolean
    /** How this household reaches Jev: its own key's route, else the server's, else null (AI categories are off). */
    aiRoute: AiRoute | null
  }
  role: "owner" | "member"
  members: Person[]
  /** True when the build can send email (magic links, invitations, reminders). */
  email: boolean
  /** True when the household or the server has a key for AI categories (never in the demo). */
  ai: boolean
}

/** Where AI category requests go: TypeSafe's API, or TypeSafe through Vercel AI Gateway or Cloudflare AI Gateway. */
export type AiRoute = "typesafe" | "vercel" | "cloudflare"

/** A stored secret, as the browser sees it: set, and its last four characters. */
export interface SecretHint {
  last4: string
}

/** `GET /api/household/ai` (owner): the household's route for AI categories, without its secrets. */
export interface AiGatewaySettings {
  /** `server`: the server's key, if it has one (`server`). */
  gateway: "server" | AiRoute
  /** The server's own route, or null when the server has no key. */
  server: AiRoute | null
  /** The household's key: a TypeSafe key (TypeSafe, Cloudflare) or an AI Gateway key (Vercel). */
  apiKey: (SecretHint & { kind: "typesafe" | "vercel" }) | null
  cloudflare: { accountId: string; gatewayId: string; slug: string; token: SecretHint | null } | null
}

/**
 * `PUT /api/household/ai` and `POST /api/household/ai/test`. An empty `apiKey` or `token` keeps the stored one;
 * `token: null` removes it.
 */
export type AiGatewayInput =
  | { gateway: "server" }
  | { gateway: "typesafe" | "vercel"; apiKey?: string }
  | { gateway: "cloudflare"; apiKey?: string; accountId: string; gatewayId: string; token?: string | null; slug?: string }

/** `POST /api/household/ai/test`: one tiny Jev question through the route. */
export type AiTestResult = { ok: true; model: string | null; ms: number } | { ok: false; message: string }

/** `POST /api/transactions/categorize`: one round of AI categories over the caller's uncategorized transactions. */
export interface AiCategorizeResult {
  asked: number
  categorized: number
  /** Uncategorized transactions AI hasn't looked at yet. */
  remaining: number
}

export interface PaymentBalance {
  availableMinor: number
  pendingMinor: number
}

export interface PaymentLedger {
  grossMinor: number
  feeMinor: number
  netMinor: number
  status: "pending" | "available"
  availableOn: string
  type: string
  reportingCategory: string
  sourceId: string | null
}

export interface AccountSummary {
  /** Payment processor funds in this account's currency; their sum is balanceMinor. */
  paymentBalance?: PaymentBalance
  id: string
  name: string
  institution: string | null
  /** The bank's logo from Enable Banking, for accounts of a bank connection; shared/banks.ts covers the rest. */
  logo: string | null
  kind: AccountKind
  currency: string
  balanceMinor: number
  /** The balance in the household's currency. */
  balanceBaseMinor: number
  iban: string | null
  ownerId: string
  ownerName: string
  visibility: "private" | "household"
  householdPermission: "view" | "edit"
  includeInNetWorth: boolean
  archived: boolean
  connectionId: string | null
  provider: ProviderId | null
  connectionStatus: ConnectionStatus | null
  balanceUpdatedAt: string | null
  /** What the caller may do with it (shared/access.ts). */
  canEdit: boolean
  canManage: boolean
}

export interface Holding {
  symbol: string
  name: string | null
  quantity: number
  priceMinor: number | null
  valueMinor: number
}

export interface AccountDetail extends AccountSummary {
  holdings: Holding[]
  /** Daily balances, oldest first, in the account's currency. */
  history: Array<{ date: string; balanceMinor: number }>
  /**
   * Only while `history` is too short to draw: what the latest transactions the caller sees add up to per day, newest
   * first, to estimate past balances from. Empty with fewer than two of them.
   */
  dailyChanges?: Array<{ date: string; amountMinor: number }>
  /** A wallet's staking (Nimiq), when its provider reads it. */
  staking: StakingView | null
}

export type StakingEventKind = "reward_paid" | "reward_restaked" | "deposit" | "withdrawal" | "fee" | "unclassified"

/** Every staking total, in coins. `holdings` is liquid plus staked; rewards, deposits, and withdrawals are history inside it. */
export type StakingAmount =
  | "liquid"
  | "active"
  | "inactive"
  | "retired"
  | "staked"
  | "holdings"
  | "rewardsPaid"
  | "rewardsRestaked"
  | "rewards"
  | "fees"
  | "rewardsLessFees"
  | "deposits"
  | "withdrawals"
  | "netStakingTransfers"
  | "unclassified"

/**
 * A wallet's staking from public data. Amounts are exact decimal strings of coins; `values` are the same at today's
 * price in the account's currency (minor units), not what the coins were worth when they moved. Identified rewards are
 * a documented subset, not lifetime earnings; deposits and withdrawals are gross principal moves, never earnings.
 */
export interface StakingView {
  chain: string
  symbol: string
  validator: string | null
  /** Whether the validator is in the chain's public directory; null when unknown or not staking. */
  validatorListed: boolean | null
  /** When the balances were read, ISO. */
  observedAt: string
  /** The half-open interval the events cover, ISO. */
  coverage: { from: string; to: string }
  amounts: Record<StakingAmount, string>
  values: Record<StakingAmount, number | null> | null
  /** Today's price per coin, major units. */
  price: { perUnit: number; currency: string } | null
  /** Identified rewards per month (UTC), oldest first. */
  monthly: Array<{ month: string; paid: string; restaked: string; total: string; valueMinor: number | null }>
  senders: Array<{ address: string; amount: string }>
  /** Newest first, at most 200; `eventCount` counts them all. */
  events: Array<{ id: string; at: string; kind: StakingEventKind; amount: string; counterparty: string | null; evidence: string }>
  eventCount: number
  /** Never estimated. */
  unknown: { unpaidRewards: null; profit: null; apy: null }
  /** What the sources can't tell, in English. */
  notes: string[]
}

export interface Category {
  id: string
  name: string
  kind: "expense" | "income" | "transfer"
  icon: string
  color: string
}

export interface Transaction {
  /** A processor ledger movement. amountMinor equals netMinor; fees are already deducted. */
  payment?: PaymentLedger
  review?: TransactionReviewState
  id: string
  accountId: string
  accountName: string
  ownerId: string
  ownerName: string
  date: string
  amountMinor: number
  currency: string
  description: string
  counterparty: string | null
  categoryId: string | null
  /** `ai`: suggested by AI, not yet confirmed by anyone; the UI marks it. */
  categorySource: "rule" | "ai" | "manual" | null
  /** AI's guess for an uncategorized row it wasn't sure about, for people who can edit it; offered in its details only. */
  aiGuessId: string | null
  note: string | null
  status: "booked" | "pending"
  excluded: boolean
  /** Only the account's owner sees it. Others get it in no list, total, or chart; only the owner gets `hidden: true`. */
  hidden: boolean
  /** The other account of a detected move between the household's accounts, when the caller can see it. */
  transferWith: string | null
  canEdit: boolean
  /** The caller owns the account, so they may hide it from the household or show it again. */
  canHide: boolean
}

export interface TransactionPage {
  items: Transaction[]
  /** Pass back as `cursor` for the next page; null at the end. */
  nextCursor: string | null
  /**
   * Sums over every match of the filters, not just this page, in the household's currency. `excluded` counts the
   * excluded matches left out of the page (`hideExcluded`); 0 when they're shown. All zeros when the request said
   * `totals=0`.
   */
  totals: { inMinor: number; outMinor: number; count: number; excluded: number }
}

/** A household rule: when a description or counterparty has `match`, file it under `categoryId` and/or exclude it. */
export interface Rule {
  id: string
  match: string
  categoryId: string | null
  exclude: boolean
  /** Transactions the caller sees that it matches. */
  matches: number
}

/** A rule the household's transactions call for (server/utils/rule-suggestions-core.ts). */
export interface RuleSuggestion {
  /** Stable, for dismissing it: `<kind>:<match>`. */
  key: string
  /** File matches under a category, or exclude them (moves banks make on their own). */
  kind: "file" | "exclude"
  match: string
  /** The category to suggest; null when people should pick one. */
  categoryId: string | null
  /** Why: people filed these by hand, AI did, they're the bank's own moves, or the payee just keeps coming back. */
  because: "manual" | "ai" | "automatic" | "repeats"
  /** Transactions it would act on. */
  count: number
  /** One of their descriptions. */
  example: string
}

export interface Overview {
  currency: string
  netWorthMinor: number
  /** Daily net worth within the last 90 days, starting at the first recorded balance, including zero. */
  netWorthSeries: Array<{ date: string; valueMinor: number }>
  month: {
    month: string
    label: string
    /** Cumulative money in and out from the first of the month through today, oldest first. */
    series: Array<{ date: string; inMinor: number; outMinor: number }>
    inMinor: number
    outMinor: number
    previousInMinor: number
    previousOutMinor: number
  }
  /** This month's spending by category, largest first. */
  spending: Array<{ categoryId: string | null; name: string; icon: string; color: string; amountMinor: number }>
  upcoming: Recurring[]
  /** Connections whose consent expires within 14 days, or that failed or expired. */
  attention: ConnectionSummary[]
  recent: Transaction[]
  /** Accounts in view that stake: staked coins and identified rewards, in coins; the value at today's price. */
  staking: Array<{ accountId: string; accountName: string; symbol: string; staked: string; stakedValueMinor: number | null; rewards: string; validatorListed: boolean | null }>
  accountCount: number
}

export interface Recurring {
  id: string
  accountId: string
  accountName: string
  ownerName: string
  name: string
  amountMinor: number
  previousAmountMinor: number | null
  currency: string
  cadence: Cadence
  lastDate: string
  nextDate: string
  occurrences: number
  categoryId: string | null
  status: "detected" | "confirmed" | "dismissed"
  /** The cost per month in the household's currency (negative for charges). */
  monthlyMinor: number
}

export interface RecurringResponse {
  currency: string
  items: Recurring[]
  /** Subscriptions and bills, per month and per year, in the household's currency (positive numbers). */
  totals: { monthlyOutMinor: number; yearlyOutMinor: number; monthlyInMinor: number }
  /** Ways to save, found in the recurring payments. */
  insights: Insight[]
}

export type InsightTranslation =
  | { kind: "price_increase"; name: string; percent: number; latest: number; previous: number; currency: string; base: string; cadence: Cadence; account: string }
  | { kind: "duplicate"; name: string; owners: string[]; monthly: number[]; currency: string; count: number }
  | { kind: "large_subscription"; name: string; monthly: number; yearly: number; currency: string; account: string }

export interface Insight {
  translation?: InsightTranslation
  kind: "price_increase" | "duplicate" | "unused" | "large_subscription"
  title: string
  detail: string
  /** What acting on it saves per year, in the household's currency. */
  savingsMinor: number
  recurringIds: string[]
}

/** What a recurring series is to the forecast: money in, a bill, or a move between accounts. */
export type ForecastKind = "income" | "bill" | "transfer"

/**
 * How sure the forecast is that a payment lands when and as much as expected. `high`: the same amount within 3 days of
 * its date, 4 times or more (twice for yearly ones) or confirmed. `medium`: within a week and 25% of the amount.
 * `low`: anything less regular.
 */
export type ForecastConfidence = "high" | "medium" | "low"

/** A recurring series the forecast counts (not dismissed, on an account it projects). */
export interface ForecastSeries {
  /** The recurring row's id. */
  id: string
  name: string
  kind: ForecastKind
  /** What one payment is expected to be, in the household's currency: negative for charges. */
  amountMinor: number
  cadence: Cadence
  accountId: string
  accountName: string
  ownerName: string
  categoryId: string | null
  status: "detected" | "confirmed"
  confidence: ForecastConfidence
  /** Payments seen in the last 400 days. */
  occurrences: number
  /** How many days a payment has landed away from its usual date, at most (recent payments). */
  dayRange: number
  /** How much the amount moves around its usual value, as a share of it: 0.18 is ±18%. */
  amountRange: number
}

/** One expected payment of a series. */
export interface ForecastPayment {
  seriesId: string
  date: string
  /** Household currency, negative for charges. */
  amountMinor: number
}

/** The expected end-of-day balance and a range based on observed variation, not calibrated odds. */
export interface ForecastDay {
  date: string
  balanceMinor: number
  lowMinor: number
  highMinor: number
}

export interface ForecastMonth {
  month: string
  label: string
  /** The balance the month starts with (today's, for the current month). */
  startMinor: number
  /** Recurring income (positive). */
  incomeMinor: number
  /** Recurring bills and subscriptions (positive). */
  billsMinor: number
  /** Usual spending outside recurring payments (positive). */
  variableOutMinor: number
  /**
   * Moved to accounts the forecast doesn't count (investments, crypto, someone's private account), net of what came
   * back. Positive when money leaves.
   */
  movedOutMinor: number
  /** A one-off expense from a what-if; always 0 from the server. */
  oneOffMinor: number
  /** income − bills − variable − moved − one-off. */
  netMinor: number
  /** Expected balance at the end of the month, and its likely range. */
  balanceMinor: number
  lowMinor: number
  highMinor: number
}

/** One account's own projection: its payments, its usual spending, and its usual moves to and from other accounts. */
export interface ForecastAccount {
  id: string
  name: string
  ownerName: string
  kind: "checking" | "savings" | "cash" | "credit"
  /** Today, in the household's currency. */
  balanceMinor: number
  endMinor: number
  lowest: { date: string; balanceMinor: number }
  /** The expected balance once a week, for a sparkline. */
  weekly: Array<{ date: string; balanceMinor: number }>
}

export interface Forecast {
  currency: string
  /** The server's date, the forecast's first day. */
  today: string
  /** Cash today: checking, savings, cash, and credit accounts counted in net worth. */
  startMinor: number
  /** The actual balance of the same accounts before today, from their daily balances. */
  history: Array<{ date: string; balanceMinor: number }>
  /** Today to the end of the last month, one point a day. */
  days: ForecastDay[]
  /** One per month, the first being what's left of the current month. */
  months: ForecastMonth[]
  series: ForecastSeries[]
  /** Every expected payment of `series` from today to the end, soonest first. */
  payments: ForecastPayment[]
  accounts: ForecastAccount[]
  /** The lowest expected balance, the first day it's reached, and the low end of the range that day. */
  lowest: { date: string; balanceMinor: number; lowMinor: number }
  /** The first day the low end of the range goes below zero, or null. */
  riskDate: string | null
  /** Average monthly spending outside recurring payments, from the last 3 full months. */
  variableMonthlyMinor: number
  /** Average monthly moves to accounts the forecast doesn't count, outside recurring ones (positive: money leaves). */
  movedMonthlyMinor: number
  averageMonthlyIncomeMinor: number
  /** Positive when the household saves money each month on average. */
  monthlySavingsMinor: number
  /** Days of transaction history behind the averages and the range (0 without transactions). */
  dataDays: number
}

export interface Budget {
  id: string
  categoryId: string
  ownerId: string | null
  amountMinor: number
  spentMinor: number
  nextChangeMonth?: string | null
  effectiveMonth?: string
  carryEnabled?: boolean
  carryStartMonth?: string | null
  carriedMinor?: number
  availableMinor?: number
  expectedSpendMinor?: number | null
  projectedSpendMinor?: number | null
}

export interface BudgetSuggestion {
  categoryId: string
  amountMinor: number
  sampleMonths: string[]
}

export interface BudgetsResponse {
  currency: string
  month: string
  suggestions?: { household: BudgetSuggestion[]; personal: BudgetSuggestion[] }
  scheduled?: Budget[]
  items: Budget[]
  /** Spending this month in categories without a budget. */
  unbudgetedMinor: number
  /** Moved between the household's own accounts this month: not spending, so not in any total above. */
  movedMinor: number
}

export interface Goal {
  id: string
  name: string
  icon: string
  ownerId: string | null
  targetMinor: number
  savedMinor: number
  targetDate: string | null
  accountId: string | null
  /** Explicit allocation backed by current cash, or manually tracked savings. */
  progressMinor: number
  shortfallMinor?: number
  allocationNeedsReview?: boolean
  fundingUnavailable?: boolean
  completedAt?: string | null
  /** What to put aside per month to reach the target by its date; null without a date. */
  monthlyNeededMinor: number | null
}

export interface ConnectionSummary {
  id: string
  provider: ProviderId
  name: string
  institution: string | null
  /** The bank's logo from Enable Banking; null for other providers and banks without a cached one. */
  logo: string | null
  status: ConnectionStatus
  ownerId: string
  ownerName: string
  consentExpiresAt: string | null
  lastSyncedAt: string | null
  lastError: string | null
  lastErrorCode?: string | null
  /** The accounts it feeds that the caller may see, which open on their own page. */
  accounts: Array<{ id: string; name: string }>
  canManage: boolean
}

/** What the sidebar says about syncing: what's syncing now, what needs someone, and when everything last synced. */
export interface SyncStatus {
  /** Connections with a sync running now. */
  syncing: Array<{ id: string; name: string; provider: ProviderId; startedAt: string }>
  /** Connections that failed, expired, or need reconnecting soon (the overview's `attention`). */
  attention: ConnectionSummary[]
  /** The latest sync of any connection the caller sees; null before the first. */
  lastSyncedAt: string | null
  connections: number
}

export interface SyncRun {
  id: string
  trigger: "schedule" | "manual" | "link"
  status: "running" | "succeeded" | "failed"
  added: number
  error: string | null
  errorCode?: string | null
  startedAt: string
  finishedAt: string | null
}

export interface Bank {
  name: string
  country: string
  logo: string | null
  /** Days a consent lasts at this bank. */
  maxConsentDays: number | null
}

/** A fund, ETF, or pension plan Morningstar prices (GET /api/connect/funds), with its Morningstar id. */
export interface FundMatch {
  id: string
  isin: string | null
  name: string
  currency: string
  category: string | null
}

export interface ProviderInfo {
  id: ProviderId
  /** Whether this ViteHub Finance can connect it. */
  available: boolean
  /**
   * Why it can't: `setup`, the server lacks the provider's credentials (Enable Banking's app id and key); `public`, the
   * demo build, which offers no bank connections.
   */
  reason?: "setup" | "public"
}

/**
 * `GET /api/setup/check`: where the setup guide's steps stand (docs/1.guides/0.setup.md, shared/setup-steps.ts), plus
 * what the prompt it copies tells an agent. Booleans and states only, never a credential or the Enable Banking app's
 * own details.
 */
export interface SetupCheck {
  /** `dev` is `nuxt dev`; otherwise the host the build targets. */
  runs: "dev" | "cloudflare" | "node"
  /** Where banks send people back to (this request's origin): the redirect URL to register with Enable Banking. */
  callbackUrl: string
  banks: BankCheck
  /** Whether the caller has connected a bank of their own. */
  bankConnected: boolean
  /** Whether the build sends email (invitations, magic links, reconnect reminders). */
  email: boolean
  /** The app's own route for AI categories; each household can still set its own. */
  ai: AiRoute | null
  /** `allowed`: only FINANCE_ALLOWED_EMAILS and invited people sign up; `anyone`: the list is empty. */
  signUp: "allowed" | "anyone"
  /** Where links in emails point, and what set it: FINANCE_DOMAIN, FINANCE_ORIGIN, or the first address someone connected from. */
  links: { origin: string | null; from: "domain" | "origin" | "first-visit" | null }
  contactEmail: boolean
}

/**
 * Enable Banking, as its own API answers: `missing`, no app ID or key set; `rejected`, it refused them; `unreachable`,
 * it didn't answer; `ready`, the app it signs for. A production app is `active` once its owner linked an account in
 * the control panel.
 */
export type BankCheck =
  | { state: "missing" }
  | { state: "rejected" }
  | { state: "unreachable" }
  | { state: "ready"; environment: "production" | "sandbox"; active: boolean; redirectRegistered: boolean }

/** `GET /api/legal` (public): what the privacy page shows about this instance. */
export interface LegalInfo {
  /** `FINANCE_CONTACT_EMAIL`, or null when the instance has none. */
  contactEmail: string | null
  /**
   * Where this instance sends transactions for AI categories: the signed-in household's route, else the server's, or null
   * when neither has a key.
   */
  ai: AiRoute | null
}

/** An MCP client someone allowed through OAuth (GET /api/agents). */
export interface ConnectedAgent {
  id: string
  name: string
  uri: string | null
  /** Epoch milliseconds. */
  connectedAt: number | null
  /** When it last signed in again (epoch ms): agents renew their access every hour while they work. */
  lastSeenAt: number | null
}

/** One side of the money flow: a source of money in, or a place money went. */
export interface FlowNode {
  /** Stable within a response: a category id, or `uncategorized`, `other`, `savings`, `kept`. */
  id: string
  name: string
  /** The category behind it, when there is one, for links to its transactions. */
  categoryId: string | null
  /** A Tailwind palette name, like categories'. */
  color: string
  icon: string
  amountMinor: number
  /** `savings` covers spending beyond income; `kept` is income nobody spent. */
  kind: "income" | "expense" | "savings" | "kept" | "other"
}

/** `GET /api/flow`: a month's money in, by source, flowing out by category. Transfers between accounts stay out. */
export interface MoneyFlow {
  currency: string
  month: string
  from: string
  to: string
  inMinor: number
  outMinor: number
  /** Where money came from, largest first; `savings` last when spending passed income. */
  sources: FlowNode[]
  /** Where it went, largest first; `kept` last when income passed spending. */
  uses: FlowNode[]
  /** Moved between the household's accounts, left out of both sides. */
  movedMinor: number
}

/** How soon an alert wants someone: `critical` stops something working (a bank stopped syncing), `info` is worth a look. */
export type AlertSeverity = "critical" | "warning" | "info"

interface AlertBase {
  /** What the alert is about; dismissing remembers it, and a change (a new month, a higher price) makes a new key. */
  key: string
  severity: AlertSeverity
  /** The day it's about, or when it started, for sorting: newest first. */
  date: string
  dismissedAt: string | null
}

/** Something someone should look at: a bank to reconnect, a budget running out, a low balance ahead. */
export type Alert = AlertBase &
  (
    | { kind: "connection"; connection: ConnectionSummary }
    | { kind: "budget"; budgetId: string; categoryId: string; spentMinor: number; amountMinor: number; currency: string; month: string }
    | { kind: "low_balance"; balanceMinor: number; thresholdMinor: number; currency: string }
    | { kind: "large_transaction"; transactionId: string; description: string; amountMinor: number; currency: string; account: string }
    | { kind: "price_increase"; recurringIds: string[]; name: string; previousMinor: number; latestMinor: number; currency: string; percent: number }
  )

export type AlertKind = Alert["kind"]

export interface AlertsResponse {
  alerts: Alert[]
  /** Open alerts, and the most urgent one's severity, for the sidebar's badge. */
  open: number
  severity: AlertSeverity | null
}

/** What someone is alerted about. Amounts are in the household's currency, which `currency` names. */
export interface AlertSettings {
  currency: string
  budget: { enabled: boolean; percent: number }
  lowBalance: { enabled: boolean; thresholdMinor: number }
  largeTransaction: { enabled: boolean; thresholdMinor: number }
  priceIncrease: { enabled: boolean }
}
