import { defineHandler } from "h3"
import * as v from "valibot"
import type { Recurring } from "#shared/api"
import { requireMember } from "../../utils/identity"
import { readInput } from "../../utils/input"
import { confirmRecurring } from "../../utils/recurring"

const Body = v.object({ ids: v.pipe(v.array(v.string()), v.minLength(1), v.maxLength(100)) })

export default defineHandler(async (event): Promise<Recurring[]> => {
  const who = await requireMember(event)
  const { ids } = await readInput(event, Body)
  return confirmRecurring(who, ids)
})
