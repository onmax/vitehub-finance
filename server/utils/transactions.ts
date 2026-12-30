import { HTTPError } from "./http-error"
import { and, desc, eq, exists, gt, gte, inArray, isNotNull, isNull, lt, lte, ne, not, notExists, or, sql, type SQL, type SQLWrapper, type WithSubquery } from "drizzle-orm"
import type { BatchItem } from "drizzle-orm/batch"

import { db } from "vite-hub/database"
import { kv } from "vite-hub/kv"
import * as v from "valibot"
import type { TransactionBulkResult } from "#shared/review"
import type { Agent } from "whoacted"
import { transactionEvent } from "./transaction-author"
import { transactionActivity, transactionReview } from "../databases/default/review"
import { Minor } from "./input"
import type { Transaction, TransactionPage } from "#shared/api"
import { canEdit, canHide, canSeeTransaction } from "#shared/access"
import { category, financialAccount, member, transaction, user as users } from "../databases/default"
import { requireAccount, visibleAccounts, visibleTransactions, visibleTransactionsByAccount, visibleTransactionsById, type Scope } from "./access"
import { householdCurrency, type Converter } from "./accounts"
import { converterTo } from "./fx"
import { applyRule, ensureRule, textMatches } from "./categorize"
import { similarMatch } from "./rule-suggestions-core"
import { decodeCursor, encodeCursor } from "./cursor"
import { eachDay, isIsoDate, monthOf } from "./dates"
import type { Member } from "./identity"
import { detectRecurring } from "./recurring"
import { requireCategory } from "./rule-input"
import { unpairTransfer } from "./transfers"
import { chunks } from "./finance-lifecycle"
import { guardedRows } from "./batch"
import { bookingMatches } from "./transaction-booking"

interface TransactionFilters {
  scope?: Scope
  q?: string
  account?: string
  /** A category id, or "none" for uncategorized. */
  category?: string
  from?: string
  to?: string
  direction?: "in" | "out"
  /** Leave excluded transactions out of the page; `totals.excluded` counts them. */
  review?: "needs-review" | "assigned-to-me"
  hideExcluded?: boolean
  cursor?: string
  limit?: number
}

const DEFAULT_LIMIT = 50
const MAX_LIMIT = 200
const SMALL_HISTORY = 2048
const MAX_REVIEW_SCAN = 16_384
const SMALL_CATEGORY_PAGE = 256
const MAX_SPLIT_SCAN = 4096

const columns = {
  row: transaction,
  review: transactionReview,
  accountName: financialAccount.name,
  ownerId: financialAccount.ownerId,
  visibility: financialAccount.visibility,
  householdPermission: financialAccount.householdPermission,
  ownerName: sql<string>`${users.name}`.as("owner_name"),
}

function selection(who: Pick<Member, "userId" | "householdId">, scope: Scope, ids?: string[] | SQLWrapper) {
  return ids
    ? { account: sql`${financialAccount.id} = +${transaction.accountId}`, visible: visibleTransactionsById(who, ids, scope) }
    : { account: eq(financialAccount.id, transaction.accountId), visible: visibleTransactions(who, scope) }
}

function selectVisible({ account, visible }: ReturnType<typeof selection>, where?: SQL, ...ctes: WithSubquery[]) {
  return db
    .with(...ctes)
    .select(columns)
    .from(transaction)
    .innerJoin(financialAccount, account)
    .innerJoin(users, eq(users.id, financialAccount.ownerId))
    .leftJoin(transactionReview, eq(transactionReview.transactionId, transaction.id))
    .where(and(visible, where))
}

type Joined = Awaited<ReturnType<typeof selectVisible>>[number]

/**
 * The accounts on the other side of these rows' transfers, by transferId: only accounts the caller may see, and only
 * through a row they may see, so a hidden side never shows up as "To/From <account>" on its partner.
 */
async function transferPartners(who: Pick<Member, "userId" | "householdId">, rows: Joined[]) {
  const ids = [...new Set(rows.map((row) => row.row.transferId).filter((id): id is string => !!id))]
  const partners = new Map<string, Array<{ id: string; accountName: string }>>()
  // Keep SQLite on the transfer index even for a page with many transfer IDs.
  const batches = await Promise.all(
    chunks(ids, 90).map((chunk) =>
      db
        .select({ id: transaction.id, transferId: transaction.transferId, accountName: financialAccount.name })
        .from(transaction)
        .innerJoin(financialAccount, sql`${financialAccount.id} = +${transaction.accountId}`)
        .where(and(visibleTransactionsByAccount(who, "household"), inArray(transaction.transferId, chunk))),
    ),
  )
  for (const found of batches) for (const row of found) partners.set(row.transferId!, [...(partners.get(row.transferId!) ?? []), row])
  return (row: Joined) => {
    const other = row.row.transferId ? partners.get(row.row.transferId)?.find((entry) => entry.id !== row.row.id) : undefined
    return other?.accountName ?? null
  }
}

function toTransaction(row: Joined, who: Pick<Member, "userId" | "via">, transferWith: string | null = null, reimbursementOf: string | null = null) {
  const t = row.row
  return {
    id: t.id,
    accountId: t.accountId,
    accountName: row.accountName,
    ownerId: row.ownerId,
    ownerName: row.ownerName,
    date: t.date,
    amountMinor: t.amountMinor,
    ...(t.payment ? { payment: t.payment } : {}),
    currency: t.currency,
    description: t.description,
    counterparty: t.counterparty,
    categoryId: t.categoryId,
    categorySource: t.categorySource,
    aiGuessId: !t.categoryId && canEdit(row, who.userId) ? t.aiGuessId : null,
    note: t.note,
    status: t.status,
    excluded: t.excluded,
    hidden: t.hidden,
    transferWith,
    review: {
      reviewedAt: row.review?.reviewedAt?.toISOString() ?? null,
      reviewedBy: row.review?.reviewedBy ?? null,
      assignedTo: row.review?.assignedTo ?? null,
      splits: row.review?.splits ?? [],
      reimbursementOf,
      revision: row.review?.revision ?? "",
    },
    canEdit: canEdit(row, who.userId),
    canHide: canHide(row, who.userId) && who.via === "browser",
  } satisfies Transaction
}

/** The filters as SQL, after checking the account filter is one the caller may see. */
async function filterConditions(who: Member, filters: TransactionFilters) {
  const conditions: SQL[] = []
  if (filters.account) {
    await requireAccount(who, filters.account)
    // Keep the assignment lookup on transaction IDs even when narrowed to one account.
    conditions.push(filters.review === "assigned-to-me"
      ? sql`+${transaction.accountId} = ${filters.account}`
      : eq(transaction.accountId, filters.account))
  }
  const q = filters.q?.trim()
  if (q) {
    const pattern = `%${q.toLowerCase().replace(/[\\%_]/g, (char) => `\\${char}`)}%`
    conditions.push(or(textMatches(q), sql`lower(coalesce(${transaction.note}, '')) like ${pattern} escape '\\'`)!)
  }
  if (filters.category) {
    const categoryId = filters.category === "none" ? null : filters.category
    conditions.push(sql`exists (select 1 from json_each(coalesce((select splits from transaction_review where transaction_id = ${transaction.id}), '[null]')) split where (case when split.value is null then ${transaction.categoryId} else json_extract(split.value, '$.categoryId') end) is ${categoryId})`)
  }
  if (filters.from && !isIsoDate(filters.from)) throw new HTTPError({ status: 400, statusText: "from must be YYYY-MM-DD." })
  if (filters.to && !isIsoDate(filters.to)) throw new HTTPError({ status: 400, statusText: "to must be YYYY-MM-DD." })
  const dates = and(filters.from ? gte(transaction.date, filters.from) : undefined, filters.to ? lte(transaction.date, filters.to) : undefined)
  if (dates) conditions.push(dates)
  if (filters.direction === "in") conditions.push(gt(transaction.amountMinor, 0))
  if (filters.direction === "out") conditions.push(lt(transaction.amountMinor, 0))
  return { conditions, dates }
}

/**
 * Transactions that may match a category in a long history: their own category, or one of their splits mentions it.
 * `small.ok` is whether few enough rows have it that reading them beats scanning the household; `ids` selects nothing
 * otherwise. Queries using `ids` need `ctes` in their `with`, and still check the exact category and access.
 */
