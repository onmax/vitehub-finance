import { and, eq, gt, inArray, max, or } from "drizzle-orm"
import { defineHandler } from "h3"
import { db } from "vite-hub/database"
import type { SyncStatus } from "#shared/api"
import { connection, financialAccount, syncRun } from "../../databases/default"
import { scopeOf, visibleAccounts } from "../../utils/access"
import { requireMember } from "../../utils/identity"
import { needsAttention } from "../../utils/overview"

/** A run older than this that never finished died with its Worker; it isn't syncing any more. */
const STALE_MS = 15 * 60 * 1000

/**
 * The caller's syncing at a glance, for the sidebar: running syncs, connections that need someone, the last sync. In the
 * personal view (`?scope=me`), only their own connections.
 */
export default defineHandler(async (event): Promise<SyncStatus> => {
  const who = await requireMember(event)
  const scope = scopeOf(event)
  const shared = db
    .select({ id: financialAccount.connectionId })
    .from(financialAccount)
    .where(and(visibleAccounts(who, scope), eq(financialAccount.visibility, "household")))
  const [connections, attention] = await Promise.all([
    db
      .select({
        id: connection.id,
        name: connection.name,
        provider: connection.provider,
        lastSyncedAt: connection.lastSyncedAt,
        startedAt: max(syncRun.startedAt),
      })
      .from(connection)
      .leftJoin(syncRun, and(eq(syncRun.connectionId, connection.id), eq(syncRun.status, "running"), gt(syncRun.startedAt, new Date(Date.now() - STALE_MS))))
      .where(and(eq(connection.householdId, who.householdId), or(eq(connection.ownerId, who.userId), scope === "household" ? inArray(connection.id, shared) : undefined)))
      .groupBy(connection.id),
    needsAttention(who, scope),
  ])
  const syncing = connections.flatMap(({ id, name, provider, startedAt }) => startedAt ? [{ id, name, provider, startedAt: startedAt.toISOString() }] : [])
  const lastSyncedAt = connections.map((row) => row.lastSyncedAt?.toISOString()).filter((at): at is string => Boolean(at)).sort().at(-1) ?? null
  return { syncing, attention, lastSyncedAt, connections: connections.length }
})
