import { and, asc, desc, eq, gte, inArray, lt, sql, type SQL } from "drizzle-orm"
import { db } from "vite-hub/database"
import type { AccountDetail, AccountSummary } from "#shared/api"
import { canEdit, canManage } from "#shared/access"
import { ACCOUNT_KINDS, balanceSnapshot, connection, financialAccount, holding, householdSettings, transaction, user as users } from "../databases/default"
import { visibleAccounts, visibleTransactionsByAccount, type Scope } from "./access"
import { addDays, eachDay, todayIso } from "./dates"
import { bankLogos } from "./bank-logos"
import { converterTo } from "./fx"
import type { Member } from "./identity"
import { carryForward } from "./series"
import { stakingView } from "./staking"

export type Converter = Awaited<ReturnType<typeof converterTo>>
export type AccountRow = typeof financialAccount.$inferSelect

/** The currency every total is shown in. */
export async function householdCurrency(householdId: string) {
  const [row] = await db
    .select({ currency: householdSettings.currency })
    .from(householdSettings)
    .where(eq(householdSettings.householdId, householdId))
    .limit(1)
  return row?.currency ?? "EUR"
}

/** The household's currency and a converter into it: what every total needs. */
export async function baseCurrency(who: Pick<Member, "householdId">) {
  const currency = await householdCurrency(who.householdId)
  return { currency, convert: await converterTo(currency) }
}

const accountColumns = {
  account: financialAccount,
  ownerName: users.name,
  provider: connection.provider,
  connectionStatus: connection.status,
  connectionInstitution: connection.institution,
  country: connection.country,
}

/** Visible accounts with their owner's name and connection, for any extra condition. */
export function selectAccounts(who: Pick<Member, "userId" | "householdId">, scope: Scope, where?: SQL) {
  return db
    .select(accountColumns)
    .from(financialAccount)
    .innerJoin(users, eq(users.id, financialAccount.ownerId))
    .leftJoin(connection, eq(connection.id, financialAccount.connectionId))
    .where(and(visibleAccounts(who, scope), where))
}

type Joined = Awaited<ReturnType<typeof selectAccounts>>[number]

async function accountConverter(rows: Joined[], currency: string): Promise<Converter> {
  return rows.some(({ account }) => account.currency !== currency) ? converterTo(currency) : (minor) => minor
}

/** The bank logo lookup `toSummary` takes, for the accounts in `rows`. */
const accountLogos = (rows: Joined[]) =>
  bankLogos(rows.filter((row) => row.provider === "enable_banking").map((row) => ({ institution: row.connectionInstitution, country: row.country })))

function toSummary(
  row: Joined,
  who: Pick<Member, "userId">,
  convert: Converter,
  logoOf: (bank: { institution: string | null; country: string | null }) => string | null = () => null,
): AccountSummary {
  const account = row.account
  return {
    id: account.id,
    name: account.name,
    institution: account.institution,
    logo: row.provider === "enable_banking" ? logoOf({ institution: row.connectionInstitution, country: row.country }) : null,
    kind: account.kind,
    currency: account.currency,
    balanceMinor: account.balanceMinor,
    ...(account.paymentBalance ? { paymentBalance: account.paymentBalance } : {}),
    balanceBaseMinor: convert(account.balanceMinor, account.currency),
    iban: account.iban,
    ownerId: account.ownerId,
    ownerName: row.ownerName,
    visibility: account.visibility,
    householdPermission: account.householdPermission,
    includeInNetWorth: account.includeInNetWorth,
    archived: account.archived,
    connectionId: account.connectionId,
    provider: row.provider ?? null,
    connectionStatus: row.connectionStatus ?? null,
    balanceUpdatedAt: account.balanceUpdatedAt ? account.balanceUpdatedAt.toISOString() : null,
    canEdit: canEdit(account, who.userId),
    canManage: canManage(account, who.userId),
  }
}

const kindOrder = (kind: string) => ACCOUNT_KINDS.indexOf(kind as (typeof ACCOUNT_KINDS)[number])

const sortAccounts = (a: AccountSummary, b: AccountSummary) =>
  kindOrder(a.kind) - kindOrder(b.kind) || a.name.localeCompare(b.name) || a.id.localeCompare(b.id)

export async function listAccounts(
  who: Pick<Member, "userId" | "householdId">,
  options: { scope?: Scope; archived?: boolean } = {},
): Promise<AccountSummary[]> {
  const [currency, rows] = await Promise.all([
    householdCurrency(who.householdId),
    selectAccounts(who, options.scope ?? "household", options.archived ? undefined : eq(financialAccount.archived, false)),
  ])
  const [convert, logoOf] = await Promise.all([accountConverter(rows, currency), accountLogos(rows)])
  return rows.map((row) => toSummary(row, who, convert, logoOf)).sort(sortAccounts)
}