function categoryCandidates(who: Pick<Member, "userId" | "householdId">, scope: Scope, category: string, limit: number) {
  const household = sql`${transaction} where ${transaction.householdId} = ${who.householdId}`
  const own = category === "none" ? sql`${household} and ${transaction.categoryId} is null` : sql`${transaction} where ${transaction.categoryId} = ${category}`
  // Reviews saved without their account may be anyone's: read them too, unless there are many.
  const accounts = db.select({ id: financialAccount.id }).from(financialAccount).where(visibleAccounts(who, scope))
  const split = sql`${transactionReview} where ${transactionReview.splits} is not null and ${transactionReview.accountId}`
  const splits = sql`${split} in (select '' union all select id from ${accounts})`
  // D1 bills every row read: check once per query, and stop at the first answer. A big category answers soonest.
  // Read every split when there are few (`most` -1). Otherwise stop once more than `limit` of them have the category.
  const probe = db.$with("probe", { most: sql<number>`most`.as("most") }).as(sql`select case
    when exists (select 1 from ${own} limit 1 offset ${limit}) then 0
    when not exists (select 1 from ${household} limit 1 offset ${SMALL_HISTORY}) then 0
    when not exists (select 1 from ${splits} limit 1 offset ${MAX_SPLIT_SCAN}) then -1
    when exists (select 1 from ${split} = '' limit 1 offset ${MAX_SPLIT_SCAN}) then 0
    else ${limit + 1} end as most`)
  // SQLite would check `most` once per row it reads. Joining from it first reads nothing when it's 0.
  const matches = db.$with("matches", { id: sql<string>`id`.as("id") }).as(sql`select ${transactionReview.transactionId} as id
    from probe cross join ${splits} and probe.most <> 0
      and instr(${transactionReview.splits}, ${category === "none" ? "null" : category}) > 0 limit (select most from probe)`)
  const small = db.$with("small", { ok: sql<number>`ok`.as("ok") }).as(sql`select case most
    when 0 then 0 when -1 then 1 else (select count(*) from matches) < most end as ok from probe`)
  const ids = sql`select ${transaction.id} from small cross join ${own} and small.ok
    union all select matches.id from small cross join matches where small.ok`
  return { ids, ctes: [probe, matches, small] }
}

/** Subqueries that say how to read the visible transactions: by household date order, or account by account. */
function historyShape(who: Pick<Member, "userId" | "householdId">, scope: Scope, dates?: SQL) {
  const accounts = db.select({ id: financialAccount.id }).from(financialAccount)
  return {
    // A small visible history is cheaper to sort than a household scan through private
    // rows. Cap the probe so it never counts a large history just to choose an index.
    large: db.select({ id: transaction.id }).from(transaction)
      .innerJoin(financialAccount, eq(financialAccount.id, transaction.accountId))
      .where(and(visibleTransactionsByAccount(who, scope), dates)).limit(1).offset(SMALL_HISTORY),
    // With every account in scope, text search can stop at the first page in
    // household order. Check account visibility before probing any transaction rows.
    outsideScope: accounts.where(and(eq(financialAccount.householdId, who.householdId), not(visibleAccounts(who, scope)))),
    // When some accounts are out of scope, merging a few review pages avoids
    // scanning a partner's private history. Bound the number of pages to merge.
    many: db.select({ id: financialAccount.id }).from(financialAccount).where(visibleAccounts(who, scope)).limit(1).offset(8),
  }
}

/**
 * The first page of Needs review without other filters, and its totals, in one statement. With many visible accounts
 * next to private ones, a short queue would read a partner's whole history to fill the page. The totals read every
 * visible transaction anyway, so unless the newest rows fill the page, they are summed per day, which also says which
 * days fill it.
 */
async function reviewQueue(who: Member, scope: Scope, limit: number, hideExcluded: boolean) {
  const { large, outsideScope, many } = historyShape(who, scope)
  const account = eq(financialAccount.id, transaction.accountId)
  const visible = visibleTransactionsByAccount(who, scope)
  const open = isNull(transactionReview.reviewedAt)
  const shown = hideExcluded ? eq(transaction.excluded, false) : undefined
  const review = eq(transactionReview.transactionId, transaction.id)
  const newestFirst = [desc(transaction.date), desc(transaction.id)]
  const newest = sql`(select id, account_id, household_id, hidden, excluded from ${transaction}
    where ${transaction.householdId} = ${who.householdId} order by ${transaction.date} desc limit ${SMALL_HISTORY}) as "transaction"`
  // The cross join keeps SQLite reading the newest rows in order, so a busy queue stops after a page.
  const fillsPage = sql`select 1 from ${newest} cross join ${financialAccount} on ${account} left join ${transactionReview} on ${review}
    where ${and(visible, open, shown)} limit 1 offset ${limit}`
  const sparse = db.$with("sparse", { ok: sql<number>`ok`.as("ok") }).as(sql`select 1 as ok
    where ${and(exists(many), exists(outsideScope))} and not exists (${fillsPage})`)
  const shared = sql`exists (select 1 from sparse)`
  const days = db.$with("days").as(
    db.select({ date: transaction.date, ...matchSums }).from(transaction)
      .innerJoin(financialAccount, account).leftJoin(transactionReview, review)
      .where(and(shared, visible, open)).groupBy(transaction.date, transaction.currency),
  )
  const packed = (sums: SQLWrapper) => sql`(select json_group_array(json_array(currency, in_minor, out_minor, count, excluded_count)) from ${sums})`
  const sums = totalsCte(sql`select case when ${shared}
    then ${packed(sql`(select currency, sum(in_minor) as in_minor, sum(out_minor) as out_minor, sum(count) as count, sum(excluded_count) as excluded_count from days group by currency)`)}
    else ${packed(sumMatchRows({ account, visible }, open, true))} end as json`)

  // Keep a single account on its date index even with a long history.
  const household = db.select({ id: financialAccount.householdId }).from(financialAccount)
    .where(and(visibleAccounts(who, scope), or(notExists(outsideScope), exists(many)), exists(large))).limit(1).offset(1)
  // An empty totals array proves there are no open rows. Skip both page scans in that case.
  const plan = db.$with("plan", { household: sql<string | null>`household`.as("household") }).as(sql`
    select ${household} as household from sums where not ${shared} and json <> '[]'`)
  const householdId = sql`(select household from plan)`

  const ids = db.select({ id: transaction.id }).from(transaction)
  const candidates = ids.leftJoin(transactionReview, review)
    .where(and(eq(transaction.accountId, financialAccount.id), visible, open, shown)).orderBy(...newestFirst).limit(limit + 1)
  const byAccount = selection(who, scope, candidates)
  const reviewed = db.select({ id: transactionReview.transactionId }).from(transactionReview).where(and(review, isNotNull(transactionReview.reviewedAt)))
  const [byAccountPage, byDatePage] = [
    db.select({ id: transaction.id }).from(transaction).innerJoin(financialAccount, byAccount.account)
      .where(and(sql`exists (select 1 from plan where household is null)`, byAccount.visible)),
    db.select({ id: transaction.id }).from(transaction).innerJoin(financialAccount, account)
      .where(and(eq(transaction.householdId, householdId), visible, shown, notExists(reviewed))),
  ].map((page) => page.orderBy(...newestFirst).limit(limit + 1))
  const daily = hideExcluded ? sql`sum(count - excluded_count)` : sql`sum(count)`
  const newestDays = sql`(select date from (select date, matches, sum(matches) over (order by date desc) - matches as newer
    from (select date, ${daily} as matches from days group by date)) where matches > 0 and newer <= ${limit}) as newest_days`
  // The cross joins make SQLite look up each of those days in each account.
  const byDayPage = sql`(select ${transaction.id} from ${newestDays} cross join ${financialAccount} cross join ${transaction} left join ${transactionReview} on ${review}
    where ${and(account, sql`${transaction.date} = newest_days.date`, visible, open, shown)} order by ${transaction.date} desc, ${transaction.id} desc limit ${limit + 1})`
  const page = sql`
    select id from ${byDayPage}
    union all select id from ${byAccountPage} union all select id from ${byDatePage}`

  return pageWithTotals(page, sums, limit, sparse, days, sums, plan)
}

/**
 * A later page of Needs review without other filters or totals. Reading the household by date stops early when open
 * rows are close together, but a short queue would walk a partner's whole private history. So look at the next rows:
 * when they don't fill the page and the visible accounts have less history left than that walk would likely read,
 * read those accounts instead.
 */
