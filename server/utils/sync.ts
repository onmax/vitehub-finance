import { and, eq, exists, inArray, isNotNull, isNull, like, min, notExists, or, sql, type SQL } from "drizzle-orm"
import type { BatchItem } from "drizzle-orm/batch"
import { createLogger, type RequestLogger } from "evlog"
import type { Lease } from "vite-hub/runtime"
import { db, useLeases } from "vite-hub/database"
import { balanceSnapshot, connection, financialAccount, householdSettings, rule, syncRun, transaction, transactionActivity, transactionReview, transactionSplit } from "../databases/default"
import { dedupeKeys, isDate, ruleActions, type Rule } from "../providers/dedupe"
import { sessionDigest, type EnableBankingCredentials } from "../providers/enable-banking"
import { providerFor, WALLET_PROVIDERS } from "../providers/index"
import { providerMessageCode, ProviderError, type ProviderAccount, type ProviderHolding, type ProviderTransaction } from "../providers/types"
import { categorizeWithAi, SYNC_LIMIT } from "./ai-categorize"
import { transactionEvent } from "./transaction-author"
import type { Agent } from "whoacted"
import type { Member } from "./identity"
import type { CoinHistory } from "./holdings-history"
import { bankConfig, englishError, errorMessage } from "./connections"
import { errorCode } from "./error-codes"
import { seal, unseal } from "./crypto"
import { guardedRows } from "./batch"
import { addDays } from "./dates"
import { replaceHoldings } from "./holdings"
import { saveStaking } from "./staking"
import { valueCoinTransactions, valueHoldings } from "./prices"
import { detectRecurring } from "./recurring"
import { backfillDailyValues, backfillHoldingSnapshots, backfillSnapshots, recordSnapshot } from "./snapshots"
import { detectTransfers, transferCategory } from "./transfers"

export type SyncTrigger = "schedule" | "manual" | "link"

type AccountRow = typeof financialAccount.$inferSelect

const DAY = 24 * 60 * 60 * 1000
const dayString = (time: number) => new Date(time).toISOString().slice(0, 10)

// D1 binds at most 100 parameters per statement; four transaction rows stay below it, including processor metadata.
const TRANSACTION_CHUNK = 4
// Group multiple 4-row inserts into one D1 batch round-trip while keeping per-batch memory bounded.
const INSERT_BATCH_ROWS = TRANSACTION_CHUNK * 20
const LOOKUP_ROWS = 1000

export async function householdRules(householdId: string): Promise<Rule[]> {
  return db.select({ match: rule.match, categoryId: rule.categoryId, exclude: rule.exclude }).from(rule).where(eq(rule.householdId, householdId))
}

const settlementStatus = (payment: ProviderTransaction["payment"]): "pending" | "booked" => payment?.status === "pending" ? "pending" : "booked"

// Probe the account's unique index in chunks. Return only changes, so an unchanged history
// sends no rows back and never needs rules, generated ids, or writes.
async function changedTransactions(accountId: string, rows: KeyedTransaction[], bank: boolean) {
  const missing: KeyedTransaction[] = []
  const revised: KeyedTransaction[] = []
  for (let start = 0; start < rows.length; start += LOOKUP_ROWS) {
    const chunk = rows.slice(start, start + LOOKUP_ROWS)
    const keys = chunk.map(({ dedupeKey, payment, date, amountMinor, currency }) => ({
      dedupeKey,
      payment: JSON.stringify(payment),
      status: payment && settlementStatus(payment),
      booking: bank && isBankBooking(dedupeKey) ? { date, amountMinor, currency } : undefined,
    }))
    const changed = await db
      .select({ position: sql<number>`incoming.key`, storedId: transaction.id, date: transaction.date, description: transaction.description, counterparty: transaction.counterparty })
      .from(sql`json_each(${JSON.stringify(keys)}) incoming`)
      .leftJoin(transaction, and(
        eq(transaction.accountId, accountId),
        eq(transaction.dedupeKey, sql`json_extract(incoming.value, '$.dedupeKey')`),
      ))
      .where(sql`${transaction.id} is null
        or (json_extract(incoming.value, '$.payment') is not null and (
          ${transaction.payment} is not json_extract(incoming.value, '$.payment')
          or ${transaction.status} <> json_extract(incoming.value, '$.status')
        ))
        ${bank ? sql`or (json_extract(incoming.value, '$.booking') is not null and (
          ${transaction.date} <> json_extract(incoming.value, '$.booking.date')
          or ${transaction.amountMinor} <> json_extract(incoming.value, '$.booking.amountMinor')
          or ${transaction.currency} <> json_extract(incoming.value, '$.booking.currency')
        ))` : sql``}`)
    for (const stored of changed) {
      const row = chunk[stored.position]!
      if (!stored.storedId) missing.push(row)
      else revised.push(row)
    }
  }
  return { missing, revised }
}

type KeyedTransaction = ProviderTransaction & { dedupeKey: string }
type BookingFacts = Pick<ProviderTransaction, "date" | "amountMinor" | "currency" | "description" | "counterparty">

// Outside the overlap, require a nearby date and corroborating merchant or description.
function matchesWindow(previous: { date: string; description: string | null; counterparty: string | null }, row: BookingFacts, since: string) {
  if (previous.date >= since || previous.date === row.date) return true
  if (row.date >= since) return false
  if (row.date > addDays(previous.date, 10) || row.date < addDays(previous.date, -10)) return false
  return previous.counterparty && row.counterparty
    ? previous.counterparty === row.counterparty
    : Boolean(previous.description && previous.description === row.description.slice(0, 500))
}

function sameBookingValue(previous: BookingFacts, row: BookingFacts) {
  return previous.date === row.date && previous.amountMinor === row.amountMinor && previous.currency === row.currency
}

function isBankBooking(key: string) {
  return key.startsWith("bank:") || key.startsWith("shared:")
}

