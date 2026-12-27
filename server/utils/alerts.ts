import { and, eq, gte, isNull, lt, ne, or, sql } from "drizzle-orm"
import { db } from "vite-hub/database"
import type { Alert, AlertSettings, AlertsResponse } from "#shared/api"
import { alertDismissal, alertPreference, category, financialAccount, transaction } from "../databases/default"
import { visibleTransactions } from "./access"
import { householdCurrency, type Converter } from "./accounts"
import {
  budgetAlerts,
  connectionAlerts,
  LARGE_PAYMENT_DAYS,
  largePaymentAlerts,
  lowBalanceAlert,
  mergeAlertSettings,
  PAYMENT_KEY_PREFIX,
  priceIncreaseAlerts,
  sortAlerts,
} from "./alerts-core"
import { budgetItems, readBudgetMonth } from "./budgets"
import { addDays, monthOf, todayIso } from "./dates"
import { chunks } from "./finance-lifecycle"
import { projectionInputs, readProjection } from "./forecast"
import { buildForecast } from "./forecast-core"
import { converterTo } from "./fx"
import type { Member } from "./identity"
import { needsAttention } from "./overview"
import { readRecurring, recurringInsights, recurringItems } from "./recurring"

export async function alertSettings(who: Member): Promise<AlertSettings> {
  const [[row], currency] = await Promise.all([
    db.select({ settings: alertPreference.settings }).from(alertPreference).where(eq(alertPreference.userId, who.userId)).limit(1),
    householdCurrency(who.householdId),
  ])
  return mergeAlertSettings(row?.settings, currency)
}

export async function saveAlertSettings(who: Member, settings: Omit<AlertSettings, "currency">) {
  await db
    .insert(alertPreference)
    .values({ userId: who.userId, settings })
    .onConflictDoUpdate({ target: alertPreference.userId, set: { settings, updatedAt: new Date() } })
  return alertSettings(who)
}

const DISMISSAL_LIMIT = 1024
const KEY_BATCH = 2000

function dismissals(who: Member, keys?: string[]) {
  const query = db
    .select({ key: alertDismissal.key, at: alertDismissal.dismissedAt })
    .from(alertDismissal)
    .where(and(
      eq(alertDismissal.userId, who.userId),
      keys && sql`${alertDismissal.key} in (select value from json_each(${JSON.stringify(keys)}))`,
    ))
  return keys ? query : query.orderBy(alertDismissal.key).limit(DISMISSAL_LIMIT + 1)
}

async function paymentsAndDismissals(who: Member, from: string, enabled: boolean) {
  const [payments, history] = await Promise.all([enabled ? recentPayments(who, from) : [], dismissals(who)])
  if (history.length <= DISMISSAL_LIMIT) return { payments, history }

  // All other kinds sort before transaction:. If we reached it, only payment keys can still be missing.
  // Look them up while the budget and forecast finish, without sending an unbounded list of payments.
  if (!history[DISMISSAL_LIMIT]!.key.startsWith(PAYMENT_KEY_PREFIX) || payments.length > KEY_BATCH) {
    return { payments, history: null }
  }
  const matches = payments.length ? await dismissals(who, payments.map(row => `${PAYMENT_KEY_PREFIX}${row.id}`)) : []
  return { payments, history: [...history.filter(row => !row.key.startsWith(PAYMENT_KEY_PREFIX)), ...matches] }
}

/**
 * Everything the caller should look at, open and dismissed, from what they can see: the household's accounts that
 * are shared with them and their own, never another member's private account or hidden transaction.
 */
export async function listAlerts(who: Member): Promise<AlertsResponse> {
  const settings = await alertSettings(who)
  const { currency } = settings
  const today = todayIso()
  const month = monthOf(today)
  const [connections, budgets, ahead, recurring, { payments, history }] = await Promise.all([
    needsAttention(who, "household"),
    settings.budget.enabled ? readBudgetMonth(who, "household", month) : null,
    settings.lowBalance.enabled ? readProjection(who, "household", today) : null,
    settings.priceIncrease.enabled || settings.lowBalance.enabled ? readRecurring(who, "household") : [],
    paymentsAndDismissals(who, addDays(today, -LARGE_PAYMENT_DAYS), settings.largeTransaction.enabled),
  ])
  // Transactions and recurring payments can be in a different currency from their account.
  const foreign = (row: { currency: string }) => row.currency !== currency
  const needsRates = payments.some(foreign) || recurring.some(({ row }) => foreign(row)) ||
    ahead?.rows.some(({ account }) => foreign(account)) || ahead?.transactions.some(foreign) ||
    budgets?.household.some(foreign) || budgets?.personal?.some(foreign)
  const convert: Converter = needsRates ? await converterTo(currency) : (minor) => minor
  const series = recurringItems(recurring, convert)
  const days = ahead ? buildForecast({ ...projectionInputs(ahead, series, convert), months: 2, history: [] }).days : []
  const insights = settings.priceIncrease.enabled ? recurringInsights(series, currency, convert, null) : []
  const drafts = [
    ...connectionAlerts(connections, today),
    ...budgetAlerts(budgets ? budgetItems(budgets, convert, today).items : [], settings, currency, month, today),
    ...lowBalanceAlert(days, settings, currency, today),
    ...largePaymentAlerts(payments.map(row => ({ ...row, baseMinor: convert(-row.amountMinor, row.currency) })), settings),
    ...priceIncreaseAlerts(insights, settings, today),
  ]
  const dismissed = history ?? (await Promise.all(
    chunks(drafts.map(draft => draft.key), KEY_BATCH).map(keys => dismissals(who, keys)),
  )).flat()
  const when = new Map(dismissed.map((row) => [row.key, row.at]))
  const alerts = sortAlerts(drafts.map((draft) => ({ ...draft, dismissedAt: when.get(draft.key)?.toISOString() ?? null }) as Alert))
  const open = alerts.filter((alert) => !alert.dismissedAt)
  return { alerts, open: open.length, severity: open[0]?.severity ?? null }
}

/** Money out of visible accounts since `from`, not a transfer between them, in the transaction currency. */
async function recentPayments(who: Member, from: string) {
  const rows = await db
    .select({
      id: transaction.id,
      date: transaction.date,
      description: transaction.description,
      counterparty: transaction.counterparty,
      amountMinor: transaction.amountMinor,
      currency: transaction.currency,
      account: financialAccount.name,
    })
    .from(transaction)
    .innerJoin(financialAccount, eq(financialAccount.id, transaction.accountId))
    .leftJoin(category, eq(category.id, transaction.categoryId))
    .where(
      and(
        visibleTransactions(who, "household"),
        eq(transaction.excluded, false),
        isNull(transaction.transferId),
        or(isNull(category.kind), ne(category.kind, "transfer")),
        gte(transaction.date, from),
        lt(transaction.amountMinor, 0),
      ),
    )
  return rows.map((row) => ({
    id: row.id,
    date: row.date,
    description: row.counterparty || row.description,
    account: row.account,
    amountMinor: row.amountMinor,
    currency: row.currency,
  }))
}

export async function dismissAlert(who: Member, key: string) {
  await db.insert(alertDismissal).values({ userId: who.userId, key }).onConflictDoNothing()
}

export async function restoreAlert(who: Member, key: string) {
  await db.delete(alertDismissal).where(and(eq(alertDismissal.userId, who.userId), eq(alertDismissal.key, key)))
}
