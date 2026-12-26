export const IMPORT_LIMIT = 5000

/** Equal bank movements are numbered in statement order, including across requests. */
export function movementKey(date: string, amountMinor: number, description: string) {
  return `${date}|${amountMinor}|${description.toLowerCase().replace(/\s+/g, " ").trim()}`
}
