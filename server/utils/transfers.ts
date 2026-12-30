import { and, count, eq, exists, gte, inArray, isNull, lte, notExists, or, sql, type SQL } from "drizzle-orm"
import { db } from "vite-hub/database"
import { category, financialAccount, householdSettings, transaction, user as users } from "../databases/default"
import { householdCurrency } from "./accounts"
import { writeBatches } from "./batch"
import { addDays, daysBetween, todayIso } from "./dates"
import { converterTo } from "./fx"
import { bookingMatches } from "./transaction-booking"
import { looksLikeTransfer, PAIR_DAYS, pairTransfers } from "./transfers-core"

/** Far enough back to cover a first sync's year of history. */
const WINDOW_DAYS = 400
const windowStart = () => addDays(todayIso(), -WINDOW_DAYS)

function transferEligible(since = windowStart()) {
  return and(
    eq(transaction.excluded, false),
    eq(transaction.categoryLocked, false),
    isNull(transaction.transferId),
    gte(transaction.date, since),
  )
}

/** An empty household still needs its transfer category restored if someone deleted it. */
export function transferHouseholds() {
  const householdId = householdSettings.householdId
  const eligible = db.select({ id: transaction.id }).from(transaction)
    .where(and(eq(transaction.householdId, householdId), transferEligible()))
  const transfers = db.select({ id: category.id }).from(category)
    .where(and(eq(category.householdId, householdId), eq(category.kind, "transfer")))
  return db.select({ householdId }).from(householdSettings).where(or(exists(eligible), notExists(transfers)))
}

/** The household's transfer category, created when someone deleted it. */
export async function transferCategory(householdId: string) {
  const rows = await db
    .select({ id: category.id, name: category.name })
    .from(category)
    .where(and(eq(category.householdId, householdId), eq(category.kind, "transfer")))
  const found = rows.find((row) => row.name === "Transfers") ?? rows[0]
  if (found) return found.id
  const id = crypto.randomUUID()
  await db
    .insert(category)
    .values({ id, householdId, name: "Transfers", kind: "transfer", icon: "i-lucide-arrow-left-right", color: "neutral" })
  return id
}

/** The household's rows between two dates that may still become transfers, and the pairs among them. */
async function findPairs(householdId: string, transfers: string, from: string, to?: string) {
  const rows = await db
    .select({
      id: transaction.id,
      accountId: transaction.accountId,
      ownerId: financialAccount.ownerId,
      ownerName: users.name,
      visibility: financialAccount.visibility,
      hidden: transaction.hidden,
      date: transaction.date,
      amountMinor: transaction.amountMinor,
      currency: transaction.currency,
      description: transaction.description,
      counterparty: transaction.counterparty,
      categoryId: transaction.categoryId,
    })
    .from(transaction)
    .innerJoin(financialAccount, eq(financialAccount.id, transaction.accountId))
    .innerJoin(users, eq(users.id, financialAccount.ownerId))
    .where(and(eq(transaction.householdId, householdId), transferEligible(from), to ? lte(transaction.date, to) : undefined))

  // A hidden row pairs like a private account's: only with its owner's own accounts, so no one else's row turns into
  // a transfer because of it.
  const candidates = rows
    .filter((row) => row.amountMinor !== 0)
    .map((row) => ({ ...row, private: row.visibility === "private" || row.hidden, transfer: row.categoryId === transfers }))
  const mixed = candidates.some((row) => row.currency !== candidates[0]!.currency)
  const toBase = mixed ? await converterTo(await householdCurrency(householdId)) : (minor: number) => minor
  return { candidates, pairs: pairTransfers(candidates, toBase) }
}

/**
 * Marks moves between the household's own accounts as transfers, so they leave spending, income, budgets, and the
 * forecast: an outflow and the inflow it became on another account share a `transferId`, and rows that say they are
 * such a move (a currency exchange, a top-up, a broker deposit) get the transfer category on their own. Rows someone
 * categorized by hand are never touched. Runs after every sync and import; safe to run again.
 *
 * `added` is the first and last date of rows just imported, or synced after the nightly run's check: only days close
 * enough to pair with them are read, and more while a pair sits next to unread days, whose rows may be the better match.
 * The nightly run, and any other sync, covers the whole window.
 */
export async function detectTransfers(householdId: string, currentDelivery?: SQL, added?: { from: string; to: string }) {
  const transfers = await transferCategory(householdId)
  const start = windowStart()
  // Reading most of the window and then the rest would cost more than reading it once.
  const near = added && daysBetween(added.from, added.to) <= WINDOW_DAYS / 2 ? added : undefined
  let found: Awaited<ReturnType<typeof findPairs>>
  let settled: boolean
  let margin = PAIR_DAYS
  do {
    const before = near && addDays(near.from, -margin)
    const from = before && before > start ? before : start
    const to = near && near.to < todayIso() ? addDays(near.to, margin) : undefined
    found = await findPairs(householdId, transfers, from, to)
    const first = from > start ? addDays(from, PAIR_DAYS) : from
    const last = to && addDays(to, -PAIR_DAYS)
    settled = found.pairs.every((pair) => [pair.out, pair.in].every((row) => row.date >= first && (!last || row.date <= last)))
    margin *= 8
  } while (!settled)
  const { candidates, pairs } = found
  const writes = pairs.map((pair) => {
    const unchanged = db.select({ count: count() }).from(transaction)
      .where(and(transferEligible(start), or(bookingMatches(pair.out), bookingMatches(pair.in))))
    return db
      .update(transaction)
      .set({ transferId: crypto.randomUUID(), categoryId: transfers, categorySource: "rule" })
      .where(and(inArray(transaction.id, [pair.out.id, pair.in.id]), sql`(${unchanged}) = 2`, currentDelivery))
  })
  const paired = new Set(pairs.flatMap((pair) => [pair.out.id, pair.in.id]))
  const marked = candidates.filter((row) => !paired.has(row.id) && row.categoryId !== transfers && looksLikeTransfer(row))
  for (let index = 0; index < marked.length; index += 90)
    writes.push(
      db
        .update(transaction)
        .set({ categoryId: transfers, categorySource: "rule" })
        .where(and(inArray(transaction.id, marked.slice(index, index + 90).map((row) => row.id)), currentDelivery)),
    )
  await writeBatches(writes)
  return { paired: pairs.length, marked: marked.length }
}

/** Unlinks a pair when someone says one side isn't a transfer; the other side keeps its category until they change it. */
export async function unpairTransfer(transferId: string) {
  await db.update(transaction).set({ transferId: null }).where(eq(transaction.transferId, transferId))
}
