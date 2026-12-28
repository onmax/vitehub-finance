import { HTTPError } from "./http-error"
import { and, desc, eq, exists, gte, inArray, or, sql, type SQL } from "drizzle-orm"
import type { BatchItem } from "drizzle-orm/batch"

import { db } from "vite-hub/database"
import type { Recurring, RecurringResponse } from "#shared/api"
import { canEdit } from "#shared/access"
import { formatMoney } from "#shared/money"
import { category, financialAccount, recurring, transaction, user as users } from "../databases/default"
import { requireAccount, visibleAccounts, type Scope } from "./access"
import { baseCurrency, householdCurrency, type Converter } from "./accounts"
import { editableAccounts } from "./categorize"
import { converterTo } from "./fx"
import { guardedRows, writeBatches } from "./batch"
import { addDays, todayIso } from "./dates"
import type { Member } from "./identity"
import { detectSeries, findInsights, monthlyAmount, nextDueDate, PER_YEAR, seriesKey, WINDOW_DAYS, type RecurringItem } from "./recurring-core"

/**
 * Finds repeating payments in these accounts and upserts their `recurring` rows by `(accountId, key)`. People's
 * choices survive: `status` is never overwritten, and a confirmed series stays even when detection loses it.
 * Runs after every sync (server/utils/sync.ts) and when someone excludes or hides a transaction.
 *
 * Everyone who sees an account sees its recurring payments, so hidden transactions never make a series, and a series
 * with hidden charges that detection no longer finds goes, even a confirmed one.
 */
export async function detectRecurring(householdId: string, accountIds: string[], guard?: SQL): Promise<void> {
  const today = todayIso()
  // Even yearly series need two charges. Existing series always need a fresh check for hidden or removed charges.
  const existing = db.select({ id: recurring.id }).from(recurring).where(eq(recurring.accountId, financialAccount.id))
  const secondCharge = db
    .select({ id: transaction.id })
    .from(transaction)
    .where(and(
      eq(transaction.accountId, financialAccount.id),
      gte(transaction.date, addDays(today, -WINDOW_DAYS)),
      eq(transaction.excluded, false),
      eq(transaction.hidden, false),
    ))
    .limit(1)
    .offset(1)
  for (let index = 0; index < accountIds.length; index += 80) {
    const accounts = await db
      .select({ id: financialAccount.id, currency: financialAccount.currency })
      .from(financialAccount)
      .where(and(
        eq(financialAccount.householdId, householdId),
        inArray(financialAccount.id, accountIds.slice(index, index + 80)),
        or(exists(existing), exists(secondCharge)),
      ))
    for (const account of accounts) await detectAccount(householdId, account, today, guard)
  }
}