function laterReviewPage(who: Member, scope: Scope, limit: number, date: string, after: SQL | undefined, hideExcluded: boolean) {
  const account = eq(financialAccount.id, transaction.accountId)
  const visible = visibleTransactionsByAccount(who, scope)
  const review = eq(transactionReview.transactionId, transaction.id)
  // The unary plus keeps SQLite from indexing all the next rows before it reads the first one.
  const open = and(visible, isNull(transactionReview.reviewedAt), hideExcluded ? sql`+${transaction.excluded} = 0` : undefined)
  const newestFirst = sql`order by ${transaction.date} desc, ${transaction.id} desc limit ${limit + 1}`
  const next = sql`(select id, account_id, household_id, hidden, excluded from ${transaction}
    where ${and(eq(transaction.householdId, who.householdId), after)} order by ${transaction.date} desc limit ${SMALL_HISTORY}) as "transaction"`
  // The cross joins keep SQLite reading in the written order. Without private accounts there is nothing to skip.
  const near = db.$with("near", { found: sql<number>`found`.as("found") }).as(sql`select case when ${notExists(historyShape(who, scope).outsideScope)} then ${limit + 1}
    else (select count(*) from (select 1 from ${next} cross join ${financialAccount} on ${account} left join ${transactionReview} on ${review}
      where ${open} limit ${limit + 1})) end as found`)
  // Hidden rows count too: the account index alone answers this.
  const plan = db.$with("plan", { household: sql<string | null>`household`.as("household") }).as(sql`select case when found > ${limit}
    or exists (select 1 from ${financialAccount} cross join ${transaction} on ${account} where ${and(visibleAccounts(who, scope), lte(transaction.date, date))}
      limit 1 offset (select cast(min(${MAX_REVIEW_SCAN}, ${SMALL_HISTORY * (limit + 1)} / max(found, 1)) as integer) from near)) then ${who.householdId} end as household from near`)
  // Each account stops after a page of its own, so a long queue behind a run of private rows isn't read to its end.
  // SQLite has no lateral join; json_each lets the outer sort use those dates without reading the rows again.
  const newestOfAccount = sql`select json_group_array(date || id) from (select ${transaction.date}, ${transaction.id} from ${transaction}
    left join ${transactionReview} on ${review} where ${and(account, open, after)} ${newestFirst})`
  const ids = sql`(select id from (select ${transaction.id} from ${transaction} cross join ${financialAccount} on ${account} left join ${transactionReview} on ${review}
      where ${and(sql`${transaction.householdId} = (select household from plan)`, open, after)} ${newestFirst})
    union all select id from (select substr(value, 11) as id from plan cross join ${financialAccount} cross join json_each((${newestOfAccount}))
      where ${and(sql`plan.household is null`, visibleAccounts(who, scope))} order by value desc limit ${limit + 1}))`
  return selectVisible(selection(who, scope, ids), undefined, near, plan)
}

function totalsCte(query: SQL) {
  return db.$with("sums", { json: sql<string>`json`.as("json") }).as(query)
}

async function pageWithTotals(ids: SQL, sums: ReturnType<typeof totalsCte>, limit: number, ...ctes: WithSubquery[]) {
  const page = db.$with("page", { id: sql<string>`id`.as("id") }).as(ids)

  // Totals come first so an empty page still has them.
  const rows = await db.with(...ctes, page)
    .select({ ...columns, sums: sums.json })
    .from(sums)
    .leftJoin(page, sql`true`)
    .leftJoin(transaction, eq(transaction.id, page.id))
    .leftJoin(financialAccount, sql`${financialAccount.id} = +${transaction.accountId}`)
    .leftJoin(users, eq(users.id, financialAccount.ownerId))
    .leftJoin(transactionReview, eq(transactionReview.transactionId, transaction.id))
    .orderBy(desc(transaction.date), desc(transaction.id))
    .limit(limit + 1)
  const totals = JSON.parse(rows[0]!.sums) as [string, number, number, number, number][]
  return {
    rows: rows.filter((row): row is typeof row & Joined => row.row !== null),
    matchRows: totals.map(([currency, inMinor, outMinor, count, excluded]) => ({ currency, inMinor, outMinor, count, excluded })),
  }
}

/** One page of matching transactions, newest first, plus totals over every match. */
export async function searchTransactions(
  who: Member,
  filters: TransactionFilters,
  options: { totals?: boolean } = {},
): Promise<TransactionPage> {
  const scope = filters.scope ?? "household"
  const limit = Math.min(MAX_LIMIT, Math.max(1, Math.floor(filters.limit ?? DEFAULT_LIMIT) || DEFAULT_LIMIT))
  const { conditions, dates } = await filterConditions(who, filters)
  const cursor = decodeCursor(filters.cursor)
  const after = cursor
    ? and(lte(transaction.date, cursor.date), or(lt(transaction.date, cursor.date), and(eq(transaction.date, cursor.date), lt(transaction.id, cursor.id))))
    : undefined
  const shown = filters.hideExcluded ? eq(transaction.excluded, false) : undefined
  // Start with the assignee index instead of probing reviews for every transaction in the household.
  const assigned = filters.review === "assigned-to-me"
    ? db.select({ id: transactionReview.transactionId }).from(transactionReview)
        .where(and(eq(transactionReview.assignedTo, who.userId), isNull(transactionReview.reviewedAt)))
    : undefined
  const source = selection(who, scope, assigned)
  // Account scans can check the one review per transaction with a left join.
  // Household scans reject reviewed rows before joining accounts and owners.
  const needsReview = filters.review === "needs-review"
  const reviewed = needsReview
    ? db.select({ id: transactionReview.transactionId }).from(transactionReview)
        .where(and(eq(transactionReview.transactionId, transaction.id), isNotNull(transactionReview.reviewedAt)))
    : undefined
  const where = and(...conditions, shown, after, reviewed && notExists(reviewed))
  const accountMatches = and(...conditions, needsReview ? isNull(transactionReview.reviewedAt) : undefined)
  const totalsSource = assigned ? source : { account: source.account, visible: visibleTransactionsByAccount(who, scope) }
  const textSearch = !filters.account && !filters.review && filters.q?.trim()
  // An account, a date range, text, or a review filter already narrows the scan.
  const category = filters.account || filters.review || filters.q?.trim() || dates ? undefined : filters.category
  const rowsQuery = () => {
    if (category) {
      const { ids, ctes } = categoryCandidates(who, scope, category, SMALL_CATEGORY_PAGE)
      const household = sql`(select ${who.householdId} from small where not ok)`
      const newest = db.select({ id: transaction.id }).from(transaction).innerJoin(financialAccount, source.account)
        .where(and(eq(transaction.householdId, household), totalsSource.visible, where))
        .orderBy(desc(transaction.date), desc(transaction.id)).limit(limit + 1)
      return selectVisible(selection(who, scope, sql`(${ids} union all select id from ${newest})`), where, ...ctes)
    }
    if (needsReview && cursor && options.totals === false && !conditions.length)
      return laterReviewPage(who, scope, limit, cursor.date, after, !!filters.hideExcluded)
    if (filters.account || !(textSearch || (needsReview && options.totals !== false))) return selectVisible(source, where)
    const { large, outsideScope, many } = historyShape(who, scope, textSearch ? dates : undefined)
    // Check accounts first so SQLite can skip the size probe, which may walk
    // many hidden rows before finding enough visible transactions.
    const useHousehold = needsReview
      ? and(or(notExists(outsideScope), exists(many)), exists(large))
      : !cursor?.manyMatches ? or(notExists(outsideScope), exists(large)) : undefined
    // Keep a single account on its date index even with a long history.
    const second = db.select({ id: financialAccount.householdId }).from(financialAccount)
      .where(visibleAccounts(who, scope)).limit(1).offset(1).as("second")
    // The outer limit keeps SQLite from inlining this check into both branches. Only a second account needs it.
    const plan = db.$with("household").as(db.select().from(second).where(useHousehold).limit(1))
    const household = db.select().from(plan)
    const ids = db.select({ id: transaction.id }).from(transaction)
    const candidates = (needsReview ? ids.leftJoin(transactionReview, eq(transactionReview.transactionId, transaction.id)) : ids)
      .where(and(eq(transaction.accountId, financialAccount.id), totalsSource.visible, accountMatches, shown, after))
      .orderBy(desc(transaction.date), desc(transaction.id)).limit(limit + 1)
    return selectVisible(selection(who, scope, candidates), notExists(household), plan)
      .unionAll(selectVisible(totalsSource, and(eq(transaction.householdId, household), where)))
  }
  // Drizzle strips table qualifiers from compound ordering. Both joined tables and transactions have IDs.
  const ordered = () => rowsQuery().orderBy(sql`"transaction"."date" desc, "transaction"."id" desc`)
  // Totals already count every visible match. A zero limit skips the second scan entirely,
  // and a short page can stop as soon as it finds the last match.
  function textPage() {
    const matches = sumMatchRows(totalsSource, accountMatches, false)
    const count = filters.hideExcluded ? sql`count - excluded_count` : sql`count`
    const sums = totalsCte(sql`select json_group_array(json_array(currency, in_minor, out_minor, count, excluded_count)) as json,
      min(${limit + 1}, coalesce(sum(${count}), 0)) as size from ${matches}`)
    return pageWithTotals(sql`select id from ${ordered()} limit (select size from sums)`, sums, limit, sums)
  }
  const queue = needsReview && !after && !conditions.length && options.totals !== false
    ? reviewQueue(who, scope, limit, !!filters.hideExcluded)
    : textSearch && !after && options.totals !== false ? textPage() : undefined
  const rowsPromise = queue?.then(({ rows }) => rows) ?? ordered().limit(limit + 1)
  const totalsQuery = () => {
    if (!category) return sumMatchRows(totalsSource, accountMatches, needsReview)
    const { ids, ctes } = categoryCandidates(who, scope, category, SMALL_HISTORY)
    return sumMatchRows(selection(who, scope, sql`(${ids})`), accountMatches, false, ...ctes)
      .unionAll(sumMatchRows(totalsSource, and(sql`not (select ok from small)`, accountMatches), false))
  }
  const totalsPromise =
    options.totals !== false
      ? Promise.all([householdCurrency(who.householdId), queue?.then(({ matchRows }) => matchRows) ?? totalsQuery()]).then(async ([currency, matchRows]) => {
          const needsRates = matchRows.some((row) => row.currency !== currency && (row.inMinor > 0 || row.outMinor > 0))
          const convert: Converter = needsRates ? await converterTo(currency) : (minor) => minor
          const sums = sumMatchesFromRows(matchRows, convert)
          return filters.hideExcluded ? { ...sums, count: sums.count - sums.excluded } : { ...sums, excluded: 0 }
        })
      : Promise.resolve({ inMinor: 0, outMinor: 0, count: 0, excluded: 0 })

  const [rows, totals] = await Promise.all([rowsPromise, totalsPromise])
  const page = rows.slice(0, limit)
  const last = page.at(-1)
  // A large match count already proves the visible history is large. Carry only
  // a plan hint across pages without totals. Both plans recheck visibility.
  const manyMatches = !!textSearch && (options.totals === false ? cursor?.manyMatches : totals.count > SMALL_HISTORY)
  const nextCursor = rows.length > limit && last ? encodeCursor({ date: last.row.date, id: last.row.id, manyMatches }) : null

  const [partner, linked] = await Promise.all([transferPartners(who, page), visibleReimbursements(who, page)])
  return { items: page.map((row) => toTransaction(row, who, partner(row), linked.get(row.row.id) ?? null)), nextCursor, totals }
}

