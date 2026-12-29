import { eq } from "drizzle-orm"
import { db } from "vite-hub/database"
import { sendQueue } from "vite-hub/queue"
import { syncRun } from "../databases/default"
import type { SyncTrigger } from "../utils/sync"

/**
 * Cloudflare: one Queue message per connection, so a slow bank never holds up the others and failures retry. The run is
 * saved as running before the message goes out, so the browser follows the sync while it waits in the Queue.
 */
export async function dispatchSync(connectionId: string, trigger: SyncTrigger, swept = false) {
  const runId = crypto.randomUUID()
  await db.insert(syncRun).values({ id: runId, connectionId, trigger, status: "running" })
  const [error] = await sendQueue("sync", { connectionId, trigger, runId, swept })
  if (!error) return
  await db.delete(syncRun).where(eq(syncRun.id, runId))
  throw error
}
