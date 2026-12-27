// Keyset cursors for lists ordered by date desc, id desc: base64url of `date|id` with an optional search hint.
import { isIsoDate } from "./dates"

interface Cursor {
  date: string
  id: string
  manyMatches?: boolean
}

const toBase64Url = (text: string) => btoa(text).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
const fromBase64Url = (text: string) => atob(text.replace(/-/g, "+").replace(/_/g, "/"))

export const encodeCursor = (cursor: Cursor) => toBase64Url(`${cursor.date}|${cursor.id}${cursor.manyMatches ? "|many" : ""}`)

/** Null for anything that isn't a cursor this server made, so a bad one restarts the list instead of failing. */
export function decodeCursor(value: string | null | undefined): Cursor | null {
  if (!value || value.length > 200) return null
  try {
    const text = fromBase64Url(value)
    const [date, id, hint, ...extra] = text.split("|")
    if (!date || !id || !isIsoDate(date) || !/^[\w-]{1,100}$/.test(id)) return null
    if (extra.length || (hint !== undefined && hint !== "many")) return null
    return { date, id, manyMatches: hint === "many" }
  } catch {
    return null
  }
}
