import { getColumns, sql, type InferInsertModel, type SQL } from "drizzle-orm"
import type { SQLiteTable } from "drizzle-orm/sqlite-core"
import type { BatchItem } from "drizzle-orm/batch"
import { db } from "vite-hub/database"

const BATCH_STATEMENTS = 100

/** Runs independent writes as one D1 round trip per 100 statements; each batch is one transaction. Returns each write's result. */
export async function writeBatches(writes: Array<BatchItem<"sqlite">>) {
  const results: unknown[] = []
  for (let index = 0; index < writes.length; index += BATCH_STATEMENTS) {
    const [first, ...rest] = writes.slice(index, index + BATCH_STATEMENTS)
    results.push(...(await db.batch([first!, ...rest])))
  }
  return results
}

/** INSERT … SELECT for a queued write. Keep Drizzle's JSON and timestamp encoders and let omitted columns use their defaults. */
export function guardedRows<T extends SQLiteTable>(table: T, keys: readonly (keyof InferInsertModel<T> & string)[], rows: InferInsertModel<T>[], guard: SQL) {
  const columns = getColumns(table)
  const values = rows.map((row) => sql`${keys.map(key => sql.param(row[key] ?? null, columns[key]))}`)
  return sql`select * from (values ${sql.join(values, sql`, `)}) where ${guard}`
}