const matchSums = {
  currency: transaction.currency,
  inMinor: sql<number>`coalesce(sum(case when ${transaction.excluded} = 0 and ${transaction.amountMinor} > 0 then ${transaction.amountMinor} else 0 end), 0)`.as("in_minor"),
  outMinor: sql<number>`coalesce(sum(case when ${transaction.excluded} = 0 and ${transaction.amountMinor} < 0 then -${transaction.amountMinor} else 0 end), 0)`.as("out_minor"),
  count: sql<number>`count(*)`.as("count"),
  excluded: sql<number>`coalesce(sum(case when ${transaction.excluded} = 1 then 1 else 0 end), 0)`.as("excluded_count"),
}

/**
 * In and out (positive) over the matches, without excluded rows; `count` counts every match the caller may see, and
 * `excluded` the excluded ones among them.
 */
function sumMatchRows({ account, visible }: ReturnType<typeof selection>, where: SQL | undefined, needsReview: boolean, ...ctes: WithSubquery[]) {
  const sums = db
    .with(...ctes)
    .select(matchSums)
    .from(transaction)
    .innerJoin(financialAccount, account)
  return (needsReview ? sums.leftJoin(transactionReview, eq(transactionReview.transactionId, transaction.id)) : sums)
    .where(and(visible, where))
    .groupBy(transaction.currency)
}

function sumMatchesFromRows(rows: Awaited<ReturnType<typeof sumMatchRows>>, convert: Converter) {
  return rows.reduce(
    (sum, row) => ({
      inMinor: sum.inMinor + convert(Number(row.inMinor), row.currency),
      outMinor: sum.outMinor + convert(Number(row.outMinor), row.currency),
      count: sum.count + Number(row.count),
      excluded: sum.excluded + Number(row.excluded),
    }),
    { inMinor: 0, outMinor: 0, count: 0, excluded: 0 },
  )
}

export async function getTransaction(who: Member, id: string, scope: Scope = "household") {
  const [row] = await selectVisible(selection(who, scope, [id])).limit(1)
  if (!row) return null
  const [partner, linked] = await Promise.all([transferPartners(who, [row]), visibleReimbursements(who, [row])])
  return toTransaction(row, who, partner(row), linked.get(id) ?? null)
}

function activityWrite(who: Member, transactionId: string, action: "edited" | "undone", agent?: Agent, guard?: SQL) {
  const row = { transactionId, userId: who.userId, event: transactionEvent(who, action, transactionId, agent) }
  if (!guard) return db.insert(transactionActivity).values(row)
  const keys = ["transactionId", "userId", "event"] as const
  return db.insert(transactionActivity, ...keys).select(guardedRows(transactionActivity, keys, [row], guard))
}

export const TransactionChangeSchema = v.object({
  categoryId: v.optional(v.nullable(v.string())),
  note: v.optional(v.nullable(v.pipe(v.string(), v.maxLength(1000)))),
  excluded: v.optional(v.boolean()),
  hidden: v.optional(v.boolean()),
  applyToSimilar: v.optional(v.boolean()),
  reviewed: v.optional(v.boolean()),
  assignedTo: v.optional(v.nullable(v.string())),
  splits: v.optional(v.nullable(v.pipe(v.array(v.object({ categoryId: v.nullable(v.string()), amountMinor: Minor })), v.minLength(2), v.maxLength(20)))),
  reimbursementOf: v.optional(v.nullable(v.string())),
})
export type TransactionChange = v.InferOutput<typeof TransactionChangeSchema>

/**
 * Categorize, annotate, or exclude one transaction on an account the caller may edit. A category picked by hand locks
 * it against rules; `applyToSimilar` also saves a rule and gives the category to similar uncategorized transactions.
 * Hiding it from the household (`hidden`) is the account owner's call, made in the browser: agents and API keys act
 * for the person but never decide who sees what. Someone else's hidden transaction is a 404, like a private account's.
 */
