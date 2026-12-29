import type { TransactionPage } from "#shared/api"

/** How long later pages repeat the totals of the page that summed them. */
const TOTALS_FOR = 10 * 60 * 1000

/** What the totals depend on, as a short digest: whoever sends a cursor with anything else gets fresh totals. */
export async function totalsKey(parts: unknown) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(parts)))
  return Array.from(new Uint8Array(digest, 0, 8), (byte) => byte.toString(16).padStart(2, "0")).join("")
}

/**
 * search_transactions' cursor: the list's own cursor, then the totals, so reading a whole ledger sums it once instead
 * of on every page. The caller already has these figures, and can only change what they see themselves.
 */
export const joinCursor = (position: string, { inMinor, outMinor, count }: TransactionPage["totals"], at: number, key: string) =>
  [position, inMinor, outMinor, count, at, key].join(".")

/** The list's cursor, plus the totals when they are recent and were summed for the same `key`. */
export function splitCursor(cursor: string | undefined, key: string) {
  const [position, ...rest] = cursor?.split(".") ?? []
  const [inMinor, outMinor, count, at] = rest.slice(0, 4).map(Number)
  const age = Date.now() - at!
  const usable = rest.length === 5 && rest[4] === key && age >= 0 && age < TOTALS_FOR && [inMinor, outMinor, count].every(Number.isSafeInteger)
  return { position, summed: usable ? { totals: { inMinor: inMinor!, outMinor: outMinor!, count: count!, excluded: 0 }, at: at! } : undefined }
}
