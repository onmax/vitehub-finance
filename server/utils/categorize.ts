import { and, eq, inArray, isNull, ne, or, sql, type SQL } from "drizzle-orm"
import { db } from "vite-hub/database"
import { financialAccount, rule, transaction } from "../databases/default"
import type { Member } from "./identity"
import { ruleActions, sqliteLowerForms } from "../providers/dedupe"
import { chunks } from "./finance-lifecycle"

/** The accounts someone may categorize: shared/access.ts `canEdit`, as SQL. */
export function editableAccounts(who: Pick<Member, "userId" | "householdId">): SQL {
  return and(
    eq(financialAccount.householdId, who.householdId),
    or(
      eq(financialAccount.ownerId, who.userId),
      and(eq(financialAccount.visibility, "household"), eq(financialAccount.householdPermission, "edit")),
    ),
  )!
}

/**
 * The transactions someone may change in bulk (rules, AI categories), as a condition on `transaction` alone, since an
 * UPDATE has no join: on `accounts` (by default the ones they may edit, `editableAccounts`), and never another owner's
 * hidden row (server/utils/access.ts `visibleTransactions`). Every bulk read and update of transactions uses it.
 */
export function writableTransactions(who: Pick<Member, "userId" | "householdId">, accounts: SQL = editableAccounts(who)): SQL {
  const ids = (where: SQL) => db.select({ id: financialAccount.id }).from(financialAccount).where(where)
  const own = and(eq(financialAccount.householdId, who.householdId), eq(financialAccount.ownerId, who.userId))!
  return and(
    eq(transaction.householdId, who.householdId),
    inArray(transaction.accountId, ids(accounts)),
    or(eq(transaction.hidden, false), inArray(transaction.accountId, ids(own))),
  )!
}

const escapeLike = (text: string) => text.replace(/[\\%_]/g, (char) => `\\${char}`)

/** Description or counterparty contains `text`, ignoring case: how a rule matches. */
export function textMatches(text: string): SQL {
  return or(
    ...sqliteLowerForms(text).flatMap((form) => {
      const pattern = `%${escapeLike(form)}%`
      return [
        sql`lower(${transaction.description}) like ${pattern} escape '\\'`,
        sql`lower(coalesce(${transaction.counterparty}, '')) like ${pattern} escape '\\'`,
      ]
    }),
  )!
}

const WORD_STARTS = [" ", "*", ".", "/", "-", ",", "(", ":"]

/** SQLite's `lower()`, which `like` also applies to the pattern: ASCII letters only. */
const asciiLower = (text: string) => text.replace(/[A-Z]+/g, (letters) => letters.toLowerCase())

/** Fold the transaction once for all rules, keeping the fields separate like the SQL matcher. */
export function ruleText(row: { description: string; counterparty: string | null }) {
  return { lowerDescription: asciiLower(row.description), lowerCounterparty: asciiLower(row.counterparty ?? "") }
}

/**
 * `ruleMatches` on one row in JS, so a rule needs no statement per rule: the same test, built from the same separators
 * and lowercase forms. test/apply-rules-to.test.mjs runs both over generated rows and fails if they differ.
 */
export function matchesRule(text: string) {
  const forms = [...new Set(sqliteLowerForms(text).map(asciiLower))]
  const startsWith = (value: string) => {
    for (const form of forms) {
      if (!value.includes(form)) continue
      if (value.startsWith(form) || WORD_STARTS.some((before) => value.includes(before + form))) return true
    }
    return false
  }
  return (row: ReturnType<typeof ruleText>) => startsWith(row.lowerDescription) || startsWith(row.lowerCounterparty)
}

/**
 * How a rule matches, as SQL: `match` starts the description or counterparty, or follows one of `WORD_STARTS`, ignoring
 * case. "fee" matches "Bank fee" but not "Coffee". Not the same test as `startsWord` in server/providers/dedupe.ts,
 * which the sync and the rule lists use: that one takes any character that is not a letter or digit before the match
 * ("xx_fee", "x!fee"), this one only the characters listed.
 */
export function ruleMatches(text: string): SQL {
  const patterns = sqliteLowerForms(text).flatMap((form) => {
    const needle = escapeLike(form)
    return [`${needle}%`, ...WORD_STARTS.map((before) => `%${escapeLike(before)}${needle}%`)]
  })
  const column = (value: SQL) => or(...patterns.map((pattern) => sql`${value} like ${pattern} escape '\\'`))!
  return or(column(sql`lower(${transaction.description})`), column(sql`lower(coalesce(${transaction.counterparty}, ''))`))!
}