export async function updateTransaction(who: Member, id: string, change: TransactionChange, agent?: Agent) {
  const [row] = await db
    .select()
    .from(transaction)
    .where(and(eq(transaction.id, id), eq(transaction.householdId, who.householdId)))
    .limit(1)
  const notFound = new HTTPError({ status: 404, statusText: "No such transaction." })
  if (!row) throw notFound
  const account = await requireAccount(who, row.accountId).catch(() => {
    throw notFound
  })
  if (!canSeeTransaction(account, row, who.userId)) throw notFound
  if (!canEdit(account, who.userId)) throw new HTTPError({ status: 403, statusText: "You can view this account but not edit it." })
  if (change.hidden !== undefined && (!canHide(account, who.userId) || who.via !== "browser"))
    throw new HTTPError({ status: 403, statusText: "Only the account's owner can hide its transactions, from the browser." })
  await requireCategory(who.householdId, change.categoryId ?? null)
  const [review] = await db.select().from(transactionReview).where(eq(transactionReview.transactionId, id)).limit(1)
  const refundOriginal = await validateReviewChange(who, row, account, review, change)
  if (refundOriginal) change = { ...change, categoryId: refundOriginal.categoryId }
  const set: Partial<typeof transaction.$inferInsert> = {}
  if (change.categoryId !== undefined)
    Object.assign(set, { categoryId: change.categoryId, categoryLocked: true, categorySource: change.categoryId ? "manual" : null, aiGuessId: null })
  if (change.splits !== undefined) Object.assign(set, { categoryLocked: true, categorySource: "manual", aiGuessId: null })
  if (change.note !== undefined) set.note = change.note?.trim() || null
  // A person's call either way: rules stop excluding (or showing) it.
  if (change.excluded !== undefined) Object.assign(set, { excluded: change.excluded, excludeSource: "manual" })
  if (change.hidden !== undefined) set.hidden = change.hidden
  const nextReview = reviewValues(who, row, review, change)
  const guard = and(
    change.splits || refundOriginal ? exists(db.select({ id: transaction.id }).from(transaction)
      .where(and(bookingMatches(row), isNull(transaction.transferId)))) : undefined,
    refundOriginal ? exists(db.select({ id: transaction.id }).from(transaction).where(bookingMatches(refundOriginal))) : undefined,
  )
  const reviewKeys = ["transactionId", "accountId", "reviewedAt", "reviewedBy", "assignedTo", "splits", "reimbursementOf", "revision"] as const
  const reviewWrite = (guard
    ? db.insert(transactionReview, ...reviewKeys).select(guardedRows(transactionReview, reviewKeys, [nextReview], guard))
    : db.insert(transactionReview).values(nextReview))
    .onConflictDoUpdate({ target: transactionReview.transactionId, set: nextReview })
    .returning()
  const writes: Array<BatchItem<"sqlite">> = [activityWrite(who, id, "edited", agent, guard)]
  const originals = new Set<string>()
  if (change.reimbursementOf !== undefined) {
    if (change.reimbursementOf) originals.add(change.reimbursementOf)
    if (review?.reimbursementOf) {
      const [previous] = await selectVisible(selection(who, "household", [review.reimbursementOf])).limit(1)
      const current: Joined = { row, review: review ?? null, accountName: account.name, ownerName: "", ownerId: account.ownerId, visibility: account.visibility, householdPermission: account.householdPermission }
      if (previous && activeRefund(previous, current)) originals.add(previous.row.id)
    }
  }
  for (const transactionId of originals) {
    const revision = crypto.randomUUID()
    const values = { transactionId, revision }
    const keys = ["transactionId", "revision"] as const
    writes.push((guard
      ? db.insert(transactionReview, ...keys).select(guardedRows(transactionReview, keys, [values], guard))
      : db.insert(transactionReview).values(values))
      .onConflictDoUpdate({ target: transactionReview.transactionId, set: { revision } }))
  }
  const updated = Object.keys(set).length ? [db.update(transaction).set(set).where(and(eq(transaction.id, id), guard))] : []
  const [saved] = await db.batch([reviewWrite, ...writes, ...updated])
  if (!saved.length) throw new HTTPError({ status: 409, statusText: "The booking changed. Refresh before trying again." })
  // Someone said one side of a detected transfer is something else: the two rows stop being a pair.
  if (change.categoryId !== undefined && row.transferId && !(await isTransferCategory(change.categoryId))) await unpairTransfer(row.transferId)

  if (change.applyToSimilar && change.categoryId) {
    const match = similarMatch(row)
    // Rules are household-wide and every member lists them, so the counterparty of a private account or a hidden
    // transaction never becomes one: similar transactions on the caller's own accounts get the category, and no rule
    // is saved.
    if (match && (account.visibility === "private" || (change.hidden ?? row.hidden)))
      await applyRule(who, { match, categoryId: change.categoryId, exclude: false }, { ownOnly: true })
    else if (match) {
      await ensureRule(who.householdId, match, { categoryId: change.categoryId })
      await applyRule(who, { match, categoryId: change.categoryId, exclude: false })
    }
  }
  // Excluding a charge (a duplicate the bank sent) changes which payments repeat; so does hiding one, since recurring
  // payments are seen by everyone who sees the account.
  if ((change.excluded !== undefined && change.excluded !== row.excluded) || (change.hidden !== undefined && change.hidden !== row.hidden))
    await detectRecurring(who.householdId, [row.accountId])
  return (await getTransaction(who, id))!
}

async function isTransferCategory(categoryId: string | null) {
  if (!categoryId) return false
  const [row] = await db.select({ kind: category.kind }).from(category).where(eq(category.id, categoryId)).limit(1)
  return row?.kind === "transfer"
}

const allocationSource = sql`json_each(coalesce(${transactionReview.splits}, '[null]')) allocation`
const allocationAmount = sql<number>`case when allocation.value is null then ${transaction.amountMinor} else json_extract(allocation.value, '$.amountMinor') end`
const allocationCategory = sql<string | null>`case when allocation.value is null then ${transaction.categoryId} else json_extract(allocation.value, '$.categoryId') end`

/** Money back in a spending category (a refund) lowers that category's spending; it isn't income. */
const isRefund = sql`(${allocationAmount} > 0 and coalesce(${category.kind}, '') = 'expense')`

/** Category kinds that are not spending or income: moving money between your own accounts. */
const notTransfer = or(isNull(category.kind), ne(category.kind, "transfer"))!

const flowSums = {
  inMinor: sql<number>`coalesce(sum(case when ${allocationAmount} > 0 and not ${isRefund} then ${allocationAmount} else 0 end), 0)`,
  // Refunds take back what they refund: money out is net of them.
  outMinor: sql<number>`coalesce(sum(case when ${allocationAmount} < 0 or ${isRefund} then -${allocationAmount} else 0 end), 0)`,
}

interface FlowOptions {
  scope: Scope
  from: string
  to: string
  /** Narrows the visible accounts further (a condition on financial_account: kinds, not archived). */
  accounts?: SQL
  includeTransfers?: boolean
}

/**
 * Money in and out (both positive) of visible accounts between two dates, by currency, without
 * excluded rows and transfers between accounts. A refund in a spending category lowers money out instead of counting
 * as money in.
 */
export async function readCashFlow(who: Member, options: FlowOptions) {
  return db
    .select({
      currency: transaction.currency,
      ...flowSums,
    })
    .from(transaction)
    .innerJoin(financialAccount, eq(financialAccount.id, transaction.accountId))
    .leftJoin(transactionReview, eq(transactionReview.transactionId, transaction.id))
    .leftJoin(allocationSource, sql`1 = 1`)
    .leftJoin(category, eq(category.id, allocationCategory))
    .where(flowConditions(who, options))
    .groupBy(transaction.currency)
}

export function cashFlow(rows: Awaited<ReturnType<typeof readCashFlow>>, convert: Converter) {
  const totals = rows.reduce(
    (sum, row) => ({
      inMinor: sum.inMinor + convert(Number(row.inMinor), row.currency),
      outMinor: sum.outMinor + convert(Number(row.outMinor), row.currency),
    }),
    { inMinor: 0, outMinor: 0 },
  )
  return { ...totals, outMinor: Math.max(0, totals.outMinor) }
}

/** Daily totals by currency. */
export async function readCashFlowSeries(who: Member, options: FlowOptions) {
  return db
    .select({ date: transaction.date, currency: transaction.currency, ...flowSums })
    .from(transaction)
    .innerJoin(financialAccount, eq(financialAccount.id, transaction.accountId))
    .leftJoin(transactionReview, eq(transactionReview.transactionId, transaction.id))
    .leftJoin(allocationSource, sql`1 = 1`)
    .leftJoin(category, eq(category.id, allocationCategory))
    .where(flowConditions(who, options))
    .groupBy(transaction.date, transaction.currency)
}

/** Convert each currency's running sum so the last point matches cashFlow's rounding. */
export function cashFlowSeries(rows: Awaited<ReturnType<typeof readCashFlowSeries>>, options: FlowOptions, convert: Converter) {
  const days = new Map<string, typeof rows>()
  for (const row of rows) {
    const day = days.get(row.date) ?? []
    day.push(row)
    days.set(row.date, day)
  }
  const currencies = new Map<string, { inMinor: number; outMinor: number }>()
  return eachDay(options.from, options.to).map((date) => {
    for (const row of days.get(date) ?? []) {
      const running = currencies.get(row.currency) ?? { inMinor: 0, outMinor: 0 }
      running.inMinor += Number(row.inMinor)
      running.outMinor += Number(row.outMinor)
      currencies.set(row.currency, running)
    }
    let inMinor = 0
    let outMinor = 0
    for (const [currency, running] of currencies) {
      inMinor += convert(running.inMinor, currency)
      outMinor += convert(running.outMinor, currency)
    }
    return { date, inMinor, outMinor: Math.max(0, outMinor) }
  })
}

function flowConditions(who: Member, options: FlowOptions) {
  return and(
    visibleTransactions(who, options.scope),
    eq(transaction.excluded, false),
    gte(transaction.date, options.from),
    lte(transaction.date, options.to),
    options.includeTransfers ? undefined : notTransfer,
    options.accounts,
  )
}

/** What left visible accounts as transfers (positive, by currency): moves the spending totals leave out. */
export async function readMovedOut(who: Member, options: FlowOptions) {
  return db
    .select({ currency: transaction.currency, outMinor: sql<number>`coalesce(sum(-${allocationAmount}), 0)` })
    .from(transaction)
    .innerJoin(financialAccount, eq(financialAccount.id, transaction.accountId))
    .leftJoin(transactionReview, eq(transactionReview.transactionId, transaction.id))
    .leftJoin(allocationSource, sql`1 = 1`)
    .innerJoin(category, eq(category.id, allocationCategory))
    .where(
      and(
        visibleTransactions(who, options.scope),
        eq(transaction.excluded, false),
        gte(transaction.date, options.from),
        lte(transaction.date, options.to),
        eq(category.kind, "transfer"),
        sql`${allocationAmount} < 0`,
        options.accounts,
      ),
    )
    .groupBy(transaction.currency)
}

