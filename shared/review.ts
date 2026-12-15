export interface TransactionSplit {
  categoryId: string | null
  amountMinor: number
}

export interface TransactionReviewState {
  reviewedAt: string | null
  reviewedBy: string | null
  assignedTo: string | null
  splits: TransactionSplit[]
  reimbursementOf: string | null
  revision: string
}

export interface TransactionBulkResult {
  items: import("./api").Transaction[]
  undoToken: string
}

export type TransactionEvent = import("whoacted").Action<"imported" | "edited" | "undone">

export interface TransactionActivity {
  action: TransactionEvent["action"]
  author: string
  at: number
  model?: string
  link: string | null
}
