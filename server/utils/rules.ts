import { and, asc, eq, isNotNull, sql } from "drizzle-orm"
import { db } from "vite-hub/database"
import type { Rule, RuleSuggestion } from "#shared/api"
import { dismissedSuggestion, financialAccount, member, rule, transaction, user as users } from "../databases/default"
import { startsWord } from "../providers/dedupe"
import { visibleTransactions } from "./access"
import { editableAccounts } from "./categorize"
import type { Member } from "./identity"
import { suggestRules } from "./rule-suggestions-core"

type Who = Pick<Member, "userId" | "householdId">

const householdRules = (householdId: string) =>
  db
    .select({ id: rule.id, match: rule.match, categoryId: rule.categoryId, exclude: rule.exclude })
    .from(rule)
    .where(eq(rule.householdId, householdId))
    .orderBy(asc(rule.match))

/** Start with editable shared accounts so SQLite can skip private histories entirely. */
const suggestionRows = (who: Who) =>
  db
    .select({
      description: transaction.description,
      counterparty: transaction.counterparty,
      categoryId: transaction.categoryId,
      categorySource: transaction.categorySource,
      aiGuessId: transaction.aiGuessId,
      excluded: transaction.excluded,
      excludeSource: transaction.excludeSource,
      transfer: isNotNull(transaction.transferId).mapWith(Boolean),
    })
    .from(financialAccount)
    .crossJoin(transaction)
    .where(and(
      eq(transaction.accountId, financialAccount.id),
      visibleTransactions(who),
      editableAccounts(who),
      eq(financialAccount.visibility, "household"),
      eq(transaction.hidden, false),
    ))
    // Keep the household date index's order for examples and ties across accounts.
    .orderBy(transaction.date, sql`${transaction}.rowid`)

/** The household's rules, each with how many of the caller's visible transactions it matches. */
export async function listRules(who: Who): Promise<Rule[]> {
  // Keep the reads parallel. SQLite runs the left side of CROSS JOIN first, skipping history without rules.
  const hasRules = db.select({ id: rule.id }).from(rule).where(eq(rule.householdId, who.householdId)).limit(1).as("has_rules")
  const [rules, rows] = await Promise.all([
    householdRules(who.householdId),
    db.select({ description: transaction.description, counterparty: transaction.counterparty })
      .from(hasRules)
      .crossJoin(transaction)
      .innerJoin(financialAccount, eq(financialAccount.id, transaction.accountId))
      .where(visibleTransactions(who)),
  ])
  const texts = rows.map((row) => `${row.description.toLowerCase()}\n${(row.counterparty ?? "").toLowerCase()}`)
  return rules.map((entry) => {
    const needle = entry.match.toLowerCase()
    let matches = 0
    for (const text of texts) if (startsWord(text, needle)) matches++
    return { ...entry, matches }
  })
}

/**
 * Rules worth adding, from the transactions the caller may edit. Rules are household-wide and every member lists them,
 * so private accounts and hidden transactions never suggest one (as with "apply to similar").
 */
export async function listRuleSuggestions(who: Who): Promise<RuleSuggestion[]> {
  const [rules, rows, dismissed, people] = await Promise.all([
    householdRules(who.householdId),
    suggestionRows(who),
    db.select({ key: dismissedSuggestion.key }).from(dismissedSuggestion).where(eq(dismissedSuggestion.householdId, who.householdId)),
    db.select({ name: users.name }).from(member).innerJoin(users, eq(users.id, member.userId)).where(eq(member.organizationId, who.householdId)),
  ])
  return suggestRules(rows, rules, new Set(dismissed.map((row) => row.key)), people.map((person) => person.name))
}

export async function dismissRuleSuggestion(householdId: string, key: string) {
  await db.insert(dismissedSuggestion).values({ householdId, key }).onConflictDoNothing()
}

