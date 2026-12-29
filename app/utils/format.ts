// Dates and times for people: "Today", "Yesterday", "12 Oct", "3 min ago". Transactions, snapshots, and recurring rows
// carry `YYYY-MM-DD` strings; timestamps (last sync, sessions) are ISO strings. Everything formats with the
// active language through Intl.

import { activeLocale, currentFormatLocale as locale } from "../lib/i18n"

// Read the reactive locale on every call, even when reusing the formatter.
function localized<T>(create: (language: string) => T) {
  let cached: { language: string, value: T } | undefined
  return () => {
    const language = locale()
    if (cached?.language !== language) cached = { language, value: create(language) }
    return cached.value
  }
}

const relativeTime = localized(language => new Intl.RelativeTimeFormat(language, { numeric: "auto", style: "long" }))
const numbers = localized(language => new Intl.NumberFormat(language))
const quantities = localized(language => new Intl.NumberFormat(language, { maximumSignificantDigits: 8 }))
const percentages = localized(() => new Map<string, Intl.NumberFormat>())
const decimalMark = localized(() => numbers().formatToParts(1.5).find(part => part.type === "decimal")?.value ?? ".")

/** An asset's name for people: a metal's in the active language (XAG is "Plata" in Spanish), otherwise the provider's. */
export function assetName(symbol: string, name: string | null) {
  const metal = /^X(AU|AG|PT|PD)$/.test(symbol) ? new Intl.DisplayNames([locale()], { type: "currency", fallback: "none" }).of(symbol) : undefined
  return metal ? metal.charAt(0).toLocaleUpperCase(locale()) + metal.slice(1) : name
}

/** A fund's code rather than a ticker: an ISIN, or Morningstar's id for a pension plan without one (MyInvestor). */
export const isFundCode = (symbol: string) => /^[A-Z]{2}[A-Z0-9]{9}\d$/.test(symbol) || /^(F0|0P)[A-Z0-9]{8}$/.test(symbol)

/**
 * An exact decimal string of coins ("1234567.89012") with the language's grouping and decimal mark, every digit kept:
 * a double would round a large stake's last decimals. `maxDecimals` trims (never rounds up) long fractions.
 */
export function formatCoins(amount: string, maxDecimals = 8) {
  const [whole = "0", fraction = ""] = amount.replace(/^-/, "").split(".")
  const grouped = numbers().format(BigInt(whole))
  const kept = fraction.slice(0, maxDecimals).replace(/0+$/, "")
  return `${amount.startsWith("-") ? "−" : ""}${grouped}${kept ? `${decimalMark()}${kept}` : ""}`
}

/** A `YYYY-MM-DD` day as a local date, without the UTC shift `new Date("2026-10-12")` would apply. */
export function parseDay(day: string) {
  const [year, month, date] = day.split("-").map(Number)
  return new Date(year!, (month ?? 1) - 1, date ?? 1)
}

