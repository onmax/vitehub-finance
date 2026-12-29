import { and, eq } from "drizzle-orm"
import { defineHandler } from "h3"
import { db } from "vite-hub/database"
import type { FundMatch } from "#shared/api"
import { connection } from "../../databases/default"
import type { MyInvestorCredentials } from "../../providers/myinvestor"
import { fail } from "../../utils/connections"
import { unseal } from "../../utils/crypto"
import { requireMember } from "../../utils/identity"

/**
 * The funds and units of the caller's own MyInvestor connection, so its connect dialog opens on them: connecting again
 * replaces the list. Empty when they have none. Only the owner's: they're its credentials.
 */
export default defineHandler(async (event): Promise<Array<FundMatch & { units: number }>> => {
  const who = await requireMember(event)
  const [row] = await db
    .select({ credentials: connection.credentials })
    .from(connection)
    .where(and(eq(connection.householdId, who.householdId), eq(connection.ownerId, who.userId), eq(connection.provider, "myinvestor")))
    .limit(1)
  if (!row) return []
  const credentials = await unseal<MyInvestorCredentials>(row.credentials).catch(() => null)
  if (!credentials) throw fail(409, "Ask the server operator to restore the encryption key. If the key is lost, remove the connection and choose to keep the accounts and their history. Archive the old account before adding your holdings again.")
  return credentials.funds.map(({ id, isin, name, currency, units }) => ({ id, isin, name, currency, category: null, units }))
})