async function keyTransactions(accountId: string, rows: ProviderTransaction[], bank?: SQL, since?: string | null): Promise<KeyedTransaction[]> {
  const keys = new Map<ProviderTransaction, string>()
  if (bank) {
    const groups = Map.groupBy(rows.filter(row => row.externalId), row => row.externalId!)
    // A reference can become ambiguous even when the two purchases never appear in the same window.
    const references = [...groups.keys()]
    const stored = references.length ? await db.select({
      externalId: transaction.externalId, detailId: transaction.bankDetailId, dedupeKey: transaction.dedupeKey, date: transaction.date, amountMinor: transaction.amountMinor,
      currency: transaction.currency, description: transaction.description, counterparty: transaction.counterparty,
    }).from(transaction).where(and(
      eq(transaction.accountId, accountId),
      inArray(transaction.externalId, sql`(select value from json_each(${JSON.stringify(references)}))`),
      or(like(transaction.dedupeKey, "bank:%"), like(transaction.dedupeKey, "shared:%")),
    )) : []
    const byReference = Map.groupBy(stored, row => row.externalId)
    const updates: BatchItem<"sqlite">[] = []
    for (const [reference, group] of groups) {
      const occurrences = byReference.get(reference) ?? []
      const available = new Set(occurrences)
      type Stored = typeof occurrences[number]
      function assign(row: ProviderTransaction, previous: Stored) {
        keys.set(row, previous.dedupeKey)
        available.delete(previous)
        if (sameBookingValue(previous, row) && (bookingFacts(row) !== bookingFacts(previous)
          || (row.detailId && row.detailId !== previous.detailId))) {
          updates.push(db.update(transaction).set({
            bankDetailId: row.detailId, description: row.description.slice(0, 500), counterparty: row.counterparty || null,
          }).where(and(eq(transaction.accountId, accountId), eq(transaction.dedupeKey, previous.dedupeKey), bank)))
        }
      }

      // Reserve unchanged purchases first, independent of statement order.
      const byDetail = Map.groupBy(occurrences, item => JSON.stringify([bookingFacts(item), item.detailId]))
      for (const row of group) {
        if (!row.detailId) continue
        const previous = byDetail.get(JSON.stringify([bookingFacts(row), row.detailId]))?.pop()
        if (previous) assign(row, previous)
      }
      function reconcile(agrees: (item: Stored, row: ProviderTransaction) => boolean) {
        if (!available.size) return
        const unmatched = group.filter(row => !keys.has(row))
        for (const row of unmatched) {
          const candidates = [...available].filter(item => agrees(item, row))
          const [item] = candidates
          if (item && candidates.length === 1 && !unmatched.some(other => other !== row && agrees(item, other))) {
            assign(row, item)
          }
        }
      }
      const inWindow = (item: Stored, row: ProviderTransaction) => !since || matchesWindow(item, row, since)
      reconcile((item, row) => Boolean(item.detailId && item.detailId === row.detailId)
        && (!row.counterparty || !item.counterparty || row.counterparty === item.counterparty)
        && inWindow(item, row))
      const exact = Map.groupBy(available, bookingFacts)
      for (const row of group) {
        if (keys.has(row)) continue
        const previous = exact.get(bookingFacts(row))?.pop()
        if (previous) assign(row, previous)
      }
      reconcile((item, row) => {
        // Inside the overlap, a different day needs a matching detail id. Historical
        // corrections outside it also have to pass the proximity and merchant checks.
        if (item.date !== row.date && (item.detailId || row.detailId || !since
          || item.date >= since || row.date >= since)) return false
        if (!inWindow(item, row)) return false
        return item.counterparty && row.counterparty
          ? item.counterparty === row.counterparty
          : item.description === row.description.slice(0, 500)
      })
      if (!occurrences.length) keys.set(group[0]!, `bank:${reference}`)
      // Number identical occurrences independently for each reference.
      const others = group.filter(row => !keys.has(row))
      if (!others.length) continue
      const hashes = await dedupeKeys(others.map(row => ({ ...row, externalId: null, description: bookingFacts(row) })))
      // A corrected shared booking still has the key assigned before its revision.
      const used = new Set(occurrences.map(item => item.dedupeKey))
      others.forEach((row, index) => {
        const computed = `shared:${JSON.stringify([reference, hashes[index]])}`
        keys.set(row, used.has(computed) ? `shared:${crypto.randomUUID()}` : computed)
      })
    }
    await updateBookings(updates)
  }
  const computed = await dedupeKeys(bank ? rows.map(row => row.externalId ? row : { ...row, description: bookingFacts(row) }) : rows)
  return rows.map((row, index) => {
    const dedupeKey = row.dedupeKey ?? computed[index]!
    if (!bank) return { ...row, dedupeKey }
    if (!row.externalId) return { ...row, externalId: row.detailId, dedupeKey }
    return { ...row, dedupeKey: keys.get(row)! }
  })
}

function bookingFacts(row: BookingFacts) {
  return JSON.stringify([row.date, row.amountMinor, row.currency, row.description.slice(0, 500), row.counterparty || null])
}

// Old keys could hold either kind of bank identifier. Require matching booking facts before trusting a reused key.
function agreesWithLegacyReference(previous: BookingFacts, row: BookingFacts) {
  return sameBookingValue(previous, row) && (
    (previous.counterparty && previous.counterparty === row.counterparty) ||
    (previous.description === row.description.slice(0, 500) && (!previous.counterparty || !row.counterparty))
  )
}

function detailBookingKey(id: string | null | undefined, row: BookingFacts) {
  return id ? JSON.stringify([id, row.date, row.amountMinor, row.currency]) : null
}