async function detectAccount(householdId: string, account: { id: string; currency: string }, today: string, guard?: SQL) {
  const rows = await db
    .select({
      id: transaction.id,
      date: transaction.date,
      amountMinor: transaction.amountMinor,
      description: transaction.description,
      counterparty: transaction.counterparty,
      categoryId: transaction.categoryId,
      hidden: transaction.hidden,
    })
    .from(transaction)
    .where(and(eq(transaction.accountId, account.id), eq(transaction.excluded, false), gte(transaction.date, addDays(today, -WINDOW_DAYS))))
  const found = detectSeries(rows.filter((row) => !row.hidden), today)
  const hiddenKeys = new Set(rows.filter((row) => row.hidden).map(seriesKey))
  const existing = await db.select().from(recurring).where(eq(recurring.accountId, account.id))
  const byKey = new Map(existing.map((row) => [row.key, row]))

  const writes: Array<BatchItem<"sqlite">> = []
  const inserts: Array<typeof recurring.$inferInsert> = []
  for (const series of found) {
    const values = {
      name: series.name,
      amountMinor: series.amountMinor,
      previousAmountMinor: series.previousAmountMinor,
      currency: account.currency,
      cadence: series.cadence,
      lastDate: series.lastDate,
      nextDate: series.nextDate,
      occurrences: series.occurrences,
      categoryId: series.categoryId,
    }
    const current = byKey.get(series.key)
    if (current) writes.push(db.update(recurring).set({ ...values, householdId }).where(and(eq(recurring.id, current.id), guard)))
    else inserts.push({ ...values, id: crypto.randomUUID(), householdId, accountId: account.id, key: series.key })
  }
  // Six rows plus the delivery check stay under D1's 100 bound parameters.
  const keys = ["id", "householdId", "accountId", "key", "name", "amountMinor", "previousAmountMinor", "currency",
    "cadence", "lastDate", "nextDate", "occurrences", "categoryId"] as const
  for (let index = 0; index < inserts.length; index += 6) {
    const chunk = inserts.slice(index, index + 6)
    writes.push(guard
      ? db.insert(recurring, ...keys).select(guardedRows(recurring, keys, chunk, guard))
      : db.insert(recurring).values(chunk))
  }

  const detected = new Set(found.map((series) => series.key))
  const gone = existing.filter((row) => !detected.has(row.key) && (row.status !== "confirmed" || hiddenKeys.has(row.key))).map((row) => row.id)
  for (let index = 0; index < gone.length; index += 90) writes.push(db.delete(recurring).where(and(inArray(recurring.id, gone.slice(index, index + 90)), guard)))

  // A confirmed series detection no longer sees keeps its last values, but its next date still moves past today.
  for (const row of existing)
    if (!detected.has(row.key) && row.status === "confirmed" && !gone.includes(row.id) && row.nextDate < today) {
      writes.push(db.update(recurring).set({ nextDate: nextDueDate(row.lastDate, row.cadence, today) }).where(and(eq(recurring.id, row.id), guard)))
    }
  await writeBatches(writes)
}

export interface ListedRecurring extends RecurringItem {
  item: Recurring
  accountId: string
  accountArchived: boolean
  nextDate: string
}

/** One bound parameter however many ids: D1 allows 100 a statement. */
const idIn = (ids: string[]) => sql`${recurring.id} in (select value from json_each(${JSON.stringify(ids)}))`

/** Recurring rows on the caller's visible accounts, non-dismissed first, the most expensive first. */
export async function listRecurringRows(who: Member, scope: Scope, convert: Converter, ids?: string[]): Promise<ListedRecurring[]> {
  return recurringItems(await readRecurring(who, scope, ids), convert)
}

export async function readRecurring(who: Member, scope: Scope, ids?: string[]) {
  return db
    .select({
      row: recurring,
      accountName: financialAccount.name,
      accountArchived: financialAccount.archived,
      ownerId: financialAccount.ownerId,
      ownerName: users.name,
    })
    .from(recurring)
    .innerJoin(financialAccount, eq(financialAccount.id, recurring.accountId))
    .innerJoin(users, eq(users.id, financialAccount.ownerId))
    .where(and(visibleAccounts(who, scope), eq(recurring.householdId, who.householdId), ids && idIn(ids)))
    .orderBy(desc(recurring.lastDate))
}

export function recurringItems(rows: Awaited<ReturnType<typeof readRecurring>>, convert: Converter): ListedRecurring[] {
  const listed = rows.map(({ row, accountName, accountArchived, ownerId, ownerName }) => {
    const item: Recurring = {
      id: row.id,
      accountId: row.accountId,
      accountName,
      ownerName,
      name: row.name,
      amountMinor: row.amountMinor,
      previousAmountMinor: row.previousAmountMinor,
      currency: row.currency,
      cadence: row.cadence,
      lastDate: row.lastDate,
      nextDate: row.nextDate,
      occurrences: row.occurrences,
      categoryId: row.categoryId,
      status: row.status,
      monthlyMinor: convert(monthlyAmount(row.amountMinor, row.cadence), row.currency),
    }
    return { ...item, item, key: row.key, ownerId, accountArchived }
  })
  return listed.sort(
    (a, b) =>
      Number(a.status === "dismissed") - Number(b.status === "dismissed") ||
      Math.abs(b.monthlyMinor) - Math.abs(a.monthlyMinor) ||
      a.name.localeCompare(b.name),
  )
}

