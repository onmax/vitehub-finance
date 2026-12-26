import { and, eq, isNull, type SQL } from "drizzle-orm"
import { db } from "vite-hub/database"
import { financialAccount, holding } from "../databases/default"
import type { ProviderHolding } from "../providers/types"
import { METALS, valueHoldings } from "./prices"
import { guardedRows } from "./batch"
import { recordSnapshot } from "./snapshots"

// D1 binds at most 100 parameters per statement: a holding binds 7.
const HOLDING_CHUNK = 12

/** Swaps what an account holds for `holdings`, priced. */
export async function replaceHoldings(accountId: string, holdings: Array<ProviderHolding & { priceMinor: number | null; valueMinor: number }>, guard?: SQL) {
  const values = holdings.map((entry) => ({
    id: crypto.randomUUID(),
    accountId,
    symbol: entry.symbol.toUpperCase(),
    name: entry.name ?? undefined,
    quantity: entry.quantity,
    priceMinor: entry.priceMinor ?? undefined,
    valueMinor: entry.valueMinor,
  }))
  const keys = ["id", "accountId", "symbol", "name", "quantity", "priceMinor", "valueMinor"] as const
  const inserts = []
  for (let index = 0; index < values.length; index += HOLDING_CHUNK) {
    const chunk = values.slice(index, index + HOLDING_CHUNK)
    const insert = guard
      ? db.insert(holding, ...keys).select(guardedRows(holding, keys, chunk, guard))
      : db.insert(holding).values(chunk)
    inserts.push(insert.onConflictDoNothing())
  }
  // D1 runs a batch in one transaction, so a failed insert leaves the previous holdings intact.
  await db.batch([db.delete(holding).where(and(eq(holding.accountId, accountId), guard)), ...inserts])
}

const priced = <H extends { symbol: string; quantity: number }>(holdings: H[], currency: string) =>
  valueHoldings(
    holdings.filter((entry) => entry.quantity > 0).map((entry) => ({ ...entry, name: METALS[entry.symbol.toUpperCase()] ?? null })),
    currency,
  )

async function saveManual(accountId: string, holdings: Awaited<ReturnType<typeof priced>>) {
  await replaceHoldings(accountId, holdings)
  const balanceMinor = holdings.reduce((sum, entry) => sum + entry.valueMinor, 0)
  await db.update(financialAccount).set({ balanceMinor, balanceUpdatedAt: new Date() }).where(eq(financialAccount.id, accountId))
  await recordSnapshot(accountId, balanceMinor)
  return balanceMinor
}

/**
 * What a manual account holds, for assets no provider reports (silver bought in Revolut's app): the quantities its owner
 * types, at today's prices, and its balance as their sum. Zero quantities drop out. Returns the new balance.
 */
export async function setManualHoldings(account: { id: string; currency: string }, holdings: Array<{ symbol: string; quantity: number }>) {
  return saveManual(account.id, await priced(holdings, account.currency))
}

/**
 * Every manual account with holdings, at this morning's prices. An account with a holding nobody could price keeps
 * yesterday's value rather than dropping it to zero.
 */
export async function revalueManualHoldings() {
  const rows = await db
    .select({ accountId: holding.accountId, currency: financialAccount.currency, symbol: holding.symbol, quantity: holding.quantity })
    .from(holding)
    .innerJoin(financialAccount, eq(financialAccount.id, holding.accountId))
    .where(isNull(financialAccount.connectionId))
  const accounts = Map.groupBy(rows, (row) => row.accountId)
  // Keep different symbol sets separate so one missing price only affects accounts that need it.
  const groups = Map.groupBy(accounts.values(), (holdings) =>
    JSON.stringify([holdings[0]!.currency, holdings.map((entry) => entry.symbol).sort()]),
  )
  let revalued = 0
  for (const group of groups.values()) {
    const holdings = group.flat()
    const currency = holdings[0]!.currency
    let today = await priced(holdings, currency)
    // Give a dropped request one more chance only when another account would have asked again.
    if (group.length > 1 && today.some((entry) => entry.priceMinor === null))
      today = await priced(holdings, currency)
    if (today.some((entry) => entry.priceMinor === null)) continue
    for (const [id, entries] of Map.groupBy(today, (entry) => entry.accountId)) {
      await saveManual(id, entries)
      revalued++
    }
  }
  return revalued
}