/** Use corroborated legacy references and booking facts before considering a bank's reusable detail id. */
async function matchBankRows(accountId: string, rows: KeyedTransaction[], read: KeyedTransaction[], currentDelivery: SQL) {
  if (!rows.length) return rows
  const days = [...new Set(rows.map(row => row.date))]
  const missingReference = rows.some(row => !row.externalId || row.dedupeKey.startsWith("h:"))
  const stored = await db.select({
    id: transaction.id, dedupeKey: transaction.dedupeKey, date: transaction.date, amountMinor: transaction.amountMinor,
    currency: transaction.currency, description: transaction.description, counterparty: transaction.counterparty, externalId: transaction.externalId,
  }).from(transaction).where(and(
    eq(transaction.accountId, accountId),
    inArray(transaction.date, sql`(select value from json_each(${JSON.stringify(days)}))`),
    or(like(transaction.dedupeKey, "id:%"), like(transaction.dedupeKey, "h:%"),
      missingReference ? or(like(transaction.dedupeKey, "bank:%"), like(transaction.dedupeKey, "shared:%")) : undefined),
  ))
  if (!stored.length) return rows

  // A row returned under its own key has already answered for that occurrence in this read.
  const readKeys = new Set(read.map(row => row.dedupeKey))
  const available = new Map(stored.filter(row => !readKeys.has(row.dedupeKey)).map(row => [row.dedupeKey, row]))
  // Only reference-free rows may consume an established booking under a different key.
  const established = new Map<string, number>()
  for (const [key, previous] of available) {
    if (!key.startsWith("bank:") && !key.startsWith("shared:")) continue
    const facts = bookingFacts(previous)
    established.set(facts, (established.get(facts) ?? 0) + 1)
    available.delete(key)
  }
  const updates: BatchItem<"sqlite">[] = []
  const claim = (previous: typeof stored[number], row: KeyedTransaction) => {
    available.delete(previous.dedupeKey)
    updates.push(db.update(transaction).set({
      bankDetailId: row.detailId,
      importKey: previous.dedupeKey.startsWith("h:") ? sql`coalesce(${transaction.importKey}, ${previous.dedupeKey})` : undefined,
      externalId: row.externalId ?? null, dedupeKey: row.dedupeKey,
      description: row.description.slice(0, 500), counterparty: row.counterparty || null,
    }).where(and(
      eq(transaction.id, previous.id), eq(transaction.dedupeKey, previous.dedupeKey), currentDelivery,
    )))
  }
  const unmatched: KeyedTransaction[] = []
  for (const row of rows) {
    if (row.dedupeKey.startsWith("h:")) {
      const facts = bookingFacts(row)
      const remaining = established.get(facts) ?? 0
      if (remaining) {
        established.set(facts, remaining - 1)
        continue
      }
    }
    const previous = row.dedupeKey.startsWith("bank:") ? available.get(`id:${row.externalId}`) : undefined
    if (!previous || !agreesWithLegacyReference(previous, row)) {
      unmatched.push(row)
      continue
    }
    claim(previous, row)
  }

  const priorByFacts = Map.groupBy(available.values(), bookingFacts)
  const unmatchedByFacts: KeyedTransaction[] = []
  for (const [facts, incoming] of Map.groupBy(unmatched, bookingFacts)) {
    const prior = priorByFacts.get(facts) ?? []
    // Consume each occurrence once so later windows cannot reuse it for another reference.
    const matched = Math.min(prior.length, incoming.length)
    for (let i = 0; i < matched; i++) claim(prior[i]!, incoming[i]!)
    unmatchedByFacts.push(...incoming.slice(matched))
  }

  const priorByDetail = Map.groupBy(available.values(), row => detailBookingKey(row.externalId, row))
  const insert: KeyedTransaction[] = []
  for (const [detail, incoming] of Map.groupBy(unmatchedByFacts, row => detailBookingKey(row.detailId, row))) {
    const prior = detail ? priorByDetail.get(detail) : undefined
    const [row] = incoming
    const previous = prior?.[0]
    if (incoming.length === 1 && prior?.length === 1 && previous && row
      && (!previous.counterparty || !row.counterparty || previous.counterparty === row.counterparty)) {
      claim(previous, row)
    } else {
      insert.push(...incoming)
    }
  }
  await updateBookings(updates)
  return insert
}

async function updateBookings(updates: BatchItem<"sqlite">[]) {
  for (let start = 0; start < updates.length; start += INSERT_BATCH_ROWS) {
    const [first, ...rest] = updates.slice(start, start + INSERT_BATCH_ROWS)
    if (first) await db.batch([first, ...rest])
  }
}

/**
 * Inserts the rows this account doesn't have yet (by dedupe key) with categories from the rules, and returns how many were
 * new. A row the provider calls a transfer gets `transferCategoryId` when no rule matches; an excluding rule excludes
 * it. Existing rows keep people's edits. Refresh processor settlements and a bank's revisions to identified bookings.
 */
export async function insertTransactions(
  account: Pick<AccountRow, "id" | "householdId">,
  rows: ProviderTransaction[],
  rules: Rule[],
  transferCategoryId?: string,
  writer?: { who: Member; agent?: Agent },
  delivery?: { current: SQL; bank: boolean; since?: string | null },
) {
  const currentDelivery = delivery?.current
  const bank = delivery?.bank ?? false
  const valid = rows.filter((row) => isDate(row.date) && Number.isSafeInteger(row.amountMinor))
  const keyed = await keyTransactions(account.id, valid, bank ? currentDelivery : undefined, delivery?.since)
  // The same key twice in one batch (a bank repeating an id) would abort the whole insert otherwise.
  const unique = [...new Map(keyed.map((row) => [row.dedupeKey, row] as const)).values()]
  const { missing, revised } = writer ? { missing: unique, revised: [] } : await changedTransactions(account.id, unique, bank)
  const fresh = delivery?.bank ? await matchBankRows(account.id, missing, unique, delivery.current) : missing
  const pending = [...fresh, ...revised]
  // Imports pass one JSON parameter per statement. Bound the text and activity payloads separately.
  const chunkSize = writer ? 250 : TRANSACTION_CHUNK
  const batchSize = writer ? 1000 : INSERT_BATCH_ROWS
  let added = 0
  for (let batchStart = 0; batchStart < pending.length; batchStart += batchSize) {
    const batchRows = pending.slice(batchStart, batchStart + batchSize)
    const statements = []
    const insertResultIndices: number[] = []
    for (let index = 0; index < batchRows.length; index += chunkSize) {
      const values = batchRows.slice(index, index + chunkSize).map((row) => {
        const ruled = ruleActions(rules, row)
        const categoryId = ruled.categoryId ?? (row.transfer ? transferCategoryId : undefined)
        return {
          id: crypto.randomUUID(),
          householdId: account.householdId,
          accountId: account.id,
          // Undefined, not null: drizzle writes a literal NULL instead of binding a parameter.
          externalId: row.externalId || undefined,
          bankDetailId: row.detailId,
          dedupeKey: row.dedupeKey,
          date: row.date,
          amountMinor: row.amountMinor,
          payment: row.payment,
          status: settlementStatus(row.payment),
          currency: row.currency,
          description: row.description.slice(0, 500),
          counterparty: row.counterparty || undefined,
          categoryId: categoryId ?? undefined,
          categorySource: categoryId ? ("rule" as const) : undefined,
          excluded: ruled.exclude || undefined,
          excludeSource: ruled.exclude ? ("rule" as const) : undefined,
        }
      })
      insertResultIndices.push(statements.length)
      if (!writer && !currentDelivery) {
        statements.push(
          db.insert(transaction).values(values)
            .onConflictDoNothing({ target: [transaction.accountId, transaction.dedupeKey] })
            .returning({ dedupeKey: transaction.dedupeKey }),
        )
        continue
      }
      statements.push(db.all<{ dedupeKey: string }>(sql`
        insert into ${transaction} (id, household_id, account_id, external_id, bank_detail_id, dedupe_key, date, amount_minor,
          payment, status, currency, description, counterparty, category_id, category_source, excluded, exclude_source)
        select value ->> 'id', ${account.householdId}, ${account.id}, value ->> 'externalId', value ->> 'bankDetailId', value ->> 'dedupeKey',
          value ->> 'date', value ->> 'amountMinor', value ->> 'payment', value ->> 'status', value ->> 'currency',
          value ->> 'description', value ->> 'counterparty', value ->> 'categoryId', value ->> 'categorySource',
          coalesce(value ->> 'excluded', 0), value ->> 'excludeSource'
        from json_each(${JSON.stringify(values)}) where ${currentDelivery ?? sql`true`}
          ${writer ? sql`and not exists (
            select 1 from ${transaction} where ${transaction.accountId} = ${account.id}
              and ${transaction.importKey} = (value ->> 'dedupeKey')
          )` : undefined}
        on conflict(account_id, dedupe_key) do nothing returning dedupe_key as dedupeKey
      `))
      if (!writer) continue
      // Only the fresh ids that survived deduplication exist when the next statement in the batch runs.
      statements.push(
        db.insert(transactionActivity).select(sql`
          select null, t.id, ${writer.who.userId}, e.value
          from json_each(${JSON.stringify(values.map((row) => transactionEvent(writer.who, "imported", row.id, writer.agent)))}) e
          join ${transaction} t on t.id = json_extract(e.value, '$.subject')
        `),
      )
    }
    const [firstStmt, ...restStmts] = statements
    if (!firstStmt) continue
    const results = await db.batch([firstStmt, ...restStmts])
    const newKeys = new Set<string>()
    for (const resultIndex of insertResultIndices) {
      const inserted = results[resultIndex] as Array<{ dedupeKey: string }>
      added += inserted.length
      for (const row of inserted) newKeys.add(row.dedupeKey)
    }
    const updates = batchRows.flatMap((row) => {
      if (newKeys.has(row.dedupeKey)) return []
      const booking = bank && isBankBooking(row.dedupeKey) ? {
        date: row.date, amountMinor: row.amountMinor, currency: row.currency,
        bankDetailId: row.detailId ?? null, description: row.description.slice(0, 500), counterparty: row.counterparty || null,
      } : undefined
      const settlement = row.payment && { payment: row.payment, status: settlementStatus(row.payment) }
      if (!booking && !settlement) return []
      // Existing transfers, refunds and splits depend on the booking's facts.
      const canReviseBooking = booking && and(
        isNull(transaction.transferId),
        notExists(db.select({ id: transactionReview.transactionId }).from(transactionReview).where(or(
          eq(transactionReview.reimbursementOf, transaction.id),
          and(eq(transactionReview.transactionId, transaction.id), isNotNull(transactionReview.reimbursementOf)),
        ))),
        notExists(db.select({ id: transactionSplit.transactionId }).from(transactionSplit).where(eq(transactionSplit.transactionId, transaction.id))),
      )
      return [db.update(transaction).set({ ...booking, ...settlement }).where(and(
        eq(transaction.accountId, account.id), eq(transaction.dedupeKey, row.dedupeKey), currentDelivery, canReviseBooking,
      ))]
    })
    const [firstUpdate, ...restUpdates] = updates
    if (firstUpdate) await db.batch([firstUpdate, ...restUpdates])
  }
  return added
}

