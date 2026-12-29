// Money moved between a household's own accounts is neither spending nor income. Pure logic: which rows are such moves,
// and which outflow pairs with which inflow. server/utils/transfers.ts reads and writes the database around it.

interface TransferCandidate {
  id: string
  accountId: string
  ownerId: string
  /** On a private account, or hidden: pairs only with accounts of the same owner, so a pair never hints at it. */
  private: boolean
  /** The account owner's name: a payment to or from yourself is a move between your accounts. */
  ownerName?: string | null
  date: string
  amountMinor: number
  currency: string
  description: string
  counterparty: string | null
  /** A provider or an existing transfer category identifies this movement. */
  transfer?: boolean
}

const DAY_MS = 86_400_000
/** The same move booked on two accounts can land a few days apart (weekends, card settlement). */
export const PAIR_DAYS = 4
/** Across currencies the bank's rate differs from today's ECB rate: 5% covers card spreads and months of drift. */
const FX_TOLERANCE = 0.05

/**
 * Rows that say they are a move between your own money, whatever the other side: currency exchanges inside one bank,
 * top-ups from your own card, pockets and vaults, and deposits at brokers and crypto exchanges (still your money).
 */
const PATTERNS = [
  /^exchanged (to|from) [a-z]{3}\b/i,
  /^(top-up|top up|topup) (by|from)\b/i,
  /\b(to|from) (pocket|vault|savings vault|savings pocket)\b/i,
  /\b(transfer|traspaso|transferencia) (to|from|between|entre) (own|my|your|mis|cuentas propias)\b/i,
  /\b(traspaso|transferencia) (a|desde|de) (la )?cuenta (propia|com[uú]n|ahorro|n[oó]mina|naranja)\b/i,
  // Paying off a credit card moves money from the current account to the card's.
  /\b(liquidaci[oó]n|pago liquidaci[oó]n) (de )?(la )?tarjeta\b|\bcredit card (payment|repayment)\b/i,
  /\b(ibkr|interactive brokers|degiro|trade republic|scalable capital|myinvestor|indexa capital|bitvavo|kraken|coinbase|binance)\b/i,
]

const words = (text: string) =>
  text
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean)

/** Every word of the owner's name appears in the text: "Payment from Alex Javier Moreno Ruiz" for Álex Moreno Ruíz. */
function namesOwnerWords(text: string, name: string[]) {
  if (name.length < 2) return false
  const present = new Set(words(text))
  return name.every((word) => present.has(word))
}

/** A refund names you as its counterparty, but it is money back from a shop. */
const REFUND = /^(refund|reembolso|devoluci[oó]n|rückerstattung|återbetalning)\b/i

function matchesTransfer(
  row: Pick<TransferCandidate, "description" | "counterparty" | "ownerName" | "transfer">,
  ownerWordsCache?: Map<string, string[]>,
) {
  if (row.transfer) return true
  const text = `${row.description}\n${row.counterparty ?? ""}`
  if (REFUND.test(row.description.trim())) return false
  if (PATTERNS.some((pattern) => pattern.test(text))) return true
  const owner = row.ownerName
  if (!owner) return false
  let ownerWords = ownerWordsCache?.get(owner)
  if (!ownerWords) {
    ownerWords = words(owner)
    ownerWordsCache?.set(owner, ownerWords)
  }
  return namesOwnerWords(text, ownerWords)
}

export function looksLikeTransfer(row: Pick<TransferCandidate, "description" | "counterparty" | "ownerName" | "transfer">) {
  return matchesTransfer(row)
}

interface IndexedInflow {
  row: TransferCandidate
  order: number
  hinted: boolean
  base?: number
}

/**
 * Pairs each outflow with at most one inflow on another account: same amount in the same currency, or within
 * `FX_TOLERANCE` once both are in the household's currency, at most `PAIR_DAYS` apart, and at least one side reads like
 * a transfer (two unrelated payments of about the same amount stay apart). Larger moves pair first, and each picks the
 * closest amount, then the closest day. `toBase` converts minor units to the household currency.
 */
export function pairTransfers(rows: TransferCandidate[], toBase: (minor: number, currency: string) => number) {
  const dayCache = new Map<string, number>()
  const dayOf = (date: string) => {
    let day = dayCache.get(date)
    if (day === undefined) {
      day = Math.round(Date.parse(`${date}T00:00:00Z`) / DAY_MS)
      dayCache.set(date, day)
    }
    return day
  }

  const ownerWordsCache = new Map<string, string[]>()
  const inflowsByDay = new Map<number, {
    currency: string | undefined
    rows: IndexedInflow[]
    amounts?: Map<number, IndexedInflow[]>
  }>()
  const outflows: Array<{ row: TransferCandidate; hinted: boolean }> = []
  let inflowOrder = 0

  for (const row of rows) {
    if (row.amountMinor === 0) continue
    const isHinted = matchesTransfer(row, ownerWordsCache)
    if (row.amountMinor > 0) {
      const day = dayOf(row.date)
      let bucket = inflowsByDay.get(day)
      if (!bucket) {
        bucket = { currency: row.currency, rows: [] }
        inflowsByDay.set(day, bucket)
      }
      if (bucket.currency !== row.currency) bucket.currency = undefined
      bucket.rows.push({ row, order: inflowOrder++, hinted: isHinted })
    } else {
      outflows.push({ row, hinted: isHinted })
    }
  }

  outflows.sort((a, b) => a.row.amountMinor - b.row.amountMinor)
  const used = new Set<string>()
  const pairs: Array<{ out: TransferCandidate; in: TransferCandidate }> = []

  for (const { row: out, hinted: outHinted } of outflows) {
    const outDay = dayOf(out.date)
    let outBase: number | undefined
    let best: { row: TransferCandidate; order: number; gap: number; days: number } | null = null

    for (let day = outDay - PAIR_DAYS; day <= outDay + PAIR_DAYS; day++) {
      const bucket = inflowsByDay.get(day)
      if (!bucket) continue
      // Mixed days and FX matches need the full day in input order. Otherwise only exact amounts can pair.
      let candidates = bucket.rows
      if (bucket.currency === out.currency) {
        bucket.amounts ??= Map.groupBy(bucket.rows, ({ row }) => row.amountMinor)
        const exact = bucket.amounts.get(-out.amountMinor)
        if (!exact) continue
        candidates = exact
      }
      const days = Math.abs(day - outDay)
      for (const candidate of candidates) {
        const inflow = candidate.row
        if (!outHinted && !candidate.hinted) continue
        if (inflow.currency === out.currency && inflow.amountMinor !== -out.amountMinor) continue
        if (used.has(inflow.id) || inflow.accountId === out.accountId) continue
        if ((out.private || inflow.private) && out.ownerId !== inflow.ownerId) continue
        let gap = 0
        if (inflow.currency !== out.currency) {
          outBase ??= toBase(-out.amountMinor, out.currency)
          candidate.base ??= toBase(inflow.amountMinor, inflow.currency)
          gap = Math.abs(candidate.base - outBase) / Math.max(candidate.base, outBase, 1)
          if (gap > FX_TOLERANCE) continue
        }
        if (
          !best ||
          gap < best.gap ||
          (gap === best.gap && (days < best.days || (days === best.days && candidate.order < best.order)))
        ) {
          best = { row: inflow, order: candidate.order, gap, days }
        }
      }
    }
    if (!best) continue
    used.add(best.row.id)
    pairs.push({ out, in: best.row })
  }
  return pairs
}
