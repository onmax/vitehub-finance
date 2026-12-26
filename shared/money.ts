// Money is integer minor units (cents) everywhere outside the UI; these turn it into text and back.

/** Currencies a household keeps its totals in, and a person can see amounts in: all have daily ECB rates. */
export const CURRENCIES = ["EUR", "USD", "GBP", "CHF", "SEK", "NOK", "DKK", "PLN", "CZK", "MXN", "JPY"] as const
export type Currency = (typeof CURRENCIES)[number]
export const isCurrency = (value: unknown): value is Currency => typeof value === "string" && (CURRENCIES as readonly string[]).includes(value)

// Only cache Intl metadata. Providers can supply currencies beyond the household list.
const CACHE_LIMIT = 64
const digitsByCurrency = new Map<string, number>()
const formatters = new Map<string, Intl.NumberFormat>()

/** Digits after the decimal point for a currency: 0 for JPY, 2 for EUR. */
export function currencyDigits(currency: string) {
  const cached = digitsByCurrency.get(currency)
  if (cached !== undefined) return cached
  const digits = new Intl.NumberFormat("en", { style: "currency", currency }).resolvedOptions().maximumFractionDigits ?? 2
  if (digitsByCurrency.size >= CACHE_LIMIT) digitsByCurrency.clear()
  digitsByCurrency.set(currency, digits)
  return digits
}

export const toMinor = (amount: number, currency = "EUR") => Math.round(amount * 10 ** currencyDigits(currency))
export const fromMinor = (minor: number, currency = "EUR") => minor / 10 ** currencyDigits(currency)

/**
 * Converts minor units with a table of rates into `to` (units of each currency per one `to`, as the ECB publishes them),
 * minding that JPY has no cents and EUR two. Null when the table has no rate for `from`.
 */
export function convertWithRates(rates: Record<string, number>, minor: number, from: string, to: string): number | null {
  if (from === to) return minor
  const rate = rates[from]
  return rate ? toMinor(fromMinor(minor, from) / rate, to) : null
}

/**
 * Parses "1.234,56", "1,234.56", "-12.5", "€ 3,00", "(4.20)" into a number, or null. With both separators the last one
 * is decimal. A repeated separator groups thousands. A single one before three digits also groups thousands
 * unless the currency itself uses three decimals.
 */
export function parseAmount(input: string, digitsAfterDecimal = 2): number | null {
  const trimmed = input.trim().replaceAll("−", "-")
  const cleaned = trimmed.replace(/[^\d,.\-]/g, "")
  if (!/\d/.test(cleaned)) return null
  const negative = cleaned.startsWith("-") || cleaned.endsWith("-") || /^\(.*\)$/.test(trimmed)
  const digits = cleaned.replace(/-/g, "")
  const lastSep = Math.max(digits.lastIndexOf(","), digits.lastIndexOf("."))
  let isDecimal = false
  if (lastSep !== -1) {
    const sep = digits[lastSep]!
    const other = sep === "," ? "." : ","
    const after = digits.slice(lastSep + 1)
    isDecimal = digits.includes(other) || (digits.indexOf(sep) === lastSep && (after.length !== 3 || digitsAfterDecimal === 3))
  }
  const integer = (isDecimal ? digits.slice(0, lastSep) : digits).replace(/[,.]/g, "")
  const value = Number(isDecimal ? `${integer}.${digits.slice(lastSep + 1)}` : integer)
  if (!Number.isFinite(value)) return null
  return negative ? -value : value
}

export interface FormatMoneyOptions {
  /** Always show + or − (for amounts in a list). */
  signed?: boolean
  /** Drop the cents for large, glanceable numbers. */
  compact?: boolean
  locale?: string
}

export function formatMoney(minor: number, currency = "EUR", options: FormatMoneyOptions = {}) {
  const value = fromMinor(minor, currency)
  const key = `${currency}:${!!options.signed}:${!!options.compact}:${JSON.stringify(options.locale)}`
  let formatter = formatters.get(key)
  if (!formatter) {
    formatter = new Intl.NumberFormat(options.locale, {
      style: "currency",
      useGrouping: "always",
      currency,
      signDisplay: options.signed ? "exceptZero" : "auto",
      maximumFractionDigits: options.compact ? 0 : undefined,
      minimumFractionDigits: options.compact ? 0 : undefined,
    })
    if (formatters.size >= CACHE_LIMIT) formatters.clear()
    formatters.set(key, formatter)
  }
  // A true minus sign (U+2212) reads better next to figures than a hyphen.
  return formatter.format(value).replace("-", "−")
}