/** What a holdings account held now and how it changed, in the currency its value is kept in. */
interface HoldingsHistory {
  currency: string
  holdings: ProviderHolding[]
  coins: CoinHistory
}

interface Context {
  currentDelivery: SQL
  row: typeof connection.$inferSelect
  household: { currency: string; shareNewAccounts: boolean }
  rules: Rule[]
  existing: Map<string, AccountRow>
  /** Exchanges and wallets have one account, named after the connection people named. */
  single: boolean
}

/** One provider account into the database: the account row, its holdings, balance, snapshot, and new transactions. */
async function applyAccount(context: Context, remote: ProviderAccount, checkLease: () => Promise<void>, since: string | null) {
  const { row, household, currentDelivery } = context
  const hasHoldings = remote.holdings !== undefined
  const holdings = hasHoldings ? await valueHoldings(remote.holdings!, household.currency) : []
  // A crypto account is worth its holdings in the household's currency.
  const currency = hasHoldings ? household.currency : remote.currency
  const balance = hasHoldings ? holdings.reduce((sum, entry) => sum + entry.valueMinor, 0) : remote.balanceMinor
  const now = new Date()

  // A retry can take over while pricing holdings or writing the previous account.
  await checkLease()
  const existing = context.existing.get(remote.externalId)
  let account = existing
  if (!account) {
    const values: typeof financialAccount.$inferInsert = {
      id: crypto.randomUUID(),
      householdId: row.householdId,
      ownerId: row.ownerId,
      connectionId: row.id,
      externalId: remote.externalId,
      name: context.single ? row.name : remote.name,
      institution: remote.institution ?? row.institution,
      kind: remote.kind,
      currency,
      balanceMinor: balance ?? 0,
      paymentBalance: remote.paymentBalance,
      iban: remote.iban ?? null,
      visibility: household.shareNewAccounts ? "household" : "private",
      balanceUpdatedAt: balance === undefined ? null : now,
    }
    const keys = ["id", "householdId", "ownerId", "connectionId", "externalId", "name", "institution", "kind", "currency",
      "balanceMinor", "paymentBalance", "iban", "visibility", "balanceUpdatedAt"] as const
    const insert = db.insert(financialAccount, ...keys).select(guardedRows(financialAccount, keys, [values], currentDelivery))
    const [created] = await insert.returning()
    if (!created) throw new SyncLeaseBusy()
    account = created
    context.existing.set(remote.externalId, account)
  } else {
    // Names and kinds may have been edited by hand; the provider only owns the numbers.
    const update = db
      .update(financialAccount)
      .set({
        currency,
        iban: remote.iban ?? account.iban,
        institution: account.institution ?? remote.institution ?? row.institution,
        ...(balance === undefined ? {} : { balanceMinor: balance, balanceUpdatedAt: now }),
        ...(remote.paymentBalance === undefined ? {} : { paymentBalance: remote.paymentBalance }),
      })
      .where(and(eq(financialAccount.id, account.id), currentDelivery))
      .returning({ id: financialAccount.id })
    // D1 commits the balance and today's snapshot together in one request.
    const updated = hasHoldings
      ? await update
      : (await db.batch([update, recordSnapshot(account.id, balance ?? account.balanceMinor, undefined, currentDelivery)]))[0]
    if (!updated.length) throw new SyncLeaseBusy()
  }
  if (hasHoldings) {
    await checkLease()
    await replaceHoldings(account.id, holdings, currentDelivery)
    if (remote.staking) await saveStaking(account.id, remote.staking, currentDelivery)
  }
  if (!existing || hasHoldings) {
    await checkLease()
    await recordSnapshot(account.id, balance ?? account.balanceMinor, undefined, currentDelivery)
  }
  // A broker's own daily values fill the chart's past; only days without a snapshot, so it runs every time.
  if (hasHoldings && remote.dailyValues?.length) await backfillDailyValues(account.id, currency, remote.dailyValues, currentDelivery)
  // A wallet's history, to walk back from what it holds now into a balance chart once its rows are in.
  const history: HoldingsHistory | null = hasHoldings && remote.coinHistory ? { currency, holdings: remote.holdings!, coins: remote.coinHistory } : null
  // A wallet's coin movements, valued in the account's currency. They never set its balance: the holdings do.
  const coins = hasHoldings && remote.coinTransactions?.length ? await valueCoinTransactions(remote.coinTransactions, currency) : []
  const rows = [...(remote.transactions ?? []), ...coins]
  const transfers = rows.some((entry) => entry.transfer) ? await transferCategory(row.householdId) : undefined
  return {
    accountId: account.id,
    hasHoldings,
    history,
    added: rows.length ? await insertTransactions(account, rows, context.rules, transfers, undefined, {
      current: currentDelivery, bank: row.provider === "enable_banking", since,
    }) : 0,
  }
}

