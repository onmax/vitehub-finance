import { defineMcpTool } from "vite-hub/mcp"
import * as v from "valibot"
import { householdCurrency } from "../../utils/accounts"
import { requireMember } from "../../utils/identity"
import { searchTransactions } from "../../utils/transactions"
import { categoryNames, resolveCategory } from "../categories"
import { money, ScopeInput, text, transactionLine } from "../format"
import { toolInput } from "../schema"

const date = (what: string) => v.optional(v.pipe(v.string(), v.regex(/^\d{4}-\d{2}-\d{2}$/), v.description(what)))

/** #183's cursors ended in totals, a time and a digest. Agents may still hold one: keep its place, ignore the rest. */
const LEGACY_TOTALS = /(\.\d+){4}\.[\da-f]{16}$/

export default defineMcpTool({
  title: "Search transactions",
  description:
    "Transactions on the accounts the user can see, newest first, each in its account's currency. Also returns the count and the money in and out over every match, not only this page, in the household's currency, without excluded transactions. Filter by text in the description, counterparty, or note; a date range; an account id from get_finances view accounts; a category id or name, or \"none\" for uncategorized; and direction. Pass nextCursor back as cursor for the next page. When reading many pages, pass totals: false after the first: summing every match again makes each page slow.",
  annotations: { readOnlyHint: true },
  input: toolInput(
    v.object({
      q: v.optional(v.pipe(v.string(), v.maxLength(200), v.description("Text to find, case-insensitive: \"netflix\", \"rent\"."))),
      from: date("First date, YYYY-MM-DD, inclusive."),
      to: date("Last date, YYYY-MM-DD, inclusive."),
      account: v.optional(v.pipe(v.string(), v.description("Account id from get_finances view accounts."))),
      category: v.optional(v.pipe(v.string(), v.description("Category id or name, or \"none\" for uncategorized."))),
      direction: v.optional(v.pipe(v.picklist(["in", "out"]), v.description("in: money received. out: money spent."))),
      limit: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(100), v.description("At most 100; 25 by default."))),
      cursor: v.optional(v.pipe(v.string(), v.description("nextCursor from the previous call."))),
      totals: v.optional(v.pipe(v.boolean(), v.description("false: leave out the count and money in and out over every match, for faster pages. true by default."))),
      scope: ScopeInput,
    }),
  ),
  handler: async ({ category, cursor, limit, scope, totals: withTotals = true, ...filters }, { event }) => {
    const who = await requireMember(event)
    const names = await categoryNames(who)
    const page = await searchTransactions(who, {
      ...filters,
      cursor: cursor?.replace(LEGACY_TOTALS, ""),
      scope: scope ?? "me",
      category: category ? await resolveCategory(who, category, names) : undefined,
      limit: limit ?? 25,
    }, { totals: withTotals })
    const currency = await householdCurrency(who.householdId)
    const { totals, ...list } = page
    const summary = withTotals
      ? `${totals.count} ${totals.count === 1 ? "match" : "matches"}: in ${money(totals.inMinor, currency)}, out ${money(totals.outMinor, currency)} (household currency, excluded rows not counted).`
      : `${list.items.length} on this page.`
    const lines = page.items.map((row) => transactionLine(row, names))
    const more = page.nextCursor ? `\nMore: pass cursor=${page.nextCursor}` : ""
    return {
      content: text([summary, ...lines].join("\n") + more),
      structuredContent: {
        currency,
        ...list,
        ...(withTotals ? { totals } : {}),
        items: page.items.map((row) => ({ ...row, category: row.categoryId ? (names.get(row.categoryId) ?? null) : null })),
      },
    }
  },
})