export function movedOut(rows: Awaited<ReturnType<typeof readMovedOut>>, convert: Converter) {
  return rows.reduce((sum, row) => sum + convert(Number(row.outMinor), row.currency), 0)
}

/** Spending per category (positive, by currency, net of refunds) between two dates; `null` is uncategorized. */
export async function readSpendingByCategory(who: Member, options: FlowOptions) {
  return db
    .select({
      categoryId: allocationCategory,
      currency: transaction.currency,
      outMinor: sql<number>`coalesce(sum(-${allocationAmount}), 0)`,
    })
    .from(transaction)
    .innerJoin(financialAccount, eq(financialAccount.id, transaction.accountId))
    .leftJoin(transactionReview, eq(transactionReview.transactionId, transaction.id))
    .leftJoin(allocationSource, sql`1 = 1`)
    .leftJoin(category, eq(category.id, allocationCategory))
    .where(and(flowConditions(who, options), or(sql`${allocationAmount} < 0`, isRefund)))
    .groupBy(allocationCategory, transaction.currency)
}

export function spendingByCategory(rows: Awaited<ReturnType<typeof readSpendingByCategory>>, convert: Converter) {
  const totals = new Map<string | null, number>()
  for (const row of rows) totals.set(row.categoryId, (totals.get(row.categoryId) ?? 0) + convert(Number(row.outMinor), row.currency))
  // A category whose refunds passed its spending spent nothing this month.
  for (const [id, amount] of totals) if (amount <= 0) totals.delete(id)
  return totals
}

/** Net category spending grouped by bank month, in one query for budget history and carry. */
export async function spendingByMonthCategory(who: Member, options: FlowOptions & { withPersonal?: boolean }) {
  const start = monthOf(options.from)
  const singleMonth = start === monthOf(options.to)
  const month = singleMonth ? sql<string>`${start}` : sql<string>`substr(${transaction.date}, 1, 7)`
  const personalMinor = options.withPersonal
    ? sql<number | null>`sum(-${allocationAmount}) filter (where ${eq(financialAccount.ownerId, who.userId)})`
    : sql<null>`null`
  return db.select({ month, categoryId: allocationCategory, currency: transaction.currency, outMinor: sql<number>`coalesce(sum(-${allocationAmount}), 0)`, personalMinor })
    .from(transaction)
    .innerJoin(financialAccount, eq(financialAccount.id, transaction.accountId))
    .leftJoin(transactionReview, eq(transactionReview.transactionId, transaction.id))
    .leftJoin(allocationSource, sql`1 = 1`)
    .leftJoin(category, eq(category.id, allocationCategory))
    .where(and(flowConditions(who, options), or(sql`${allocationAmount} < 0`, isRefund)))
    .groupBy(...(singleMonth ? [] : [month]), allocationCategory, transaction.currency)
}

export function monthlyTotals(rows: Awaited<ReturnType<typeof spendingByMonthCategory>>, convert: Converter) {
  const months = new Map<string, Map<string | null, number>>()
  for (const row of rows) {
    const totals = months.get(row.month) ?? new Map<string | null, number>()
    totals.set(row.categoryId, (totals.get(row.categoryId) ?? 0) + convert(Number(row.outMinor), row.currency))
    months.set(row.month, totals)
  }
  for (const totals of months.values()) for (const [id, amount] of totals) if (amount <= 0) totals.delete(id)
  return months
}

/** Money in and out (both positive, by currency) per category between two dates, without transfers. */
export async function readFlowByCategory(who: Member, options: FlowOptions) {
  return db
    .select({
      categoryId: allocationCategory,
      currency: transaction.currency,
      inMinor: sql<number>`coalesce(sum(case when ${allocationAmount} > 0 then ${allocationAmount} else 0 end), 0)`,
      outMinor: sql<number>`coalesce(sum(case when ${allocationAmount} < 0 then -${allocationAmount} else 0 end), 0)`,
    })
    .from(transaction)
    .innerJoin(financialAccount, eq(financialAccount.id, transaction.accountId))
    .leftJoin(transactionReview, eq(transactionReview.transactionId, transaction.id))
    .leftJoin(allocationSource, sql`1 = 1`)
    .leftJoin(category, eq(category.id, allocationCategory))
    .where(flowConditions(who, options))
    .groupBy(allocationCategory, transaction.currency)
}

export function flowByCategory(rows: Awaited<ReturnType<typeof readFlowByCategory>>, convert: Converter) {
  const totals = new Map<string | null, { inMinor: number; outMinor: number }>()
  for (const row of rows) {
    const current = totals.get(row.categoryId) ?? { inMinor: 0, outMinor: 0 }
    current.inMinor += convert(Number(row.inMinor), row.currency)
    current.outMinor += convert(Number(row.outMinor), row.currency)
    totals.set(row.categoryId, current)
  }
  return totals
}

/** Raw visible rows for in-memory analysis (forecast's variable spending). */
export async function flowRows(who: Member, options: FlowOptions) {
  return db
    .select({
      transactionId: transaction.id,
      accountId: transaction.accountId,
      categoryId: allocationCategory,
      categoryKind: category.kind,
      date: transaction.date,
      amountMinor: allocationAmount,
      currency: transaction.currency,
      description: transaction.description,
      counterparty: transaction.counterparty,
    })
    .from(transaction)
    .innerJoin(financialAccount, eq(financialAccount.id, transaction.accountId))
    .leftJoin(transactionReview, eq(transactionReview.transactionId, transaction.id))
    .leftJoin(allocationSource, sql`1 = 1`)
    .leftJoin(category, eq(category.id, allocationCategory))
    .where(flowConditions(who, options))
}

type ReviewRow = typeof transactionReview.$inferSelect

type Audience = Pick<Joined, "ownerId" | "visibility"> & Pick<typeof transaction.$inferSelect, "hidden">
const audienceOf = (entry: Joined): Audience => ({ ownerId: entry.ownerId, visibility: entry.visibility, hidden: entry.row.hidden })
function sameAudience(left: Audience, right: Audience) {
  const leftPrivate = left.hidden || left.visibility === "private"
  const rightPrivate = right.hidden || right.visibility === "private"
  return leftPrivate === rightPrivate && (!leftPrivate || left.ownerId === right.ownerId)
}
function activeRefund(original: Joined, refund: Joined) {
  return sameAudience(audienceOf(original), audienceOf(refund)) &&
    original.row.amountMinor < 0 && refund.row.amountMinor > 0 &&
    original.row.currency === refund.row.currency && original.row.date <= refund.row.date &&
    original.row.categoryId !== null && original.row.categoryId === refund.row.categoryId &&
    !original.review?.splits?.length && !refund.review?.splits?.length
}
/** The refunds pointing at these originals that the caller may see: link ids first, then the visible rows by id. */
async function refundsOf(who: Member, originalIds: string[]) {
  const found = await Promise.all(chunks(originalIds, 90).map((part) => db.select({ id: transactionReview.transactionId }).from(transactionReview).where(inArray(transactionReview.reimbursementOf, part))))
  return [...(await selectVisibleByIds(who, found.flat().map((row) => row.id))).values()]
}
async function linkedRefunds(who: Member, original: Joined) {
  const rows = await refundsOf(who, [original.row.id])
  return rows.filter((refund) => activeRefund(original, refund))
}
async function visibleReimbursements(who: Member, rows: Joined[]) {
  const ids = [...new Set(rows.flatMap((row) => row.review?.reimbursementOf ? [row.review.reimbursementOf] : []))]
  const originals = await selectVisibleByIds(who, ids)
  const links = new Map<string, string>()
  for (const refund of rows) {
    const original = refund.review?.reimbursementOf ? originals.get(refund.review.reimbursementOf) : undefined
    if (original && activeRefund(original, refund)) links.set(refund.row.id, original.row.id)
  }
  return links
}