/** One visible account as a summary, or null (callers answer 404). */
export async function accountSummary(who: Pick<Member, "userId" | "householdId">, accountId: string) {
  const [currency, [row]] = await Promise.all([
    householdCurrency(who.householdId),
    selectAccounts(who, "household", eq(financialAccount.id, accountId)).limit(1),
  ])
  if (!row) return null
  const [convert, logoOf] = await Promise.all([accountConverter([row], currency), accountLogos([row])])
  return toSummary(row, who, convert, logoOf)
}

/** Daily balances per account from `from` to `to`, carrying the last value over days without a snapshot. */
export async function balanceHistory(accountIds: string[], from: string, to = todayIso()) {
  const series = new Map<string, Array<{ date: string; value: number | null }>>()
  const dates = eachDay(from, to)
  const chunks: string[][] = []
  for (let index = 0; index < accountIds.length; index += 50) chunks.push(accountIds.slice(index, index + 50))
  const loaded = await Promise.all(
    chunks.map(async (ids) => {
      // Seek to each account's last snapshot instead of grouping its entire history.
      const opening = db
        .select({ balanceMinor: balanceSnapshot.balanceMinor })
        .from(balanceSnapshot)
        .where(and(eq(balanceSnapshot.accountId, financialAccount.id), lt(balanceSnapshot.date, from)))
        .orderBy(desc(balanceSnapshot.date))
        .limit(1)
      const [inWindow, before] = await Promise.all([
        db
          .select({ accountId: balanceSnapshot.accountId, date: balanceSnapshot.date, balanceMinor: balanceSnapshot.balanceMinor })
          .from(balanceSnapshot)
          .where(and(inArray(balanceSnapshot.accountId, ids), gte(balanceSnapshot.date, from)))
          .orderBy(asc(balanceSnapshot.date)),
        db
          .select({ accountId: financialAccount.id, balanceMinor: sql<number | null>`${opening}` })
          .from(financialAccount)
          .where(inArray(financialAccount.id, ids)),
      ])
      return { ids, inWindow, before }
    }),
  )
  for (const { ids, inWindow, before } of loaded) {
    const byAccount = new Map<string, typeof inWindow>()
    for (const row of inWindow) {
      const list = byAccount.get(row.accountId)
      if (list) list.push(row)
      else byAccount.set(row.accountId, [row])
    }
    const initial = new Map(before.map((row) => [row.accountId, row.balanceMinor]))
    for (const id of ids) series.set(id, carryForward(byAccount.get(id) ?? [], dates, initial.get(id) ?? null))
  }
  return series
}

export async function accountDetail(who: Pick<Member, "userId" | "householdId">, accountId: string): Promise<AccountDetail | null> {
  const [currency, [row]] = await Promise.all([
    householdCurrency(who.householdId),
    selectAccounts(who, "household", eq(financialAccount.id, accountId)).limit(1),
  ])
  if (!row) return null
  const today = todayIso()
  const [convert, logoOf, holdings, historyMap, staking] = await Promise.all([
    accountConverter([row], currency),
    accountLogos([row]),
    db
      .select({ symbol: holding.symbol, name: holding.name, quantity: holding.quantity, priceMinor: holding.priceMinor, valueMinor: holding.valueMinor })
      .from(holding)
      .where(eq(holding.accountId, accountId)),
    balanceHistory([accountId], addDays(today, -179), today),
    stakingView(who, row.account, row.account.currency),
  ])
  const summary = toSummary(row, who, convert, logoOf)
  holdings.sort((a, b) => b.valueMinor - a.valueMinor)
  const days = historyMap.get(accountId) ?? []
  const history = days.flatMap((day) => (day.value === null ? [] : [{ date: day.date, balanceMinor: day.value }]))
  // An account without snapshots still shows today's balance.
  if (!history.length) history.push({ date: today, balanceMinor: summary.balanceMinor })
  return { ...summary, holdings, history, staking }
}

/**
 * What an account's booked transactions add up to per day, newest first, from the latest 200 of the last 180 days that
 * the caller may see.
 */
export async function dailyChanges(who: Pick<Member, "userId" | "householdId">, accountId: string) {
  const rows = await db
    .select({ date: transaction.date, amountMinor: transaction.amountMinor, status: transaction.status, excluded: transaction.excluded })
    .from(transaction)
    .innerJoin(financialAccount, eq(financialAccount.id, transaction.accountId))
    .where(and(visibleTransactionsByAccount(who, "household"), eq(transaction.accountId, accountId), gte(transaction.date, addDays(todayIso(), -180))))
    .orderBy(desc(transaction.date), desc(transaction.id))
    .limit(200)
  const counted = rows.filter((row) => row.status === "booked" && !row.excluded)
  // One transaction says too little about the past.
  if (counted.length < 2) return []
  const byDay = new Map<string, number>()
  for (const { date, amountMinor } of counted) byDay.set(date, (byDay.get(date) ?? 0) + amountMinor)
  return Array.from(byDay, ([date, amountMinor]) => ({ date, amountMinor }))
}
