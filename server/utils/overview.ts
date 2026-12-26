import { and, asc, eq, inArray, lte, or } from "drizzle-orm"
import { db } from "vite-hub/database"
import type { ConnectionSummary, Overview } from "#shared/api"
import { category, connection, financialAccount, stakingPosition, user as users } from "../databases/default"
import { visibleAccounts, type Scope } from "./access"
import { balanceHistory, baseCurrency, selectAccounts, type Converter } from "./accounts"
import { bankLogos } from "./bank-logos"
import { summaryColumns, toConnectionSummary } from "./connections"
import { addDays, eachDay, monthEnd, monthLabel, monthOf, monthStart, shiftMonth, todayIso } from "./dates"
import type { Member } from "./identity"
import { listRecurringRows } from "./recurring"
import { stakingView } from "./staking"
import { netWorthSeries } from "./series"
import { cashFlow, cashFlowSeries, searchTransactions, spendingByCategory } from "./transactions"

const UNCATEGORIZED = { categoryId: null, name: "Uncategorized", icon: "i-lucide-circle-help", color: "neutral" }
const SOON = 14 * 24 * 60 * 60 * 1000

export async function overview(who: Member, scope: Scope): Promise<Overview> {
  const today = todayIso()
  const month = monthOf(today)
  const previous = shiftMonth(month, -1)
  const previousThrough = `${previous}-${String(Math.min(Number(today.slice(8)), Number(monthEnd(previous).slice(8)))).padStart(2, "0")}`
  const soon = addDays(today, 14)

  const [recentPage, attention, core] = await Promise.all([
    searchTransactions(who, { scope, limit: 8 }, { totals: false }),
    needsAttention(who, scope),
    Promise.all([baseCurrency(who), selectAccounts(who, scope, eq(financialAccount.archived, false))]).then(async ([{ currency, convert }, accounts]) => {
      const counted = accounts.filter((row) => row.account.includeInNetWorth)
      const netWorthMinor = counted.reduce((sum, row) => sum + convert(row.account.balanceMinor, row.account.currency), 0)
      const accountById = new Map(accounts.map((row) => [row.account.id, row.account]))

      // Staking on the accounts in view: what's staked and the rewards identified (without another member's hidden ones), in
      // the household's currency at today's price. Both are already inside net worth; this only says how much of it is staked.
      const stakingPromise = accounts.length
        ? db
            .select({ accountId: stakingPosition.accountId })
            .from(stakingPosition)
            .where(inArray(stakingPosition.accountId, accounts.map((row) => row.account.id)))
            .then((staked) =>
              Promise.all(
                staked.map(async ({ accountId }) => {
                  const account = accountById.get(accountId)!
                  const view = await stakingView(who, account, account.currency)
                  if (!view) return null
                  const inHousehold = (minor: number | null | undefined) => (minor === null || minor === undefined ? null : convert(minor, account.currency))
                  return {
                    accountId,
                    accountName: account.name,
                    symbol: view.symbol,
                    staked: view.amounts.staked,
                    stakedValueMinor: inHousehold(view.values?.staked),
                    rewards: view.amounts.rewards,
                    validatorListed: view.validatorListed,
                  }
                }),
              ),
            )
            .then((items) => items.filter((item): item is NonNullable<typeof item> => item !== null))
        : Promise.resolve<Overview["staking"]>([])

      const [netWorthSeries, monthSeries, lastMonth, spending, recurringRows, staking] = await Promise.all([
        netWorthHistory(
          counted.map((row) => row.account),
          addDays(today, -89),
          today,
          convert,
        ),
        cashFlowSeries(who, { scope, from: monthStart(month), to: today }, convert),
        cashFlow(who, { scope, from: monthStart(previous), to: previousThrough }, convert),
        categorySpending(who, scope, month, convert),
        listRecurringRows(who, scope, convert),
        stakingPromise,
      ])

      return { currency, accounts, netWorthMinor, netWorthSeries, monthSeries, lastMonth, spending, recurringRows, staking }
    }),
  ])

  const { currency, accounts, netWorthMinor, netWorthSeries, monthSeries, lastMonth, spending, recurringRows, staking } = core
  const thisMonth = monthSeries.at(-1) ?? { inMinor: 0, outMinor: 0 }
  const upcoming = recurringRows
    .filter((row) => row.status !== "dismissed" && !row.accountArchived && row.nextDate >= today && row.nextDate <= soon)
    .sort((a, b) => a.nextDate.localeCompare(b.nextDate))
    .map((row) => row.item)

  return {
    currency,
    netWorthMinor,
    netWorthSeries,
    month: {
      month,
      label: monthLabel(month, "long"),
      series: monthSeries,
      inMinor: thisMonth.inMinor,
      outMinor: thisMonth.outMinor,
      previousInMinor: lastMonth.inMinor,
      previousOutMinor: lastMonth.outMinor,
    },
    spending,
    upcoming,
    attention,
    recent: recentPage.items,
    staking,
    accountCount: accounts.length,
  }
}