async function validateReviewChange(
  who: Member,
  row: typeof transaction.$inferSelect,
  account: Awaited<ReturnType<typeof requireAccount>>,
  review: ReviewRow | undefined,
  change: TransactionChange,
) {
  const current: Joined = { row, review: review ?? null, accountName: account.name, ownerId: account.ownerId, ownerName: "", visibility: account.visibility, householdPermission: account.householdPermission }
  const changingCategory = change.categoryId !== undefined && change.categoryId !== row.categoryId
  const checkLinks = change.splits || changingCategory
  const dependents = checkLinks ? await linkedRefunds(who, current) : []
  const [linkedOriginal] = checkLinks && review?.reimbursementOf ? await selectVisible(selection(who, "household", [review.reimbursementOf])).limit(1) : []
  const hasRefundLink = linkedOriginal !== undefined && activeRefund(linkedOriginal, current)
  if (change.assignedTo) {
    const [person] = await db.select({ id: member.userId }).from(member)
      .where(and(eq(member.userId, change.assignedTo), eq(member.organizationId, who.householdId))).limit(1)
    if (!person || !canSeeTransaction(account, { hidden: change.hidden ?? row.hidden }, change.assignedTo) || !canEdit(account, change.assignedTo))
      throw new HTTPError({ status: 400, statusText: "Choose a household member who can see this transaction.", data: { code: "transactionAssigneeUnavailable" } })
  }
  if (change.splits) {
    const sum = change.splits.reduce((total, part) => total + part.amountMinor, 0)
    if (!Number.isSafeInteger(sum) || sum !== row.amountMinor || change.splits.some((part) => !part.amountMinor || Math.sign(part.amountMinor) !== Math.sign(row.amountMinor)))
      throw new HTTPError({ status: 400, statusText: "Split amounts must have the same sign and add up to the original amount.", data: { code: "transactionSplitMustBalance" } })
    if (row.transferId || (change.reimbursementOf === undefined ? hasRefundLink : change.reimbursementOf))
      throw new HTTPError({ status: 400, statusText: "Remove the transfer or refund link before splitting this transaction.", data: { code: "transactionSplitLinked" } })
    const ids = [...new Set(change.splits.flatMap((part) => part.categoryId ? [part.categoryId] : []))]
    if (ids.length) {
      const found = await db.select({ id: category.id, kind: category.kind }).from(category)
        .where(and(eq(category.householdId, who.householdId), inArray(category.id, ids)))
      if (found.length !== ids.length || found.some((item) => item.kind === "transfer"))
        throw new HTTPError({ status: 400, statusText: "Use spending or income categories for splits.", data: { code: "transactionSplitCategoryInvalid" } })
    }
    if (dependents.length) throw new HTTPError({ status: 400, statusText: "Unlink its refunds before splitting this transaction.", data: { code: "transactionSplitHasRefunds" } })
  }
  let refundOriginal: typeof transaction.$inferSelect | undefined
  if (change.reimbursementOf) {
    const [original] = await selectVisible(selection(who, "household", [change.reimbursementOf])).limit(1)
    const audience = { ...audienceOf(current), hidden: change.hidden ?? row.hidden }
    if (!original || !sameAudience(audienceOf(original), audience) || row.amountMinor <= 0 || original.row.amountMinor >= 0 || original.row.date > row.date || original.row.currency !== row.currency || row.transferId || (change.splits === undefined ? review?.splits?.length : change.splits?.length) || original.review?.splits?.length || !original.row.categoryId)
      throw new HTTPError({ status: 400, statusText: "Choose an unsplit expense in the same currency and sharing audience for this refund.", data: { code: "transactionRefundInvalid" } })
    const [kind] = await db.select({ kind: category.kind }).from(category).where(eq(category.id, original.row.categoryId)).limit(1)
    if (kind?.kind !== "expense") throw new HTTPError({ status: 400, statusText: "Choose a spending transaction for this refund.", data: { code: "transactionRefundInvalid" } })
    const paired = (await linkedRefunds(who, original)).filter((entry) => entry.row.id !== row.id)
    if (paired.reduce((sum, item) => sum + item.row.amountMinor, row.amountMinor) > -original.row.amountMinor)
      throw new HTTPError({ status: 400, statusText: "Refunds cannot exceed the original expense.", data: { code: "transactionRefundTooLarge" } })
    refundOriginal = original.row
  }
  if (changingCategory) {
    if (dependents.length || (hasRefundLink && change.reimbursementOf !== null))
      throw new HTTPError({ status: 400, statusText: "Unlink refunds before changing the category.", data: { code: "transactionUnlinkRefundFirst" } })
  }
  if (change.categoryId !== undefined && review?.splits?.length && change.splits === undefined)
    throw new HTTPError({ status: 400, statusText: "Edit or remove the split before changing the category.", data: { code: "transactionEditSplitFirst" } })
  return refundOriginal
}

function reviewValues(who: Member, row: Pick<typeof transaction.$inferSelect, "id" | "accountId">, review: ReviewRow | undefined, change: TransactionChange): typeof transactionReview.$inferInsert {
  return {
    transactionId: row.id,
    accountId: row.accountId,
    reviewedAt: change.reviewed === undefined ? review?.reviewedAt ?? null : change.reviewed ? new Date() : null,
    reviewedBy: change.reviewed === undefined ? review?.reviewedBy ?? null : change.reviewed ? who.userId : null,
    assignedTo: change.assignedTo === undefined ? (change.hidden ? null : review?.assignedTo ?? null) : change.assignedTo,
    splits: change.splits === undefined ? review?.splits ?? null : change.splits,
    reimbursementOf: change.reimbursementOf === undefined ? review?.reimbursementOf ?? null : change.reimbursementOf,
    revision: crypto.randomUUID(),
  }
}

export async function refundCandidates(who: Member, id: string) {
  const [refund] = await selectVisible(selection(who, "household", [id])).limit(1)
  if (!refund) throw new HTTPError({ status: 404, statusText: "No such transaction." })
  if (refund.row.amountMinor < 0) return (await linkedRefunds(who, refund)).map((row) => toTransaction(row, who, null, id))
  if (refund.row.amountMinor === 0 || !canEdit(refund, who.userId)) return []
  const rows = await selectVisible(selection(who, "household"), and(
    eq(transaction.currency, refund.row.currency),
    lt(transaction.amountMinor, 0),
    lte(transaction.date, refund.row.date),
    eq(transaction.excluded, false),
    inArray(transaction.categoryId, db.select({ id: category.id }).from(category).where(and(eq(category.householdId, who.householdId), eq(category.kind, "expense")))),
    isNull(transactionReview.splits),
  )).orderBy(desc(transaction.date)).limit(100)
  return rows.filter((row) => sameAudience(audienceOf(row), audienceOf(refund))).map((row) => toTransaction(row, who))
}

const BulkChangeSchema = v.object({
  categoryId: v.optional(v.nullable(v.string())),
  reviewed: v.optional(v.boolean()),
  assignedTo: v.optional(v.nullable(v.string())),
})
export const TransactionBulkSchema = v.object({
  ids: v.pipe(v.array(v.string()), v.minLength(1), v.maxLength(100)),
  change: BulkChangeSchema,
})

type TransactionState = Omit<typeof transaction.$inferSelect, "createdAt"> & { createdAt: string }
const transactionState = (row: typeof transaction.$inferSelect): TransactionState => ({ ...row, createdAt: row.createdAt.toISOString() })

type UndoSnapshot = {
  after: TransactionState
  id: string
  categoryId: string | null
  categoryLocked: boolean
  categorySource: typeof transaction.$inferSelect.categorySource
  aiGuessId: string | null
  review: (Omit<ReviewRow, "reviewedAt"> & { reviewedAt: string | null }) | null
  revision: string
}
type UndoRecord = { at: number; userId: string; householdId: string; snapshots: UndoSnapshot[] }

async function selectVisibleByIds(who: Pick<Member, "userId" | "householdId">, ids: string[]) {
  const byId = new Map<string, Joined>()
  if (!ids.length) return byId
  const batches = await Promise.all(chunks(ids, 90).map((chunk) => selectVisible(selection(who, "household", chunk))))
  for (const rows of batches) for (const row of rows) byId.set(row.row.id, row)
  return byId
}

async function householdMembers(householdId: string, userIds: string[]) {
  const unique = [...new Set(userIds)]
  if (!unique.length) return new Set<string>()
  const chunks: string[][] = []
  for (let index = 0; index < unique.length; index += 90) chunks.push(unique.slice(index, index + 90))
  const batches = await Promise.all(
    chunks.map((chunk) =>
      db.select({ id: member.userId }).from(member).where(and(eq(member.organizationId, householdId), inArray(member.userId, chunk))),
    ),
  )
  return new Set(batches.flat().map((row) => row.id))
}

async function blockedByRefunds(who: Member, entries: Joined[]) {
  const blocked = new Set<string>()
  if (!entries.length) return blocked
  const entryIds = entries.map((entry) => entry.row.id)
  const originalIds = [...new Set(entries.flatMap((entry) => (entry.review?.reimbursementOf ? [entry.review.reimbursementOf] : [])))]
  const [dependents, originalsById] = await Promise.all([
    refundsOf(who, entryIds),
    originalIds.length ? selectVisibleByIds(who, originalIds) : Promise.resolve(new Map<string, Joined>()),
  ])
  const byId = new Map(entries.map((entry) => [entry.row.id, entry]))
  for (const refund of dependents) {
    const originalId = refund.review?.reimbursementOf
    const original = originalId ? byId.get(originalId) : undefined
    if (original && activeRefund(original, refund)) blocked.add(original.row.id)
  }
  for (const entry of entries) {
    const original = entry.review?.reimbursementOf ? originalsById.get(entry.review.reimbursementOf) : undefined
    if (original && activeRefund(original, entry)) blocked.add(entry.row.id)
  }
  return blocked
}