interface RuleAction {
  /** The category to file matches under; null leaves categories alone. */
  categoryId: string | null
  exclude: boolean
}

/**
 * The household's rule for `match`, made or updated: one rule per match. A category given replaces the rule's; asking
 * to exclude turns `exclude` on (it's never turned off here: that's `setRule`).
 */
export async function ensureRule(householdId: string, match: string, action: Partial<RuleAction>) {
  const [existing] = await db
    .select()
    .from(rule)
    .where(and(eq(rule.householdId, householdId), eq(rule.match, match)))
    .limit(1)
  if (!existing) {
    const [created] = await db
      .insert(rule)
      .values({ id: crypto.randomUUID(), householdId, match, categoryId: action.categoryId ?? null, exclude: action.exclude ?? false })
      .returning()
    return created!
  }
  const categoryId = action.categoryId ?? existing.categoryId
  const exclude = existing.exclude || Boolean(action.exclude)
  if (categoryId === existing.categoryId && exclude === existing.exclude) return existing
  return (await db.update(rule).set({ categoryId, exclude }).where(eq(rule.id, existing.id)).returning())[0]!
}

/**
 * A rule's new action. Turning `exclude` off brings back the transactions it excluded that the caller may change (unless
 * another rule still excludes them); a new category or `exclude` applies like a new rule (`applyRule`).
 */
export async function setRule(who: Pick<Member, "userId" | "householdId">, id: string, action: RuleAction) {
  const [existing] = await db
    .select()
    .from(rule)
    .where(and(eq(rule.id, id), eq(rule.householdId, who.householdId)))
    .limit(1)
  if (!existing) return null
  const [saved] = await db.update(rule).set(action).where(eq(rule.id, id)).returning()
  if (existing.exclude && !action.exclude) await includeMatches(who, existing.match, id)
  await applyRule(who, saved!)
  return saved!
}

/**
 * Deletes a rule; what it excluded comes back on the transactions the caller may change, unless another rule still
 * excludes it. Rows on accounts they can't edit, or hidden from them, stay as they are.
 */
export async function deleteRule(who: Pick<Member, "userId" | "householdId">, id: string) {
  const [deleted] = await db
    .delete(rule)
    .where(and(eq(rule.id, id), eq(rule.householdId, who.householdId)))
    .returning()
  if (deleted?.exclude) await includeMatches(who, deleted.match, id)
  return deleted ?? null
}

/**
 * Applies a rule to the caller's editable transactions (`ownOnly`: their own accounts' only): its category to the
 * uncategorized, unlocked ones, and with `exclude`, excludes every match no one decided on by hand. Accounts they may
 * only view, or not see, and rows another owner hid stay untouched; the sync applies the rule to new transactions
 * everywhere.
 */
export async function applyRule(
  who: Pick<Member, "userId" | "householdId">,
  entry: { match: string } & RuleAction,
  options: { ownOnly?: boolean } = {},
) {
  const accounts = options.ownOnly
    ? and(eq(financialAccount.householdId, who.householdId), eq(financialAccount.ownerId, who.userId))
    : editableAccounts(who)
  const editable = writableTransactions(who, accounts)
  if (entry.exclude) await excludeMatches(editable, entry.match)
  if (entry.categoryId) await categorizeMatches(editable, entry.match, entry.categoryId)
}

/**
 * The rules of the caller's household applied to the uncategorized, unlocked transactions of some of the accounts they
 * may change (after a move: their own, in their new household). Reads the rows once, decides in JS what each rule would
 * do in turn (as one update per rule did), and writes by id, checking each row is still undecided.
 */