/**
 * Whether a wallet's history was never read in full: it has no transactions yet (its first sync came before its chain
 * had history here, or it moved nothing worth a row), or its balance history starts after its first transaction (the
 * history was read but couldn't be valued). Its next sync then reads the whole history instead of the last few days;
 * rows dedupe on the transaction hash and snapshots only fill missing days, so reading it again changes nothing.
 */
async function walletHistoryMissing(connectionId: string, horizon: string) {
  const accounts = db.select({ id: financialAccount.id }).from(financialAccount).where(eq(financialAccount.connectionId, connectionId))
  const [rows] = await db.select({ first: min(transaction.date) }).from(transaction).where(inArray(transaction.accountId, accounts))
  if (!rows?.first) return true
  const [snapshots] = await db.select({ first: min(balanceSnapshot.date) }).from(balanceSnapshot).where(inArray(balanceSnapshot.accountId, accounts))
  return !snapshots?.first || snapshots.first > (rows.first > horizon ? rows.first : horizon)
}

/** When the last sync that read everything started, and whether that was after the connection was last linked. */
async function lastCompleteRun(connectionId: string) {
  const [runs] = await db
    .select({
      at: sql<number | null>`max(case when ${syncRun.status} = 'succeeded' and ${syncRun.error} is null then ${syncRun.startedAt} end)`,
      linkedAt: sql<number | null>`max(case when ${syncRun.trigger} = 'link' then ${syncRun.startedAt} end)`,
    })
    .from(syncRun)
    .where(eq(syncRun.connectionId, connectionId))
  return runs?.at ? { at: runs.at, sinceLink: runs.at >= (runs.linkedAt ?? 0) } : null
}

const retryable = (error: unknown) => !(error instanceof ProviderError) || error.code === "unavailable"

/**
 * One account that didn't sync. `detail` names it and says why in the provider's words: it goes only to the sync run,
 * which only the connection's owner reads, and they own every account it feeds. The connection's `lastError`, which
 * members who share one of its accounts read, and the logs get the stable `code` and the account's id instead.
 */
interface AccountFailure {
  /** Null for an account this connection hasn't stored yet. */
  accountId: string | null
  /** The message code (server/utils/error-codes.ts, server/providers/types.ts `providerMessageCode`). */
  code: string
  detail: string
  /** A bug here rather than the provider's answer. */
  internal: boolean
}

/** Every account of a run failed. Not a provider's answer about the connection, so the Queue retries it. */
class AccountsFailed extends Error {
  readonly failures: AccountFailure[]
  constructor(failures: AccountFailure[]) {
    super(failures.map((failure) => failure.detail).join(" "))
    this.failures = failures
    this.name = "AccountsFailed"
  }

  /** The failures' code when they share one, else the generic one. */
  get code() {
    const codes = new Set(this.failures.map((failure) => failure.code))
    return codes.size === 1 ? [...codes][0]! : "providerUnavailable"
  }
}

/** What the logs may say about failed accounts: ids and codes, never names or a provider's text. */
const loggable = (failures: AccountFailure[]) => failures.map(({ accountId, code }) => ({ accountId, code }))

/**
 * Runs one connection: fetch from the provider, write accounts, holdings, balances, and new transactions, then record
 * the run. Failures land in `sync_run` (in detail, for the owner) and the connection's `lastError` (a stable code and its
 * copy, for everyone who shares one of its accounts); only transient ones (a bank or network down) are rethrown, so a
 * Queue retries them while an expired consent waits for its owner.
 *
 * Each run is one wide event (`action: "sync"`), whether a request, the Queue, or the daily Schedule started it: the
 * connection, provider, trigger, accounts, rows added, duration, and the failure's codes and account ids.
 *
 * `queuedRunId` is the run the Queue's dispatch already saved (server/dispatch/queue.ts). `swept` means the daily run
 * just checked the household's whole window for transfers, so this sync only checks near the days it fetches.
 */
export async function syncConnection(connectionId: string, trigger: SyncTrigger, queuedRunId?: string, swept = false) {
  const log = createLogger({ action: "sync", sync: { connectionId, trigger } })
  // Scheduled and manual syncs share one fetch. Linking needs to fetch the new credentials.
  const [leaseError, lease] = trigger !== "link"
    ? await useLeases().acquire(syncLeaseKey(connectionId), { ttl: queuedRunId ? QUEUE_LEASE_TTL : 10 * 60, owner: queuedRunId })
    : []
  try {
    if (leaseError) throw leaseError
    if (lease === null) {
      log.set({ sync: { skipped: "syncing" } })
      if (queuedRunId) {
        // Observe the waiting row first. Another copy can resume it while the holder lookup is in flight.
        const waiting = await currentAttempt(queuedRunId)
        const [error, holder] = await useLeases().get(syncLeaseKey(connectionId))
        if (error) throw error
        // A crashed Worker leaves its lease behind. Acknowledging here would lose its only retry.
        if (!holder || holder.owner === queuedRunId) throw new SyncLeaseBusy()
        await dropQueuedRun(waiting)
      }
      return { added: 0, error: null }
    }
    return await runSync(connectionId, trigger, log, swept, queuedRunId, lease)
  } catch (error) {
    log.set({ sync: { retry: true } })
    throw error
  } finally {
    await lease?.release()
    log.emit()
  }
}

// Cover the full Cloudflare Queue consumer wall time, including a stalled bank request.
// https://developers.cloudflare.com/queues/platform/limits/
const QUEUE_LEASE_TTL = 15 * 60

