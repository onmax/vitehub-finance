import { index, integer, primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core"
import type { TransactionEvent } from "../../../shared/review"
import { user } from "./auth"
import { category, transaction } from "./finance"

export const transactionReview = sqliteTable("transaction_review", {
  transactionId: text("transaction_id").primaryKey().references(() => transaction.id, { onDelete: "cascade" }),
  reviewedAt: integer("reviewed_at", { mode: "timestamp_ms" }),
  reviewedBy: text("reviewed_by").references(() => user.id, { onDelete: "set null" }),
  assignedTo: text("assigned_to").references(() => user.id, { onDelete: "set null" }),
  reimbursementOf: text("reimbursement_of").references(() => transaction.id, { onDelete: "set null" }),
  revision: text("revision").notNull(),
}, (table) => [
  index("transaction_review_assigned_idx").on(table.assignedTo),
  index("transaction_review_reimbursement_idx").on(table.reimbursementOf),
  index("transaction_review_reviewer_idx").on(table.reviewedBy),
])

/** The parts of a split transaction. They add up to its amount, which server/utils/transactions.ts checks. */
export const transactionSplit = sqliteTable("transaction_split", {
  transactionId: text("transaction_id").notNull().references(() => transaction.id, { onDelete: "cascade" }),
  position: integer("position").notNull(),
  categoryId: text("category_id").references(() => category.id, { onDelete: "set null" }),
  amountMinor: integer("amount_minor").notNull(),
}, table => [
  primaryKey({ columns: [table.transactionId, table.position] }),
  index("transaction_split_category_idx").on(table.categoryId),
])

export const transactionActivity = sqliteTable("transaction_activity", {
  id: integer("id").primaryKey(),
  transactionId: text("transaction_id").notNull().references(() => transaction.id, { onDelete: "cascade" }),
  userId: text("user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
  event: text("event", { mode: "json" }).notNull().$type<TransactionEvent>(),
}, table => [index("transaction_activity_subject").on(table.transactionId, table.id), index("transaction_activity_user_idx").on(table.userId)])