export async function applyRulesTo(who: Pick<Member, "userId" | "householdId">, accountIds: string[]) {
  if (!accountIds.length) return
  const rules = (await db.select().from(rule).where(eq(rule.householdId, who.householdId))).map((entry) => ({ ...entry, matches: matchesRule(entry.match) }))
  const files = rules.some((entry) => entry.categoryId)
  const excludes = rules.some((entry) => entry.exclude)
  if (!files && !excludes) return
  const writable = writableTransactions(who)
  const undecided = and(isNull(transaction.excludeSource), or(isNull(transaction.categorySource), ne(transaction.categorySource, "manual")))
  const filed = new Map<string, string[]>()
  const excluded: string[] = []
  for (const ids of chunks(accountIds)) {
    const rows = await db
      .select({
        id: transaction.id,
        description: transaction.description,
        counterparty: transaction.counterparty,
        categoryId: transaction.categoryId,
        categorySource: transaction.categorySource,
        excludeSource: transaction.excludeSource,
      })
      .from(transaction)
      .where(
        and(
          writable,
          inArray(transaction.accountId, ids),
          eq(transaction.categoryLocked, false),
          or(files ? isNull(transaction.categoryId) : undefined, excludes ? undecided : undefined),
        ),
      )
    for (const row of rows) {
      let { categoryId, categorySource, excludeSource } = row
      const text = ruleText(row)
      for (const entry of rules) {
        const exclude = entry.exclude && excludeSource === null && categorySource !== "manual"
        const file = entry.categoryId && categoryId === null
        if (!(exclude || file) || !entry.matches(text)) continue
        if (exclude) {
          excludeSource = "rule"
          excluded.push(row.id)
        }
        if (file) {
          categoryId = entry.categoryId
          categorySource = "rule"
          const list = filed.get(entry.categoryId!)
          if (list) list.push(row.id)
          else filed.set(entry.categoryId!, [row.id])
        }
        if ((!files || categoryId !== null) && (!excludes || excludeSource !== null)) break
      }
    }
  }
  // The ids travel as one JSON parameter, since D1 binds at most 100. Through `rowid`, SQLite looks the rows up; `id in
  // (select ...)` alone makes it scan the household. Categories first: filing a row someone had cleared by hand
  // (`categorySource` "manual") is what lets a later rule exclude it.
  const byIds = (ids: string[]) =>
    and(
      writable,
      sql`${transaction}.rowid in (select rowid from ${transaction} where id in (select value from json_each(${JSON.stringify(ids)})))`,
      eq(transaction.categoryLocked, false),
    )
  const writes = [
    ...[...filed].flatMap(([categoryId, ids]) =>
      chunks(ids, 2000).map((part) => db.update(transaction).set({ categoryId, categorySource: "rule" }).where(and(byIds(part), isNull(transaction.categoryId)))),
    ),
    ...chunks(excluded, 2000).map((part) => db.update(transaction).set({ excluded: true, excludeSource: "rule" }).where(and(byIds(part), undecided))),
  ]
  for (const [first, ...rest] of chunks(writes, 50)) await db.batch([first!, ...rest])
}

async function categorizeMatches(accounts: SQL, match: string, categoryId: string) {
  await db
    .update(transaction)
    .set({ categoryId, categorySource: "rule" })
    .where(and(accounts, isNull(transaction.categoryId), eq(transaction.categoryLocked, false), ruleMatches(match)))
}

/**
 * Excludes the matches of `match` in `accounts` that no one decided on: not excluded or shown by hand, not locked, and
 * with no category picked by hand.
 */
async function excludeMatches(accounts: SQL, match: string) {
  await db
    .update(transaction)
    .set({ excluded: true, excludeSource: "rule" })
    .where(
      and(
        accounts,
        isNull(transaction.excludeSource),
        eq(transaction.categoryLocked, false),
        or(isNull(transaction.categorySource), ne(transaction.categorySource, "manual")),
        ruleMatches(match),
      ),
    )
}

/**
 * Brings back what rules excluded and `match` matches, among the transactions the caller may change, except what another
 * of the household's excluding rules matches.
 */
async function includeMatches(who: Pick<Member, "userId" | "householdId">, match: string, ruleId: string) {
  const others = await db
    .select({ match: rule.match, categoryId: rule.categoryId, exclude: rule.exclude })
    .from(rule)
    .where(and(eq(rule.householdId, who.householdId), eq(rule.exclude, true), ne(rule.id, ruleId)))
  const writable = writableTransactions(who)
  const rows = await db
    .select({ id: transaction.id, description: transaction.description, counterparty: transaction.counterparty })
    .from(transaction)
    .where(and(writable, eq(transaction.excludeSource, "rule"), ruleMatches(match)))
  const ids = rows.filter((row) => !ruleActions(others, row).exclude).map((row) => row.id)
  for (let index = 0; index < ids.length; index += 90)
    await db
      .update(transaction)
      .set({ excluded: false, excludeSource: null })
      .where(and(writable, inArray(transaction.id, ids.slice(index, index + 90))))
}
