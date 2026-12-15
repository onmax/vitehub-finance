import { and, desc, eq } from "drizzle-orm"
import { defineHandler } from "h3"
import { db } from "vite-hub/database"
import type { TransactionActivity } from "#shared/review"
import { financialAccount, member, transaction, transactionActivity as activity, user } from "../../../databases/default"
import { visibleTransactions } from "../../../utils/access"
import { requireMember } from "../../../utils/identity"
import { param } from "../../../utils/input"
import { requireBrowser } from "../../../utils/request-policy"
import { activityView } from "../../../utils/transaction-author"

export default defineHandler(async (event): Promise<TransactionActivity[]> => {
  const who = await requireMember(event)
  requireBrowser(who)
  const rows = await db.select({ event: activity.event, name: user.name }).from(activity)
    .innerJoin(transaction, eq(transaction.id, activity.transactionId))
    .innerJoin(financialAccount, eq(financialAccount.id, transaction.accountId))
    .innerJoin(user, eq(user.id, activity.userId))
    .innerJoin(member, and(eq(member.userId, user.id), eq(member.organizationId, who.householdId)))
    .where(and(visibleTransactions(who), eq(activity.transactionId, param(event))))
    .orderBy(desc(activity.id)).limit(20)
  return rows.map(row => activityView(row.event, row.name, who.userId))
})
