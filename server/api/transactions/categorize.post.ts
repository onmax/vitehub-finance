import { HTTPError } from "../../utils/http-error"
import { useLogger } from "evlog/nitro/v3"
import { defineHandler } from "h3"
import { requireRateLimit } from "vite-hub/rate-limit"
import type { AiCategorizeResult } from "#shared/api"
import { ACTION_LIMIT, AiBusy, aiRouteFor, categorizeWithAi } from "../../utils/ai-categorize"
import { requireMember } from "../../utils/identity"
import { errorCode, TOO_MANY_TRIES } from "../../utils/error-codes"

/**
 * "Categorize uncategorized with AI": asks Jev about up to ACTION_LIMIT of the caller's uncategorized transactions, those
 * they may both see and edit (never another member's private account or hidden row). Call again while `remaining` is
 * above zero. Each call costs AI tokens, so a person gets ten a minute, one click's worth of rounds
 * (app/composables/useAiCategorize.ts).
 */
export default defineHandler(async (event): Promise<AiCategorizeResult> => {
  const who = await requireMember(event)
  if (!(await aiRouteFor(who)))
    throw new HTTPError({ status: 404, statusText: "AI categories aren't set up. The household's owner can add a key in Settings, Categories." })
  await requireRateLimit(event, "ai-categorize", { limit: 10, window: "1m", key: who.userId, message: TOO_MANY_TRIES, code: errorCode(TOO_MANY_TRIES) })
  const log = useLogger(event)
  log.set({ action: "ai-categorize" })
  const round = categorizeWithAi(who.householdId, { caller: who }, { limit: ACTION_LIMIT, log })
  // A Worker stops with its connection: give a dropped one time to save the answers it paid for.
  event.waitUntil(round)
  const outcome = await round.catch((error) => {
    if (error instanceof AiBusy) throw new HTTPError({ status: 409, statusText: "AI is already categorizing this household's transactions. Try again in a minute." })
    throw new HTTPError({ status: 502, statusText: "The AI service didn't answer. Try again in a minute.", cause: error })
  })
  if (!outcome) throw new HTTPError({ status: 409, statusText: "AI categories are turned off for this household. Turn them on in Settings." })
  return outcome
})
