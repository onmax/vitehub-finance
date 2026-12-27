import { eq } from "drizzle-orm"
import { db } from "vite-hub/database"
import type { MoneyFlow } from "#shared/api"
import { category } from "../databases/default"
import type { Scope } from "./access"
import { householdCurrency, type Converter } from "./accounts"
import { monthEnd, monthOf, monthStart, todayIso } from "./dates"
import { buildFlow, type CategoryInfo } from "./flow-core"
import { converterTo } from "./fx"
import type { Member } from "./identity"
import { flowByCategory, movedOut, readFlowByCategory, readMovedOut } from "./transactions"

/** A month's money flow over the caller's visible accounts (server/utils/flow-core.ts has the rules). */
export async function moneyFlow(who: Member, scope: Scope, month = monthOf(todayIso())): Promise<MoneyFlow> {
  const range = { scope, from: monthStart(month), to: monthEnd(month) }
  const [currency, rows, amounts, transfers] = await Promise.all([
    householdCurrency(who.householdId),
    db.select().from(category).where(eq(category.householdId, who.householdId)),
    readFlowByCategory(who, range),
    readMovedOut(who, range),
  ])
  const needsRates = amounts.some(row => row.currency !== currency) || transfers.some(row => row.currency !== currency)
  const convert: Converter = needsRates ? await converterTo(currency) : (minor) => minor
  const totals = flowByCategory(amounts, convert)
  const movedMinor = movedOut(transfers, convert)
  const categories = new Map<string, CategoryInfo>(rows.map((row) => [row.id, row]))
  const flow = buildFlow(
    [...totals].map(([categoryId, sums]) => ({ categoryId, ...sums })),
    categories,
  )
  return { currency, month, from: range.from, to: range.to, ...flow, movedMinor }
}
