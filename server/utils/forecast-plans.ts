import { and, eq, inArray, or } from 'drizzle-orm'
import { db } from 'vite-hub/database'
import * as v from 'valibot'
import type { ForecastScenario } from '#shared/forecast'
import type { SavedForecastPlan } from '#shared/planning'
import { recurring } from '../databases/default/index'
import { forecastPlan } from '../databases/default/planning'
import { requireAccount, visibleAccountIds } from './access'
import { chunks } from './finance-lifecycle'
import { HTTPError } from './http-error'
import type { Member } from './identity'

export { PlanBody } from '#shared/planning-validation'
import { PlanBody } from '#shared/planning-validation'

/** The account of each recurring payment these scenarios skip, by its id. One that's gone, or another household's, has none. */
async function skippedAccounts(who: Member, scenarios: ForecastScenario[]) {
  const skipped = [...new Set(scenarios.flatMap(scenario => scenario.skip))]
  const series = await Promise.all(chunks(skipped).map(ids => db.select({ id: recurring.id, accountId: recurring.accountId }).from(recurring).where(and(eq(recurring.householdId, who.householdId), inArray(recurring.id, ids)))))
  return new Map(series.flat().map(row => [row.id, row.accountId]))
}

/** Every account a scenario names, or null when it skips a recurring payment that's gone. */
function referencedAccounts(scenario: ForecastScenario, accountOf: Map<string, string>) {
  const skipped = scenario.skip.map(id => accountOf.get(id))
  if (skipped.includes(undefined)) return null
  return [...new Set([scenario.accountId, scenario.oneOff?.accountId, ...(scenario.events ?? []).map(event => event.accountId), ...skipped].filter((id): id is string => !!id))]
}

const present = (row: typeof forecastPlan.$inferSelect): SavedForecastPlan => ({ id: row.id, name: row.name, ownerId: row.ownerId, visibility: row.visibility, scenario: row.scenario, updatedAt: row.updatedAt.toISOString() })

export async function listForecastPlans(who: Member) {
  const rows = await db.select().from(forecastPlan).where(and(eq(forecastPlan.householdId, who.householdId), or(eq(forecastPlan.ownerId, who.userId), eq(forecastPlan.visibility, 'household'))))
  const visible = new Set(await visibleAccountIds(who))
  const accountOf = await skippedAccounts(who, rows.map(row => row.scenario))
  // Recheck every read: an account can become private after the plan was shared.
  return rows.filter(row => referencedAccounts(row.scenario, accountOf)?.every(id => visible.has(id))).map(present)
}

export async function saveForecastPlan(who: Member, input: v.InferOutput<typeof PlanBody>, id?: string) {
  const ids = referencedAccounts(input.scenario, await skippedAccounts(who, [input.scenario]))
  if (!ids) throw new HTTPError({ status: 404, statusText: 'No such recurring payment.' })
  for (const accountId of ids) {
    const account = await requireAccount(who, accountId)
    if (input.visibility === 'household' && account.visibility !== 'household') throw new HTTPError({ status: 400, statusText: 'Shared plans require shared accounts.' })
  }
  if (id) {
    const [row] = await db.select().from(forecastPlan).where(and(eq(forecastPlan.id, id), eq(forecastPlan.householdId, who.householdId), eq(forecastPlan.ownerId, who.userId)))
    if (!row) throw new HTTPError({ status: 404, statusText: 'No such forecast plan.' })
    const [saved] = await db.update(forecastPlan).set({ ...input, updatedAt: new Date() }).where(eq(forecastPlan.id, id)).returning()
    return present(saved!)
  }
  const [saved] = await db.insert(forecastPlan).values({ ...input, id: crypto.randomUUID(), householdId: who.householdId, ownerId: who.userId }).returning()
  return present(saved!)
}

export async function deleteForecastPlan(who: Member, id: string) {
  await db.delete(forecastPlan).where(and(eq(forecastPlan.id, id), eq(forecastPlan.householdId, who.householdId), eq(forecastPlan.ownerId, who.userId)))
}
