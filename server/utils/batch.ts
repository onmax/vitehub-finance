import type { BatchItem } from "drizzle-orm/batch"
import { db } from "vite-hub/database"

const BATCH_STATEMENTS = 100

/** Runs independent writes as one D1 round trip per 100 statements; each batch is one transaction. */
export async function writeBatches(writes: Array<BatchItem<"sqlite">>) {
  for (let index = 0; index < writes.length; index += BATCH_STATEMENTS) {
    const [first, ...rest] = writes.slice(index, index + BATCH_STATEMENTS)
    await db.batch([first!, ...rest])
  }
}
