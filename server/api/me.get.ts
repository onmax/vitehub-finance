import { eq } from "drizzle-orm"
import { defineHandler } from "h3"
import { db } from "vite-hub/database"
import { useRuntimeConfig } from "nitro/runtime-config"
import type { MeResponse } from "#shared/api"
import { householdSettings, organization } from "../databases/default"
import { aiRouteFor } from "../utils/ai-categorize"
import { householdMembers, requireMember } from "../utils/identity"

export default defineHandler(async (event): Promise<MeResponse> => {
  const who = await requireMember(event)
  const [[household], members, ai] = await Promise.all([
    db
      .select({
        id: organization.id,
        name: organization.name,
        currency: householdSettings.currency,
        shareNewAccounts: householdSettings.shareNewAccounts,
        aiCategorize: householdSettings.aiCategorize,
      })
      .from(organization)
      .leftJoin(householdSettings, eq(householdSettings.householdId, organization.id))
      .where(eq(organization.id, who.householdId))
      .limit(1),
    householdMembers(who.householdId),
    aiRouteFor(who),
  ])
  return {
    user: { id: who.userId, name: who.name, email: who.email, image: members.find((row) => row.userId === who.userId)?.image ?? null },
    household: {
      id: who.householdId,
      name: household?.name ?? "Household",
      currency: household?.currency ?? "EUR",
      shareNewAccounts: household?.shareNewAccounts ?? true,
      aiCategorize: household?.aiCategorize ?? true,
      aiRoute: ai?.route ?? null,
    },
    role: who.role,
    members: members.map((row) => ({ ...row, role: row.role === "owner" ? "owner" : "member" })),
    email: Boolean(useRuntimeConfig().public.email),
    ai: Boolean(ai),
  }
})
