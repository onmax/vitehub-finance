import { sql } from "drizzle-orm"
import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core"
import type { TransactionEvent, TransactionSplit } from "../../../shared/review"
import { user } from "./auth"
import { transaction } from "./finance"

export const transactionReview = sqliteTable("transaction_review", {
  transactionId: text("transaction_id").primaryKey().references(() => transaction.id, { onDelete: "cascade" }),
  reviewedAt: integer("reviewed_at", { mode: "timestamp_ms" }),
  reviewedBy: text("reviewed_by").references(() => user.id, { onDelete: "set null" }),
  assignedTo: text("assigned_to").references(() => user.id, { onDelete: "set null" }),
  splits: text("splits", { mode: "json" }).$type<TransactionSplit[]>(),
  reimbursementOf: text("reimbursement_of").references(() => transaction.id, { onDelete: "set null" }),
  revision: text("revision").notNull(),
  // The transaction's account, which never changes, so a split can be found by account. Empty when the writer didn't
  // set it (a Worker from before this column): readers of the index must include those rows too.
  accountId: text("account_id").notNull().default(""),
}, (table) => [
  index("transaction_review_assigned_idx").on(table.assignedTo),
  index("transaction_review_reimbursement_idx").on(table.reimbursementOf),
  index("transaction_review_reviewer_idx").on(table.reviewedBy),
  index("transaction_review_split_account_idx").on(table.accountId).where(sql`${table.splits} is not null`),
])

export const transactionActivity = sqliteTable("transaction_activity", {
  id: integer("id").primaryKey(),
  transactionId: text("transaction_id").notNull().references(() => transaction.id, { onDelete: "cascade" }),
  userId: text("user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
  event: text("event", { mode: "json" }).notNull().$type<TransactionEvent>(),
}, table => [index("transaction_activity_subject").on(table.transactionId, table.id), index("transaction_activity_user_idx").on(table.userId)])
