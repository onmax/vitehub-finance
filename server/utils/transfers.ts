import { and, eq, exists, gte, inArray, isNull, lte, notExists, or, type SQL } from "drizzle-orm"
import { db } from "vite-hub/database"
import { category, financialAccount, householdSettings, transaction, user as users } from "../databases/default"
import { householdCurrency } from "./accounts"
import { writeBatches } from "./batch"
import { addDays, todayIso } from "./dates"
import { converterTo } from "./fx"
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

/**
 * Marks moves between the household's own accounts as transfers, so they leave spending, income, budgets, and the
 * forecast: an outflow and the inflow it became on another account share a `transferId`, and rows that say they are
 * such a move (a currency exchange, a top-up, a broker deposit) get the transfer category on their own. Rows someone
 * categorized by hand are never touched. Runs after every sync and import; safe to run again.
 *
 * `added` is the first and last date of rows just imported: only those can form new pairs, so rows too far from them to
 * pair are not read. The nightly run still covers the whole window.
 */
export async function detectTransfers(householdId: string, currentDelivery?: SQL, added?: { from: string; to: string }) {
  const start = windowStart()
  const near = added && addDays(added.from, -PAIR_DAYS)
  const eligible = and(
    transferEligible(near && near > start ? near : start),
    added && added.to < todayIso() ? lte(transaction.date, addDays(added.to, PAIR_DAYS)) : undefined,
  )
  const transfers = await transferCategory(householdId)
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
    .where(and(eq(transaction.householdId, householdId), eligible))
  if (!rows.length) return { paired: 0, marked: 0 }

  // A hidden row pairs like a private account's: only with its owner's own accounts, so no one else's row turns into
  // a transfer because of it.
  const candidates = rows
    .filter((row) => row.amountMinor !== 0)
    .map((row) => ({ ...row, private: row.visibility === "private" || row.hidden, transfer: row.categoryId === transfers }))
  const mixed = candidates.some((row) => row.currency !== candidates[0]!.currency)
  const toBase = mixed ? await converterTo(await householdCurrency(householdId)) : (minor: number) => minor
  const pairs = pairTransfers(candidates, toBase)
  const writes = pairs.map((pair) =>
    db
      .update(transaction)
      .set({ transferId: crypto.randomUUID(), categoryId: transfers, categorySource: "rule" })
      .where(and(inArray(transaction.id, [pair.out.id, pair.in.id]), currentDelivery)),
  )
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