export class SyncLeaseBusy extends Error {
  readonly delay = `${QUEUE_LEASE_TTL}s` as const

  constructor() {
    super("The delivery could not confirm ownership of the sync lease.")
  }
}

/** The lease a scheduled or manual sync holds. `useLeases().get()` on it tells whether one runs now. */
export const syncLeaseKey = (connectionId: string) => `sync:${connectionId}`

/** The Queue keeps the original id across retries. A failed attempt stays in history. */
async function currentAttempt(id: string) {
  while (true) {
    const [run] = await db.select({ status: syncRun.status, startedAt: syncRun.startedAt }).from(syncRun).where(eq(syncRun.id, id))
    if (run?.status !== "failed") return { id, status: run?.status, startedAt: run?.startedAt }
    id += ":retry"
  }
}

/** A sync that turns out to have nothing to do leaves no unfinished run behind. */
async function dropQueuedRun({ id, status, startedAt }: Awaited<ReturnType<typeof currentAttempt>>) {
  if (status !== "running" || !startedAt) return
  await db.delete(syncRun).where(and(eq(syncRun.id, id), eq(syncRun.status, "running"), eq(syncRun.startedAt, startedAt)))
}

async function resumeRun(id: string) {
  const [run] = await db
    .update(syncRun)
    // Even two deliveries in the same millisecond must have different start times.
    .set({ startedAt: sql`max(${syncRun.startedAt} + 1, ${Date.now()})` })
    .where(and(eq(syncRun.id, id), eq(syncRun.status, "running")))
    .returning({ id: syncRun.id, startedAt: syncRun.startedAt })
  return run ?? null
}

// Use the same SQLite clock that issued the lease. A write can reach D1 after the last ownership check.
const leaseValid = (lease: Lease) => sql`(julianday('now') - 2440587.5) * 86400000 < ${lease.expiresAt.getTime()}`

/** Starts the run the dispatch saved, or a new one for inline syncs and retries. */
async function startRun(connectionId: string, trigger: SyncTrigger, queuedId: string | undefined, inlineLease?: Lease) {
  let retryId: string | undefined
  if (queuedId) {
    const resumed = await resumeRun(queuedId)
    if (resumed) return resumed
    if (trigger !== "link") {
      const attempt = await currentAttempt(queuedId)
      // Dispatch always persists the first attempt. Its absence means another delivery discarded this request.
      if (attempt.id === queuedId || attempt.status === "succeeded") return null
      if (attempt.status === "running") return resumeRun(attempt.id)
      retryId = attempt.id
    }
  }
  if (inlineLease) {
    // Replace only the previous inline holder. Queued requests and links have independent runs.
    // Check the deadline in SQLite in case even starting this batch outlived the lease.
    const id = `inline:${crypto.randomUUID()}`
    const startedAt = new Date()
    const keys = ["id", "connectionId", "trigger", "status", "startedAt"] as const
    const values = { id, connectionId, trigger, status: "running" as const, startedAt }
    const valid = leaseValid(inlineLease)
    const insert = db.insert(syncRun, ...keys).select(guardedRows(syncRun, keys, [values], valid)).returning({ id: syncRun.id })
    const [, inserted] = await db.batch([
      db.delete(syncRun).where(and(eq(syncRun.connectionId, connectionId), like(syncRun.id, "inline:%"), eq(syncRun.status, "running"), valid)),
      insert,
    ])
    return inserted.length ? { id, startedAt } : null
  }
  const id = retryId ?? crypto.randomUUID()
  const startedAt = new Date()
  await db.insert(syncRun).values({ id, connectionId, trigger, status: "running", startedAt })
  return { id, startedAt }
}