export function toDay(date: Date) {
  const pad = (value: number) => String(value).padStart(2, "0")
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

export const today = () => toDay(new Date())

export function addDays(day: string, days: number) {
  const date = parseDay(day)
  date.setDate(date.getDate() + days)
  return toDay(date)
}

/** Whole days from today to `day`: 0 today, 1 tomorrow, −1 yesterday. */
export function daysFromToday(day: string) {
  return dayOffset(parseDay(day), new Date())
}

function dayOffset(date: Date, now: Date) {
  return Math.round((date.getTime() - now.setHours(0, 0, 0, 0)) / 86_400_000)
}

function localDateFormat(options: () => Intl.DateTimeFormatOptions) {
  const formatter = localized(language => new Intl.DateTimeFormat(language, { ...options(), timeZone: "UTC" }))
  return (date: Date) => {
    // Intl captures the device zone at construction. Copy local fields on each call so travel and DST still work.
    const local = new Date(0)
    local.setUTCFullYear(date.getFullYear(), date.getMonth(), date.getDate())
    local.setUTCHours(date.getHours(), date.getMinutes())
    return formatter().format(local)
  }
}

const dayOptions = (): Intl.DateTimeFormatOptions => ({ day: "numeric", month: activeLocale.value === "es" ? "long" : "short" })
const dayOnly = localDateFormat(dayOptions)
const dayWithYear = localDateFormat(() => ({ ...dayOptions(), year: "numeric" }))
const dayWithTime = localDateFormat(() => ({ ...dayOptions(), hour: "2-digit", minute: "2-digit" }))
const shortMonth = localDateFormat(() => ({ month: "short" }))
const shortMonthWithYear = localDateFormat(() => ({ month: "short", year: "numeric" }))
const longMonthWithYear = localDateFormat(() => ({ month: "long", year: "numeric" }))

/** "Today", "Yesterday", "Tomorrow", "12 Oct", or "12 Oct 2025" outside this year. */
export function formatDay(day: string, { relative = true }: { relative?: boolean } = {}) {
  const date = parseDay(day)
  const now = new Date()
  if (relative) {
    const offset = dayOffset(date, now)
    if (offset === 0) return translate('today')
    if (offset === -1) return translate('yesterday')
    if (offset === 1) return translate('tomorrow')
  }
  return date.getFullYear() === now.getFullYear() ? dayOnly(date) : dayWithYear(date)
}

/** "12 Oct 2026". */
export function formatDate(value: string | Date) {
  const date = typeof value === "string" ? (/^\d{4}-\d{2}-\d{2}$/.test(value) ? parseDay(value) : new Date(value)) : value
  return dayWithYear(date)
}

/** "October 2026" for `2026-10`. */
export function formatMonth(month: string, style: "long" | "short" = "long") {
  const date = parseDay(`${month}-01`)
  if (style === "long") return longMonthWithYear(date)
  const sameYear = date.getFullYear() === new Date().getFullYear()
  return sameYear ? shortMonth(date) : shortMonthWithYear(date)
}

export const currentMonth = () => today().slice(0, 7)

export function addMonths(month: string, months: number) {
  const date = parseDay(`${month}-01`)
  date.setMonth(date.getMonth() + months)
  return toDay(date).slice(0, 7)
}

/** The quick ranges of a date filter as of `day`. Ask again when the filter opens: a tab outlives its day. */
export function datePresets(day = today()) {
  const month = day.slice(0, 7)
  const lastMonth = addMonths(month, -1)
  return [
    { key: "thisMonth", from: `${month}-01`, to: "" },
    { key: "lastMonth", from: `${lastMonth}-01`, to: addDays(`${month}-01`, -1) },
    { key: "last30Days", from: addDays(day, -29), to: "" },
    { key: "last90Days", from: addDays(day, -89), to: "" },
    { key: "thisYear", from: `${month.slice(0, 4)}-01-01`, to: "" },
  ] as const
}

/** "just now", "5 min ago", "3 hours ago", "2 days ago"; older than a week reads as a date. */
export function timeAgo(value: string | Date | null | undefined) {
  if (!value) return translate("never")
  const date = typeof value === "string" ? new Date(value) : value
  const seconds = Math.round((date.getTime() - Date.now()) / 1000)
  const abs = Math.abs(seconds)
  if (abs < 45) return translate('justNow')
  if (abs >= 7 * 86_400) return formatDate(date)
  const format = relativeTime()
  if (abs < 3600) return format.format(Math.round(seconds / 60), "minute")
  if (abs < 86_400) return format.format(Math.round(seconds / 3600), "hour")
  return format.format(Math.round(seconds / 86_400), "day")
}

/** "12 Oct, 14:05" for a timestamp. */
export function formatDateTime(value: string | Date) {
  const date = typeof value === "string" ? new Date(value) : value
  return dayWithTime(date)
}

/** Two letters for a monogram: "Mercadona" → "ME", "Lucía Martín" → "LM". */
export function initials(text: string) {
  const words = text
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .split(/\s+/)
    .filter(Boolean)
  if (words.length === 0) return "?"
  if (words.length === 1) return words[0]!.slice(0, 2).toUpperCase()
  return (words[0]![0]! + words[1]![0]!).toUpperCase()
}

/** "12.4%" with a true minus; `null` when there is nothing to compare against. */
export function formatPercent(value: number | null, { signed = false, digits = 0 } = {}) {
  if (value === null || !Number.isFinite(value)) return null
  const formats = percentages()
  const key = `${signed}:${digits}`
  let formatter = formats.get(key)
  if (!formatter) {
    formatter = new Intl.NumberFormat(locale(), {
      style: "percent",
      maximumFractionDigits: digits,
      signDisplay: signed ? "exceptZero" : "auto",
    })
    formats.set(key, formatter)
  }
  return formatter.format(value).replace("-", "−")
}

export const formatQuantity = (value: number) => quantities().format(value)

export const formatCount = (value: number) => numbers().format(value)

export const formatList = (items: string[]) => new Intl.ListFormat(locale(), { type: "conjunction" }).format(items)

/** A length of time in whole units, such as "30 days" or "1 year", in the person's language. */
export const formatDuration = (value: number, unit: "day" | "year") => new Intl.NumberFormat(locale(), { style: "unit", unit, unitDisplay: "long" }).format(value)
