// ViteHub Finance's own tables. Money is stored in minor units (cents) as integers, in the row's own currency.
// Every row carries its household; every account carries its owner, and only the owner sees a private account.
import { sql } from "drizzle-orm"
import { index, integer, primaryKey, real, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core"
import { organization, user } from "./auth"
import type { PaymentBalance, PaymentLedger } from "../../../shared/api"

const now = sql`(cast(unixepoch('subsecond') * 1000 as integer))`
const createdAt = () => integer("created_at", { mode: "timestamp_ms" }).default(now).notNull()
const updatedAt = () =>
  integer("updated_at", { mode: "timestamp_ms" })
    .default(now)
    .$onUpdate(() => new Date())
    .notNull()
const householdId = () =>
  text("household_id")
    .notNull()
    .references(() => organization.id, { onDelete: "cascade" })
const ownerId = () =>
  text("owner_id")
    .notNull()
    .references(() => user.id, { onDelete: "cascade" })

/** Household-wide settings that Better Auth's organization doesn't hold. */
export const householdSettings = sqliteTable("household_settings", {
  householdId: text("household_id")
    .primaryKey()
    .references(() => organization.id, { onDelete: "cascade" }),
  currency: text("currency").notNull().default("EUR"),
  // New accounts start shared with the household (true) or private to whoever connects them (false).
  shareNewAccounts: integer("share_new_accounts", { mode: "boolean" }).notNull().default(true),
  // Uncategorized transactions get a category from AI (server/utils/ai-categorize.ts) when the server has a TypeSafe key.
  aiCategorize: integer("ai_categorize", { mode: "boolean" }).notNull().default(true),
  // How the household reaches Jev with its own key (server/utils/ai-gateway.ts); null uses the server's key, if any.
  aiGateway: text("ai_gateway", { enum: ["typesafe", "vercel", "cloudflare"] }),
  // The household's key, and for Cloudflare the account, gateway, token, and slug: AES-GCM ciphertext (crypto.ts).
  aiCredentials: text("ai_credentials"),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
})

/**
 * Where accounts come from: a bank session (Enable Banking), an exchange key, a wallet address, a broker's read-only
 * token (Interactive Brokers' Flex Web Service), or `manual` for
 * accounts someone types in or imports from CSV. `credentials` is AES-GCM ciphertext (server/utils/crypto.ts).
 */
export const connection = sqliteTable(
  "connection",
  {
    id: text("id").primaryKey(),
    householdId: householdId(),
    ownerId: ownerId(),
    provider: text("provider", {
      enum: ["enable_banking", "kraken", "binance", "coinbase", "bitcoin", "ethereum", "polygon", "solana", "xrpl", "nimiq", "ibkr", "myinvestor", "stripe", "manual"],
    }).notNull(),
    name: text("name").notNull(),
    institution: text("institution"),
    country: text("country"),
    status: text("status", { enum: ["pending", "active", "expired", "error", "revoked"] })
      .notNull()
      .default("pending"),
    credentials: text("credentials"),
    // The provider's id for this link: an Enable Banking session's digest (`sha256:<hex>`, never the id itself), an
    // exchange key's label, a wallet address.
    externalId: text("external_id"),
    consentExpiresAt: integer("consent_expires_at", { mode: "timestamp_ms" }),
    // The last reminder sent about an expiring consent, so the daily check sends one per window.
    remindedAt: integer("reminded_at", { mode: "timestamp_ms" }),
    lastSyncedAt: integer("last_synced_at", { mode: "timestamp_ms" }),
    lastError: text("last_error"),
    lastErrorCode: text("last_error_code"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [index("connection_household_idx").on(table.householdId), index("connection_owner_idx").on(table.ownerId)],
)

export const ACCOUNT_KINDS = ["checking", "savings", "credit", "investment", "crypto", "cash", "loan", "other"] as const

export const financialAccount = sqliteTable(
  "financial_account",
  {
    id: text("id").primaryKey(),
    householdId: householdId(),
    ownerId: ownerId(),
    connectionId: text("connection_id").references(() => connection.id, { onDelete: "set null" }),
    // The provider's id for the account, unique within its connection.
    externalId: text("external_id"),
    name: text("name").notNull(),
    institution: text("institution"),
    kind: text("kind", { enum: ACCOUNT_KINDS }).notNull().default("checking"),
    currency: text("currency").notNull().default("EUR"),
    balanceMinor: integer("balance_minor").notNull().default(0),
    paymentBalance: text("payment_balance", { mode: "json" }).$type<PaymentBalance>(),
    iban: text("iban"),
    // `private`: only the owner sees it. `household`: every member sees it and its transactions.
    visibility: text("visibility", { enum: ["private", "household"] })
      .notNull()
      .default("household"),
    // What other members may do with a shared account: look (`view`) or also categorize and edit (`edit`).
    householdPermission: text("household_permission", { enum: ["view", "edit"] })
      .notNull()
      .default("edit"),
    includeInNetWorth: integer("include_in_net_worth", { mode: "boolean" }).notNull().default(true),
    archived: integer("archived", { mode: "boolean" }).notNull().default(false),
    balanceUpdatedAt: integer("balance_updated_at", { mode: "timestamp_ms" }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    index("financial_account_household_idx").on(table.householdId),
    index("financial_account_owner_idx").on(table.ownerId),
    uniqueIndex("financial_account_external_idx").on(table.connectionId, table.externalId),
  ],
)

/** What a crypto or investment account holds. Its balance is the sum of the holdings' values. */
export const holding = sqliteTable(
  "holding",
  {
    id: text("id").primaryKey(),
    accountId: text("account_id")
      .notNull()
      .references(() => financialAccount.id, { onDelete: "cascade" }),
    symbol: text("symbol").notNull(),
    name: text("name"),
    quantity: real("quantity").notNull(),
    // Per unit and in total, in the account's currency, at `updatedAt`.
    priceMinor: integer("price_minor"),
    valueMinor: integer("value_minor").notNull().default(0),
    updatedAt: updatedAt(),
  },
  (table) => [uniqueIndex("holding_account_symbol_idx").on(table.accountId, table.symbol)],
)

/**
 * A crypto account's staking, as its provider last read it from public data (Nimiq for now): balances by state, the
 * validator, and what the data can't tell. Amounts are base units as decimal strings: they outgrow a double. The
 * holdings already count every staked coin, so nothing here adds to the balance.
 */
export const stakingPosition = sqliteTable("staking_position", {
  accountId: text("account_id")
    .primaryKey()
    .references(() => financialAccount.id, { onDelete: "cascade" }),
  chain: text("chain").notNull(),
  symbol: text("symbol").notNull(),
  decimals: integer("decimals").notNull(),
  validator: text("validator"),
  // Whether the validator is in the chain's public directory; null when unknown or not staking.
  validatorListed: integer("validator_listed", { mode: "boolean" }),
  liquid: text("liquid").notNull(),
  active: text("active").notNull(),
  inactive: text("inactive").notNull(),
  retired: text("retired").notNull(),
  observedAt: text("observed_at").notNull(),
  // The half-open interval the events cover, ISO timestamps.
  coverageFrom: text("coverage_from").notNull(),
  coverageTo: text("coverage_to").notNull(),
  // JSON array of sentences: what the sources can't tell.
  notes: text("notes").notNull().default("[]"),
  updatedAt: updatedAt(),
})

export const STAKING_EVENT_KINDS = ["reward_paid", "reward_restaked", "deposit", "withdrawal", "fee", "unclassified"] as const

/** What moved in and out of staking, one row per event the provider read, each with where it comes from. */
export const stakingEvent = sqliteTable(
  "staking_event",
  {
    accountId: text("account_id")
      .notNull()
      .references(() => financialAccount.id, { onDelete: "cascade" }),
    // The provider's stable id for the event: a transaction hash and part, or a restake group's digest.
    id: text("id").notNull(),
    at: text("at").notNull(),
    kind: text("kind", { enum: STAKING_EVENT_KINDS }).notNull(),
    atoms: text("atoms").notNull(),
    counterparty: text("counterparty"),
    evidence: text("evidence").notNull(),
  },
  (table) => [primaryKey({ columns: [table.accountId, table.id] }), index("staking_event_account_at_idx").on(table.accountId, table.at)],
)

/** One balance per account per day, for the net worth chart. */
export const balanceSnapshot = sqliteTable(
  "balance_snapshot",
  {
    accountId: text("account_id")
      .notNull()
      .references(() => financialAccount.id, { onDelete: "cascade" }),
    date: text("date").notNull(),
    balanceMinor: integer("balance_minor").notNull(),
  },
  (table) => [uniqueIndex("balance_snapshot_account_date_idx").on(table.accountId, table.date)],
)

export const CATEGORY_KINDS = ["expense", "income", "transfer"] as const

export const category = sqliteTable(
  "category",
  {
    id: text("id").primaryKey(),
    householdId: householdId(),
    name: text("name").notNull(),
    kind: text("kind", { enum: CATEGORY_KINDS }).notNull().default("expense"),
    icon: text("icon").notNull().default("i-lucide-circle-help"),
    color: text("color").notNull().default("neutral"),
    createdAt: createdAt(),
  },
  (table) => [index("category_household_idx").on(table.householdId)],
)

export const transaction = sqliteTable(
  "transaction",
  {
    id: text("id").primaryKey(),
    householdId: householdId(),
    accountId: text("account_id")
      .notNull()
      .references(() => financialAccount.id, { onDelete: "cascade" }),
    // The provider's id when it sends one; banks often don't, so `dedupeKey` decides what's new.
    externalId: text("external_id"),
    dedupeKey: text("dedupe_key").notNull(),
    bankDetailId: text("bank_detail_id"),
    importKey: text("import_key"),
    payment: text("payment", { mode: "json" }).$type<PaymentLedger>(),
    date: text("date").notNull(),
    amountMinor: integer("amount_minor").notNull(),
    currency: text("currency").notNull(),
    description: text("description").notNull(),
    counterparty: text("counterparty"),
    categoryId: text("category_id").references(() => category.id, { onDelete: "set null" }),
    // Set when someone picks the category by hand, so rules never overwrite it.
    categoryLocked: integer("category_locked", { mode: "boolean" }).notNull().default(false),
    // Where the category came from: a rule (or transfer detection), AI (shown as a suggestion), or a person.
    categorySource: text("category_source", { enum: ["rule", "ai", "manual"] }),
    // When AI last looked at it. It's asked once: an uncategorized row with this set was one it wasn't sure about.
    aiCheckedAt: integer("ai_checked_at", { mode: "timestamp_ms" }),
    // AI's best guess when it wasn't sure enough to set the category: offered only inside the transaction, never applied.
    aiGuessId: text("ai_guess_id").references(() => category.id, { onDelete: "set null" }),
    note: text("note"),
    status: text("status", { enum: ["booked", "pending"] })
      .notNull()
      .default("booked"),
    // Hidden from spending and forecasts (a refund pair, a duplicate the bank sent).
    excluded: integer("excluded", { mode: "boolean" }).notNull().default(false),
    // Who decided `excluded`: a rule (undone when the rule stops excluding) or a person (rules then leave it alone).
    excludeSource: text("exclude_source", { enum: ["rule", "manual"] }),
    // Only the account's owner sees it (a gift, a personal purchase), even on a shared account. server/utils/access.ts
    // `visibleTransactions` applies it; the balance, which the bank reports, still includes it.
    hidden: integer("hidden", { mode: "boolean" }).notNull().default(false),
    // Shared by the two rows of one move between the household's accounts (server/utils/transfers.ts).
    transferId: text("transfer_id"),
    createdAt: createdAt(),
  },
  (table) => [
    uniqueIndex("transaction_account_dedupe_idx").on(table.accountId, table.dedupeKey),
    index("transaction_household_date_idx").on(table.householdId, table.date),
    index("transaction_account_date_idx").on(table.accountId, table.date),
    index("transaction_account_import_idx").on(table.accountId, table.importKey),
    index("transaction_transfer_idx").on(table.transferId),
    // SQLite looks for the rows that point at a deleted category, once per column. Without these it reads every
    // household's transactions each time.
    index("transaction_category_idx").on(table.categoryId).where(sql`${table.categoryId} is not null`),
    // Finds the few transactions left to categorize without reading the household's whole history.
    index("transaction_uncategorized_idx").on(table.householdId, table.date).where(sql`${table.categoryId} is null`),
    index("transaction_ai_guess_idx").on(table.aiGuessId).where(sql`${table.aiGuessId} is not null`),
  ],
)

/**
 * "When the description has X, file it under Y and/or exclude it", applied to new transactions on every sync. One rule
 * per `match`; it does at least one of the two.
 */
export const rule = sqliteTable(
  "rule",
  {
    id: text("id").primaryKey(),
    householdId: householdId(),
    match: text("match").notNull(),
    categoryId: text("category_id").references(() => category.id, { onDelete: "cascade" }),
    /** Also excludes what it matches: out of the lists (until people show it) and out of every total. */
    exclude: integer("exclude", { mode: "boolean" }).notNull().default(false),
    createdAt: createdAt(),
  },
  (table) => [index("rule_household_idx").on(table.householdId), index("rule_category_idx").on(table.categoryId)],
)

/** Rule suggestions someone dismissed, by key (server/utils/rule-suggestions-core.ts), so they don't come back. */
export const dismissedSuggestion = sqliteTable(
  "dismissed_suggestion",
  {
    householdId: householdId(),
    key: text("key").notNull(),
    createdAt: createdAt(),
  },
  (table) => [primaryKey({ columns: [table.householdId, table.key] })],
)

/** A monthly limit for a category. `ownerId` set: a personal budget over the owner's accounts; null: the household's. */
export const budget = sqliteTable(
  "budget",
  {
    id: text("id").primaryKey(),
    householdId: householdId(),
    ownerId: text("owner_id").references(() => user.id, { onDelete: "cascade" }),
    categoryId: text("category_id")
      .notNull()
      .references(() => category.id, { onDelete: "cascade" }),
    amountMinor: integer("amount_minor").notNull(),
    createdAt: createdAt(),
  },
  (table) => [
    uniqueIndex("budget_scope_category_idx").on(table.householdId, table.ownerId, table.categoryId),
    uniqueIndex("budget_household_category_idx").on(table.householdId, table.categoryId).where(sql`${table.ownerId} is null`),
    index("budget_owner_idx").on(table.ownerId),
    index("budget_category_idx").on(table.categoryId),
  ],
)

/** Explicitly allocated savings. Linking an account identifies the cash backing the allocation. */
export const goal = sqliteTable(
  "goal",
  {
    id: text("id").primaryKey(),
    householdId: householdId(),
    ownerId: text("owner_id").references(() => user.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    icon: text("icon").notNull().default("i-lucide-target"),
    targetMinor: integer("target_minor").notNull(),
    savedMinor: integer("saved_minor").notNull().default(0),
    allocationReviewed: integer("allocation_reviewed", { mode: "boolean" }).notNull().default(false),
    completedAt: integer("completed_at", { mode: "timestamp_ms" }),
    targetDate: text("target_date"),
    accountId: text("account_id").references(() => financialAccount.id, { onDelete: "set null" }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    index("goal_household_idx").on(table.householdId),
    index("goal_owner_idx").on(table.ownerId),
    index("goal_account_idx").on(table.accountId),
  ],
)

/**
 * A payment that repeats: a subscription, rent, a salary. Detected from transactions (server/utils/recurring.ts)
 * and kept so people can confirm or dismiss one. `key` identifies the series across detections.
 */
export const recurring = sqliteTable(
  "recurring",
  {
    id: text("id").primaryKey(),
    householdId: householdId(),
    accountId: text("account_id")
      .notNull()
      .references(() => financialAccount.id, { onDelete: "cascade" }),
    key: text("key").notNull(),
    name: text("name").notNull(),
    amountMinor: integer("amount_minor").notNull(),
    // The previous charge's amount when the latest differs: a price change.
    previousAmountMinor: integer("previous_amount_minor"),
    currency: text("currency").notNull(),
    cadence: text("cadence", { enum: ["weekly", "monthly", "quarterly", "yearly"] }).notNull(),
    lastDate: text("last_date").notNull(),
    nextDate: text("next_date").notNull(),
    occurrences: integer("occurrences").notNull(),
    categoryId: text("category_id").references(() => category.id, { onDelete: "set null" }),
    status: text("status", { enum: ["detected", "confirmed", "dismissed"] })
      .notNull()
      .default("detected"),
    updatedAt: updatedAt(),
  },
  (table) => [
    uniqueIndex("recurring_account_key_idx").on(table.accountId, table.key),
    index("recurring_household_idx").on(table.householdId),
    index("recurring_category_idx").on(table.categoryId),
  ],
)

/** One sync of one connection: when, what it found, and why it failed. */
export const syncRun = sqliteTable(
  "sync_run",
  {
    id: text("id").primaryKey(),
    connectionId: text("connection_id")
      .notNull()
      .references(() => connection.id, { onDelete: "cascade" }),
    trigger: text("trigger", { enum: ["schedule", "manual", "link"] }).notNull(),
    status: text("status", { enum: ["running", "succeeded", "failed"] })
      .notNull()
      .default("running"),
    added: integer("added").notNull().default(0),
    error: text("error"),
    errorCode: text("error_code"),
    startedAt: createdAt(),
    finishedAt: integer("finished_at", { mode: "timestamp_ms" }),
  },
  (table) => [index("sync_run_connection_idx").on(table.connectionId, table.startedAt)],
)

/** What each person wants to be alerted about, and at which thresholds (server/utils/alerts.ts `AlertSettings`). */
export const alertPreference = sqliteTable("alert_preference", {
  userId: text("user_id")
    .primaryKey()
    .references(() => user.id, { onDelete: "cascade" }),
  settings: text("settings", { mode: "json" }).notNull(),
  updatedAt: updatedAt(),
})

/** Alerts someone dismissed. The key names what the alert is about, so a new one about the same thing still shows. */
export const alertDismissal = sqliteTable(
  "alert_dismissal",
  {
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    key: text("key").notNull(),
    dismissedAt: createdAt(),
  },
  (table) => [primaryKey({ columns: [table.userId, table.key] })],
)