async function runSync(connectionId: string, trigger: SyncTrigger, log: RequestLogger, swept: boolean, queuedRunId?: string, lease?: Lease) {
  const [row] = await db.select().from(connection).where(eq(connection.id, connectionId)).limit(1)
  // Deleted meanwhile, still waiting for its bank, or removed: nothing to do.
  if (!row || row.provider === "manual" || row.status === "pending" || row.status === "revoked") {
    log.set({ sync: { skipped: row ? row.status : "missing" } })
    if (queuedRunId) await dropQueuedRun(await currentAttempt(queuedRunId))
    return { added: 0, error: null }
  }
  log.set({ householdId: row.householdId, sync: { provider: row.provider, initial: trigger === "link" || !row.lastSyncedAt } })

  const inlineLease = queuedRunId ? undefined : lease
  const leaseId = queuedRunId ? lease?.id : undefined
  const run = await startRun(connectionId, trigger, queuedRunId, inlineLease)
  if (!run) {
    log.set({ sync: { skipped: "duplicate" } })
    return { added: 0, error: null }
  }
  const { id: runId, startedAt } = run
  // The lease lookup can race a redelivery. Commit both updates together only while this
  // delivery still owns the running row. A lost commit response must never undo success.
  // Separate queued requests own different rows, so the old row alone cannot fence a late write.
  const valid = queuedRunId && lease ? leaseValid(lease) : undefined
  const running = and(eq(syncRun.id, runId), sql`${syncRun.status} = 'running'`, eq(syncRun.startedAt, startedAt))
  const ownsRun = exists(db.select({ id: syncRun.id }).from(syncRun).where(and(running, valid)))
  // A reconnect replaces the sealed credentials on the same connection id. The lease alone
  // cannot tell whether the provider answered for the link the person still has.
  const sameLink = and(
    eq(connection.householdId, row.householdId),
    sql`${connection.credentials} is ${row.credentials}`,
    // Keep the entire guard to six binds so a 90-row category update fits D1's limit.
    sql`${connection.status} in ('active', 'error', 'expired')`,
  )
  const linkedConnection = and(eq(connection.id, connectionId), sameLink)
  const link = db.select({ id: connection.id }).from(connection).where(linkedConnection)
  const current = and(ownsRun, exists(link))!
  async function discardObsoleteDelivery() {
    const [linked] = await db.select({ id: connection.id }).from(connection).where(and(linkedConnection, inlineLease ? ownsRun : undefined))
    if (linked) return false
    // A redelivery may already be using the replacement credentials and the same run id.
    await db.delete(syncRun).where(running)
    log.set({ sync: { skipped: inlineLease ? "obsolete" : "connectionChanged" } })
    return true
  }
  async function finish(connectionChanges: Partial<typeof connection.$inferInsert>, outcome: Partial<typeof syncRun.$inferInsert>) {
    const update = db.update(connection).set(connectionChanges).where(and(eq(connection.id, connectionId), ownsRun))
    const complete = db.update(syncRun).set({ ...outcome, finishedAt: new Date() }).where(and(running, valid)).returning({ id: syncRun.id })
    // Drop an obsolete attempt before a successful sync can rotate its own credentials.
    const [, , completed] = await db.batch([db.delete(syncRun).where(and(running, notExists(link))), update, complete])
    if (valid && !completed.length) await checkLease()
  }

  // A redelivery of this same run gets a different lease. Check before applying the response
  // and again before publishing the outcome, since account writes can also outlive ownership.
  async function checkLease() {
    if (!leaseId) return
    const [error, holder] = await useLeases().get(syncLeaseKey(connectionId))
    if (error || holder?.id !== leaseId) throw new SyncLeaseBusy()
  }

  const started = Date.now()
  try {
    const credentials = await unseal<unknown>(row.credentials).catch(() => {
      throw new ProviderError("expired", "Couldn't read this connection's saved credentials. Reconnect it. If you run this server, check whether FINANCE_ENCRYPTION_KEY changed.")
    })
    if (!credentials) throw new ProviderError("expired", "This connection has no credentials. Reconnect it.")
    // Bank links made before the digest kept the raw session id in `externalId`; replace it with the digest.
    if (row.provider === "enable_banking") await replaceRawSessionId(row, credentials as EnableBankingCredentials, sameLink)
    const initial = trigger === "link" || !row.lastSyncedAt
    // A wallet reads its whole history (up to the crypto package's page caps) until it has it; then the last few days.
    const wallet = (WALLET_PROVIDERS as readonly string[]).includes(row.provider)
    const firstSince = dayString(started - 365 * DAY)
    const bank = row.provider === "enable_banking"
    // The connection's date moves on when only some of it was read. Its error stays until a sync reads everything, so
    // after one, look up when that last happened: a wallet's history is read from there.
    const retry = (wallet || bank) && !initial && row.lastError !== null
    const complete = retry ? await lastCompleteRun(row.id) : null
    const since =
      wallet && ((retry && !complete) || (await walletHistoryMissing(row.id, firstSince)))
        ? null
        : initial
          ? firstSince
          : dayString(Math.min(row.lastSyncedAt!.getTime(), (wallet && complete?.at) || Infinity) - 10 * DAY)
    const provider = providerFor(row.provider, { enableBanking: bankConfig() })
    const pendingPaymentIds = row.provider === "stripe"
      ? (await db.select({ externalId: transaction.externalId, date: transaction.date })
          .from(transaction)
          .innerJoin(financialAccount, eq(financialAccount.id, transaction.accountId))
          .where(and(eq(financialAccount.connectionId, row.id), eq(transaction.status, "pending"))))
          .flatMap((entry) => entry.externalId ? [{ id: entry.externalId, date: entry.date }] : [])
      : undefined
    const paymentCurrencies = row.provider === "stripe"
      ? (await db.select({ currency: financialAccount.currency }).from(financialAccount).where(eq(financialAccount.connectionId, row.id)))
          .map((entry) => entry.currency)
      : undefined
    // A bank account that fails keeps its own date while the ones beside it move the connection's on: the day of its last
    // snapshot, which every good read writes, or none when it was never saved. A missing account is one its owner deleted
    // when a sync has read every account since the bank was last linked.
    const bankRetry = bank && retry
    const before = leaseId || bankRetry
      ? await db.select({
          externalId: financialAccount.externalId,
          lastRead: bankRetry
            ? sql<string | null>`(select max(${balanceSnapshot.date}) from ${balanceSnapshot} where ${balanceSnapshot.accountId} = ${financialAccount.id})`
            : sql<null>`null`,
        }).from(financialAccount).where(eq(financialAccount.connectionId, connectionId))
      : []
    const previousIds = new Set(before.map(account => account.externalId))
    const neverRead = (externalId: string) => bankRetry && !complete?.sinceLink && !previousIds.has(externalId)
    const lastReads = new Map(before.map((account) => [account.externalId, account.lastRead]))
    const accountSince = (externalId: string) => {
      if (neverRead(externalId)) return firstSince
      const lastRead = lastReads.get(externalId)
      if (!since || !lastRead) return since
      const missed = addDays(lastRead, -10)
      return missed > since ? since : missed < firstSince ? firstSince : missed
    }
    const result = await provider(credentials, { since, accountSince, initial, pendingPaymentIds, paymentCurrencies })
    if (await discardObsoleteDelivery()) return { added: 0, error: null }
    log.set({ sync: { runId, since, fetchMs: Date.now() - started, accounts: result.accounts.length } })

    const [settings] = await db.select().from(householdSettings).where(eq(householdSettings.householdId, row.householdId)).limit(1)
    const existingRows = await db.select().from(financialAccount).where(eq(financialAccount.connectionId, row.id))
    const context: Context = {
      currentDelivery: current,
      row,
      household: { currency: settings?.currency ?? "EUR", shareNewAccounts: settings?.shareNewAccounts ?? true },
      rules: await householdRules(row.householdId),
      existing: new Map(existingRows.filter((account) => account.externalId).map((account) => [account.externalId!, account] as const)),
      single: row.provider !== "enable_banking" && row.provider !== "stripe" && result.accounts.length === 1,
    }

    let added = 0
    const touched: string[] = []
    // Accounts whose balance is the transactions' sum; a holdings account's past value depends on past prices instead.
    const backfill: string[] = []
    const histories: Array<{ accountId: string; history: HoldingsHistory }> = []
    const failures: AccountFailure[] = []
    const failed = (remote: ProviderAccount, message: string, code: string, internal = false) =>
      failures.push({ accountId: context.existing.get(remote.externalId)?.id ?? null, code, detail: `${remote.name}: ${message}`, internal })
    // Each account on its own: one failing never loses what the others brought.
    for (const remote of result.accounts) {
      // A later sync can rediscover a deleted account. This in-flight response must not recreate it.
      if (leaseId && previousIds.has(remote.externalId) && !context.existing.has(remote.externalId)) continue
      if (remote.error) {
        failed(remote, remote.error, errorCode(remote.error))
        continue
      }
      try {
        const outcome = await applyAccount(context, remote, checkLease, accountSince(remote.externalId))
        added += outcome.added
        touched.push(outcome.accountId)
        if ((initial || neverRead(remote.externalId)) && !outcome.hasHoldings) backfill.push(outcome.accountId)
        if (outcome.history) histories.push({ accountId: outcome.accountId, history: outcome.history })
      } catch (error) {
        if (error instanceof SyncLeaseBusy) throw error
        failed(remote, errorMessage(error), providerMessageCode(error), !(error instanceof ProviderError))
      }
    }
    const historyError = result.accounts.find((account) => account.historyError)?.historyError
    log.set({ sync: { added, touched: touched.length, failedAccounts: failures.length } })
    if (!touched.length && failures.length) throw new AccountsFailed(failures)

    // Transfers first: a move between two accounts often arrives with the second account's sync.
    const step = (name: string, run: () => Promise<unknown>) =>
      run().catch((error) => {
        if (error instanceof SyncLeaseBusy) throw error
        log.warn(`${name} failed`, { sync: { failedStep: name, stepError: errorMessage(error) } })
      })
    // After the daily check of the whole household, only the days the provider answered for can hold something new. Not
    // just new rows: a retry gets the same days again, so it also pairs what an attempt that died here had saved.
    const dates = result.accounts
      .flatMap((account) => [...(account.transactions ?? []), ...(account.coinTransactions ?? [])].map((entry) => entry.date))
      .filter(isDate)
      .sort()
    const detectAll = () => detectTransfers(row.householdId, context.currentDelivery)
    if (touched.length && !swept) await step("Transfer detection", detectAll)
    else if (touched.length && dates.length)
      // The connections after this one won't look at everything again, so a dropped check gets its second try here.
      await step("Transfer detection", () =>
        detectTransfers(row.householdId, context.currentDelivery, { from: dates[0]!, to: dates.at(-1)! }).catch(detectAll))
    // AI after rules and transfers, for what they left uncategorized; recurring detection then sees its categories. Never
    // hidden rows, nor a private account's through the household's key (`AiRows` in ai-categorize.ts).
    if (touched.length)
      await step("AI categories", () => categorizeWithAi(row.householdId, { accounts: inArray(financialAccount.id, touched) }, {
        limit: SYNC_LIMIT,
        log,
        delivery: { current, checkLease },
      }))
    if (touched.length) await step("Recurring detection", () => detectRecurring(row.householdId, touched, context.currentDelivery))
    // An account's first read brings a year of history: give it a balance chart from it.
    for (const accountId of backfill) await step("Snapshot backfill", () => backfillSnapshots(accountId, undefined, context.currentDelivery))
    // A wallet's past value from what it held each day; it fills only days without a snapshot, so it runs every time.
    for (const { accountId, history } of histories)
      await step("Holdings history", async () => {
        const written = await backfillHoldingSnapshots(accountId, history.currency, history.holdings, history.coins, context.currentDelivery)
        if (written) log.set({ sync: { historyDays: written } })
      })

    await checkLease()
    const partial = failures.length
      ? `Couldn't sync ${failures.length} of ${result.accounts.length} accounts. ${failures.map((failure) => failure.detail).join(" ")}`.slice(0, 500)
      : null
    if (partial) log.warn("Some accounts failed", { sync: { failures: loggable(failures) } })
    const missed = partial ?? (historyError ? errorMessage(historyError).slice(0, 500) : null)
    const missedCode = partial ? "providerPartial" : historyError ? providerMessageCode(historyError) : null
    await finish(
      {
        status: "active",
        lastSyncedAt: new Date(),
        lastError: missedCode && (await englishError(missedCode)),
        lastErrorCode: missedCode,
        ...(result.consentExpiresAt === undefined ? {} : { consentExpiresAt: result.consentExpiresAt }),
        ...(result.credentials === undefined ? {} : { credentials: await seal(result.credentials) }),
      },
      { status: "succeeded", added, error: missed, errorCode: missedCode },
    )
    log.set({ sync: { status: "succeeded" } })
    return { added, error: missed }
  } catch (error) {
    if (await discardObsoleteDelivery()) return { added: 0, error: null }
    if (error instanceof SyncLeaseBusy) throw error
    await checkLease()
    // The provider's words (and failed accounts' names) for the run, which only the owner reads; the stable code's copy
    // for the connection, which members who share one of its accounts read (`AccountFailure`).
    const message = errorMessage(error).slice(0, 500)
    const messageCode = error instanceof AccountsFailed ? error.code : providerMessageCode(error)
    const expired = error instanceof ProviderError && error.code === "expired"
    const code = error instanceof ProviderError ? error.code : error instanceof AccountsFailed ? "accounts" : "internal"
    // A provider's answer (an expired consent, a revoked key, a bank that's down) is a warning: the run records it for
    // the owner. Anything else is a bug to look at. Never the provider's text or an account's name.
    if (error instanceof ProviderError) log.warn("Sync failed", { sync: { status: "failed", code, messageCode } })
    else if (error instanceof AccountsFailed) {
      const context = { sync: { status: "failed", code, messageCode, failures: loggable(error.failures) } }
      if (error.failures.some((failure) => failure.internal)) log.error(new Error("Every account failed"), context)
      else log.warn("Every account failed", context)
    } else log.error(error instanceof Error ? error : new Error(message), { sync: { status: "failed", code } })
    await finish(
      { status: expired ? "expired" : "error", lastError: await englishError(messageCode), lastErrorCode: messageCode },
      { status: "failed", error: message, errorCode: messageCode },
    )
    if (retryable(error)) throw error
    return { added: 0, error: message }
  }
}

