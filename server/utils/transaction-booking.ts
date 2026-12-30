import { and, eq } from "drizzle-orm"
import { transaction } from "../databases/default"

/** Facts a bank can revise after an edit or a transfer match has read the transaction. */
export function bookingMatches(row: Pick<typeof transaction.$inferSelect, "id" | "date" | "amountMinor" | "currency">) {
  return and(eq(transaction.id, row.id), eq(transaction.date, row.date),
    eq(transaction.amountMinor, row.amountMinor), eq(transaction.currency, row.currency))
}
