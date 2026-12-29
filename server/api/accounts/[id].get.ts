import { HTTPError } from "../../utils/http-error"
import { defineHandler } from "h3"
import type { AccountDetail } from "#shared/api"
import { accountDetail, dailyChanges } from "../../utils/accounts"
import { requireMember } from "../../utils/identity"
import { param } from "../../utils/input"

/** One visible account with holdings and 180 days of daily balances, or what to estimate them from. Someone else's private account is a 404. */
export default defineHandler(async (event): Promise<AccountDetail> => {
  const who = await requireMember(event)
  const detail = await accountDetail(who, param(event))
  if (!detail) throw new HTTPError({ status: 404, statusText: "No such account." })
  if (detail.history.length > 1 || detail.paymentBalance) return detail
  return { ...detail, dailyChanges: await dailyChanges(who, detail.id) }
})