async function replaceRawSessionId(row: typeof connection.$inferSelect, credentials: EnableBankingCredentials, sameLink?: SQL) {
  if (!credentials.sessionId) return
  const digest = await sessionDigest(credentials.sessionId)
  if (row.externalId !== digest) await db.update(connection).set({ externalId: digest }).where(and(eq(connection.id, row.id), sameLink))
}

/**
 * Accounts by provider id, then IBAN and currency: after a reconnect a bank hands out new ids, and the history should
 * stay. Currency matters because some banks (Revolut) put every currency account behind one IBAN.
 */
export async function matchReconnectedAccounts(connectionId: string, accounts: Array<{ uid: string; iban: string | null; currency: string }>) {
  const existing = await db.select().from(financialAccount).where(eq(financialAccount.connectionId, connectionId))
  const uids = new Set(accounts.map((account) => account.uid))
  const claimed = new Set(existing.filter((row) => row.externalId && uids.has(row.externalId)).map((row) => row.id))
  for (const account of accounts) {
    if (existing.some((row) => row.externalId === account.uid) || !account.iban) continue
    const normalized = account.iban.replace(/\s+/g, "").toUpperCase()
    const match = existing.find(
      (row) => !claimed.has(row.id) && row.iban?.replace(/\s+/g, "").toUpperCase() === normalized && row.currency === account.currency,
    )
    if (!match) continue
    claimed.add(match.id)
    await db
      .update(financialAccount)
      .set({ externalId: account.uid })
      .where(and(eq(financialAccount.id, match.id), eq(financialAccount.connectionId, connectionId)))
  }
}