/** A month's outflows by category, largest first, in the household's currency; uncategorized as "Uncategorized". */
export async function categorySpending(who: Member, scope: Scope, month: string, convert: Converter): Promise<Overview["spending"]> {
  const [byCategory, categories] = await Promise.all([
    spendingByCategory(who, { scope, from: monthStart(month), to: monthEnd(month) }, convert),
    db.select().from(category).where(eq(category.householdId, who.householdId)),
  ])
  const known = new Map(categories.map((row) => [row.id, row]))
  return [...byCategory]
    .filter(([, amount]) => amount > 0)
    .map(([id, amountMinor]) => {
      const entry = id ? known.get(id) : undefined
      return entry
        ? { categoryId: entry.id, name: entry.name, icon: entry.icon, color: entry.color, amountMinor }
        : { ...UNCATEGORIZED, amountMinor }
    })
    .sort((a, b) => b.amountMinor - a.amountMinor)
}

/**
 * Per account, the last known balance each day in the household's currency at today's rates; then their sum, with an
 * account that appears inside the window held at its first balance before it (`netWorthSeries`).
 */
async function netWorthHistory(
  accounts: Array<{ id: string; currency: string; balanceMinor: number }>,
  from: string,
  to: string,
  convert: Converter,
) {
  const history = await balanceHistory(
    accounts.map((account) => account.id),
    from,
    to,
  )
  const dates = eachDay(from, to)
  const values = accounts.map((account) => {
    const days = new Map((history.get(account.id) ?? []).map((day) => [day.date, day.value]))
    // Today is the live balance, whether or not today's snapshot exists yet.
    return dates.map((date) => {
      const value = date === to ? account.balanceMinor : (days.get(date) ?? null)
      return value === null ? null : convert(value, account.currency)
    })
  })
  const firstKnown = dates.findIndex((_, day) => values.some((account) => account[day] !== null))
  return firstKnown === -1 ? [] : netWorthSeries(dates, values).slice(firstKnown)
}

/** Connections feeding visible accounts that failed, expired, or whose bank consent ends within 14 days. */
export async function needsAttention(who: Member, scope: Scope): Promise<ConnectionSummary[]> {
  const warning = and(
    eq(connection.householdId, who.householdId),
    or(
      inArray(connection.status, ["expired", "error"]),
      and(eq(connection.status, "active"), lte(connection.consentExpiresAt, new Date(Date.now() + SOON))),
    ),
  )
  const feeding = await db
    .select({ id: financialAccount.id, name: financialAccount.name, connectionId: connection.id })
    .from(financialAccount)
    .innerJoin(connection, eq(financialAccount.connectionId, connection.id))
    .where(and(visibleAccounts(who, scope), warning))
    .orderBy(asc(financialAccount.name))
  if (!feeding.length) return []
  const accounts = new Map<string, ConnectionSummary["accounts"]>()
  for (const { id, name, connectionId } of feeding) {
    const group = accounts.get(connectionId)
    if (group) group.push({ id, name })
    else accounts.set(connectionId, [{ id, name }])
  }
  const ids = [...accounts.keys()]
  const chunks: string[][] = []
  for (let index = 0; index < ids.length; index += 90) chunks.push(ids.slice(index, index + 90))
  const failing = (
    await Promise.all(
      chunks.map((chunk) =>
        db
          .select({ connection: summaryColumns, ownerName: users.name })
          .from(connection)
          .innerJoin(users, eq(users.id, connection.ownerId))
          .where(and(warning, inArray(connection.id, chunk))),
      ),
    )
  ).flat()
  const logoOf = failing.length
    ? await bankLogos(failing.filter(({ connection: row }) => row.provider === "enable_banking").map(({ connection: row }) => row))
    : () => null
  return Promise.all(failing.map(({ connection: row, ownerName }) => toConnectionSummary(who, row, ownerName, accounts.get(row.id) ?? [], logoOf)))
}