export async function bulkUpdateTransactions(who: Member, input: v.InferOutput<typeof TransactionBulkSchema>): Promise<TransactionBulkResult> {
  if (!Object.keys(input.change).length) throw new HTTPError({ status: 400, statusText: "Choose a change.", data: { code: "transactionChooseChange" } })
  const ids = [...new Set(input.ids)]
  const [entriesById, categoryError, assignees] = await Promise.all([
    selectVisibleByIds(who, ids),
    requireCategory(who.householdId, input.change.categoryId ?? null).then(
      () => null,
      (error: unknown) => error,
    ),
    input.change.assignedTo ? householdMembers(who.householdId, [input.change.assignedTo]) : Promise.resolve(new Set<string>()),
  ])
  const changingCategory =
    input.change.categoryId !== undefined
      ? ids.flatMap((id) => {
          const entry = entriesById.get(id)
          return entry && entry.row.categoryId !== input.change.categoryId ? [entry] : []
        })
      : []
  const refundBlocked = await blockedByRefunds(who, changingCategory)
  const snapshots: UndoSnapshot[] = []
  const writes = []
  for (const id of ids) {
    const entry = entriesById.get(id)
    if (!entry) throw new HTTPError({ status: 404, statusText: "No such transaction." })
    if (!canEdit(entry, who.userId)) throw new HTTPError({ status: 403, statusText: "You can view this account but not edit it." })
    if (categoryError) throw categoryError
    if (
      input.change.assignedTo &&
      (!assignees.has(input.change.assignedTo) ||
        !canSeeTransaction(entry, { hidden: entry.row.hidden }, input.change.assignedTo) ||
        !canEdit(entry, input.change.assignedTo))
    ) {
      throw new HTTPError({ status: 400, statusText: "Choose a household member who can see this transaction.", data: { code: "transactionAssigneeUnavailable" } })
    }
    if (input.change.categoryId !== undefined && input.change.categoryId !== entry.row.categoryId && refundBlocked.has(id))
      throw new HTTPError({ status: 400, statusText: "Unlink refunds before changing the category.", data: { code: "transactionUnlinkRefundFirst" } })
    if (input.change.categoryId !== undefined && entry.review?.splits?.length)
      throw new HTTPError({ status: 400, statusText: "Edit or remove the split before changing the category.", data: { code: "transactionEditSplitFirst" } })
    if (input.change.categoryId !== undefined && entry.row.transferId)
      throw new HTTPError({ status: 400, statusText: "Change detected transfers individually.", data: { code: "transactionBulkTransfer" } })
    const next = reviewValues(who, entry.row, entry.review ?? undefined, input.change)
    const after = input.change.categoryId === undefined ? entry.row : { ...entry.row, categoryId: input.change.categoryId, categoryLocked: true, categorySource: input.change.categoryId ? "manual" : null, aiGuessId: null } satisfies typeof transaction.$inferSelect
    snapshots.push({ after: transactionState(after), id, categoryId: entry.row.categoryId, categoryLocked: entry.row.categoryLocked, categorySource: entry.row.categorySource, aiGuessId: entry.row.aiGuessId, review: entry.review ? { ...entry.review, reviewedAt: entry.review.reviewedAt?.toISOString() ?? null } : null, revision: next.revision })
    if (input.change.categoryId !== undefined) writes.push(db.update(transaction).set({ categoryId: input.change.categoryId, categoryLocked: true, categorySource: input.change.categoryId ? "manual" : null, aiGuessId: null }).where(eq(transaction.id, id)))
    writes.push(activityWrite(who, id, "edited"))
    writes.push(db.insert(transactionReview).values(next).onConflictDoUpdate({ target: transactionReview.transactionId, set: next }))
  }
  const undoToken = crypto.randomUUID()
  const [storeError] = await kv.set(`transaction-undo:${undoToken}`, { at: Date.now(), userId: who.userId, householdId: who.householdId, snapshots } satisfies UndoRecord, { ttl: 600 })
  if (storeError) throw new HTTPError({ status: 503, statusText: "Undo storage is unavailable. No transactions were changed.", data: { code: "transactionUndoUnavailable" } })
  const [first, ...rest] = writes
  if (first) await db.batch([first, ...rest])
  const updatedById = await selectVisibleByIds(who, ids)
  const ordered = ids.flatMap((id) => {
    const found = updatedById.get(id)
    return found ? [found] : []
  })
  const [partnerOf, reimbursements] = await Promise.all([transferPartners(who, ordered), visibleReimbursements(who, ordered)])
  const items = ordered.map((row) => toTransaction(row, who, partnerOf(row), reimbursements.get(row.row.id) ?? null))
  return { items, undoToken }
}

export async function undoTransactionBulk(who: Member, token: string) {
  const [storeError, record] = await kv.get<UndoRecord>(`transaction-undo:${token}`)
  if (storeError) throw new HTTPError({ status: 503, statusText: "Undo storage is unavailable. No transactions were changed.", data: { code: "transactionUndoUnavailable" } })
  if (!record || record.userId !== who.userId || record.householdId !== who.householdId || Date.now() - record.at > 600_000)
    throw new HTTPError({ status: 404, statusText: "This undo has expired.", data: { code: "transactionUndoExpired" } })
  const [entriesById, assignees] = await Promise.all([
    selectVisibleByIds(who, record.snapshots.map((snapshot) => snapshot.id)),
    householdMembers(
      who.householdId,
      record.snapshots.flatMap((snapshot) => (snapshot.review?.assignedTo ? [snapshot.review.assignedTo] : [])),
    ),
  ])
  const changingCategory = record.snapshots.flatMap((snapshot) => {
    const entry = entriesById.get(snapshot.id)
    return entry && snapshot.categoryId !== entry.row.categoryId ? [entry] : []
  })
  const refundBlocked = await blockedByRefunds(who, changingCategory)
  const writes = []
  for (const snapshot of record.snapshots) {
    const entry = entriesById.get(snapshot.id)
    if (!entry || !canEdit(entry, who.userId)) throw new HTTPError({ status: 404, statusText: "No such transaction." })
    if (entry.review?.revision !== snapshot.revision || JSON.stringify(transactionState(entry.row)) !== JSON.stringify(snapshot.after)) throw new HTTPError({ status: 409, statusText: "A transaction changed since this edit. Refresh before trying again.", data: { code: "transactionUndoConflict" } })
    const assignedTo = snapshot.review?.assignedTo ?? null
    const categoryChanged = snapshot.categoryId !== entry.row.categoryId
    if (
      (assignedTo &&
        (!assignees.has(assignedTo) ||
          !canSeeTransaction(entry, { hidden: entry.row.hidden }, assignedTo) ||
          !canEdit(entry, assignedTo))) ||
      (categoryChanged && (refundBlocked.has(snapshot.id) || Boolean(entry.review?.splits?.length)))
    ) {
      throw new HTTPError({ status: 409, statusText: "A transaction changed since this edit. Refresh before trying again.", data: { code: "transactionUndoConflict" } })
    }
    writes.push(db.update(transaction).set({ categoryId: snapshot.categoryId, categoryLocked: snapshot.categoryLocked, categorySource: snapshot.categorySource, aiGuessId: snapshot.aiGuessId }).where(eq(transaction.id, snapshot.id)))
    const previous = snapshot.review
    const restored = { transactionId: snapshot.id, accountId: entry.row.accountId, reviewedAt: previous?.reviewedAt ? new Date(previous.reviewedAt) : null, reviewedBy: previous?.reviewedBy ?? null, assignedTo: previous?.assignedTo ?? null, splits: previous?.splits ?? null, reimbursementOf: previous?.reimbursementOf ?? null, revision: crypto.randomUUID() }
    writes.push(activityWrite(who, snapshot.id, "undone"))
    writes.push(db.insert(transactionReview).values(restored).onConflictDoUpdate({ target: transactionReview.transactionId, set: restored }))
  }
  const [first, ...rest] = writes
  if (first) await db.batch([first, ...rest])
  // The undo ran; a token left behind would let it run again.
  const [deleteError] = await kv.delete(`transaction-undo:${token}`)
  if (deleteError) throw deleteError
  return { restored: record.snapshots.length }
}