export async function recurringOverview(who: Member, scope: Scope): Promise<RecurringResponse> {
  const [currency, payments, [subscriptions]] = await Promise.all([
    householdCurrency(who.householdId),
    readRecurring(who, scope),
    db
      .select({ id: category.id })
      .from(category)
      .where(and(eq(category.householdId, who.householdId), sql`lower(${category.name}) in ('subscriptions', 'suscripciones', 'abonnements', 'abos', 'subscrições')`))
      .limit(1),
  ])
  // Even a domestic subscription may need the EUR threshold for large charges.
  const needsRates = payments.some(({ row }) =>
    row.currency !== currency ||
    (currency !== "EUR" && subscriptions && row.categoryId === subscriptions.id && row.status !== "dismissed" && row.amountMinor < 0),
  )
  const convert: Converter = needsRates ? await converterTo(currency) : (minor) => minor
  const rows = recurringItems(payments, convert)
  const active = rows.filter((row) => row.status !== "dismissed")
  const totals = { monthlyOutMinor: 0, yearlyOutMinor: 0, monthlyInMinor: 0 }
  for (const row of active) {
    if (row.amountMinor < 0) {
      totals.monthlyOutMinor -= row.monthlyMinor
      totals.yearlyOutMinor += convert(-row.amountMinor * PER_YEAR[row.cadence], row.currency)
    } else totals.monthlyInMinor += row.monthlyMinor
  }
  const insights = recurringInsights(rows, currency, convert, subscriptions?.id ?? null)
  return { currency, items: rows.map((row) => row.item), totals, insights }
}

export function recurringInsights(rows: ListedRecurring[], currency: string, convert: Converter, subscriptionsCategoryId: string | null) {
  return findInsights(rows, {
    currency,
    convert,
    // English like the rest of the UI copy, whatever locale the server process has.
    format: (minor, code) => formatMoney(minor, code, { locale: "en" }),
    subscriptionsCategoryId,
    largeMonthlyMinor: convert(3000, "EUR"),
  })
}

/** Confirm or dismiss a series on an account the caller may edit. */
export async function updateRecurringStatus(who: Member, id: string, status: Recurring["status"]): Promise<Recurring> {
  const notFound = new HTTPError({ status: 404, statusText: "No such recurring payment." })
  const [row] = await db
    .select({ accountId: recurring.accountId })
    .from(recurring)
    .where(and(eq(recurring.id, id), eq(recurring.householdId, who.householdId)))
    .limit(1)
  if (!row) throw notFound
  const account = await requireAccount(who, row.accountId).catch(() => {
    throw notFound
  })
  if (!canEdit(account, who.userId)) throw new HTTPError({ status: 403, statusText: "You can view this account but not edit it." })
  await db.update(recurring).set({ status }).where(eq(recurring.id, id))
  const { convert } = await baseCurrency(who)
  const [listed] = await listRecurringRows(who, "household", convert, [id])
  return listed!.item
}

/**
 * Confirms the detected series among `ids` that are on accounts the caller may edit, and answers with every one they
 * can see as it is now. One that comes back `detected` is on an account they can only view; a missing one is gone or
 * private. A series someone dismissed meanwhile stays dismissed, so sending the same ids again is safe.
 */
export async function confirmRecurring(who: Member, ids: string[]): Promise<Recurring[]> {
  const editable = db.select({ id: financialAccount.id }).from(financialAccount).where(editableAccounts(who))
  await db
    .update(recurring)
    .set({ status: "confirmed" })
    .where(and(idIn(ids), eq(recurring.status, "detected"), eq(recurring.householdId, who.householdId), inArray(recurring.accountId, editable)))
  const { convert } = await baseCurrency(who)
  return (await listRecurringRows(who, "household", convert, ids)).map((row) => row.item)
}
