import { log } from "evlog"
import { kv } from "vite-hub/kv"
import { useServerEnv } from "vite-hub/env"
import { currencyDigits } from "#shared/money"
import { USER_AGENT } from "../providers/types"
import { addDays } from "./dates"
import { rates } from "./fx"

/**
 * What one unit of a coin, a precious metal, or a fiat currency is worth, for holdings and wallet transactions. Coins come from CoinGecko's simple price API
 * (cached in KV for 10 minutes), and from Kraken's public ticker for the ones CoinGecko can't answer; metals (a troy
 * ounce) from gold-api.com's spot price in USD; fiat balances on exchanges (EUR, USD…) and the metals' USD from the
 * ECB rates in fx.ts. A symbol nobody knows prices at null and counts as 0: a sync never fails over a price.
 */
const TTL = 10 * 60 * 1000

// ISO 4217 codes exchanges hold as cash. Anything else is treated as a coin.
const FIAT = new Set(
  "EUR USD GBP CHF JPY CAD AUD NZD SEK NOK DKK PLN CZK HUF RON BGN TRY BRL MXN ARS CLP COP ZAR INR IDR KRW SGD HKD CNY THB MYR PHP ILS AED SAR".split(
    " ",
  ),
)

const isFiat = (symbol: string) => FIAT.has(symbol.toUpperCase())

/** Precious metals by their ISO 4217 code, priced per troy ounce. CoinGecko's symbol lookup would answer some token. */
export const METALS: Record<string, string> = { XAU: "Gold", XAG: "Silver", XPT: "Platinum", XPD: "Palladium" }

interface Cached {
  at: number
  price: number | null
}

async function coingecko(symbols: string[], currency: string): Promise<Record<string, number | null> | null> {
  const apiKey = useServerEnv().coingecko.apiKey?.unseal()
  const result: Record<string, number | null> = {}
  const vs = currency.toLowerCase()
  // Keep URLs short: CoinGecko answers a few dozen symbols per call comfortably.
  for (let index = 0; index < symbols.length; index += 40) {
    const batch = symbols.slice(index, index + 40)
    const url = `https://api.coingecko.com/api/v3/simple/price?symbols=${batch.map((symbol) => encodeURIComponent(symbol.toLowerCase())).join(",")}&vs_currencies=${vs}`
    try {
      const response = await fetch(url, {
        // Workers send no User-Agent by default, and CoinGecko's edge answers 403 without one.
        headers: { accept: "application/json", "user-agent": USER_AGENT, ...(apiKey ? { "x-cg-demo-api-key": apiKey } : {}) },
        signal: AbortSignal.timeout(8000),
      })
      if (!response.ok) throw new Error(`CoinGecko answered ${response.status}`)
      const answer = (await response.json()) as Record<string, Record<string, number> | undefined>
      // Keys come back lowercase, mostly: Polygon's is "POL".
      const body = Object.fromEntries(Object.entries(answer).map(([key, value]) => [key.toLowerCase(), value]))
      for (const symbol of batch) {
        const price = body[symbol.toLowerCase()]?.[vs]
        result[symbol] = typeof price === "number" && Number.isFinite(price) ? price : null
      }
    } catch (error) {
      log.warn({ action: "crypto-prices", provider: "coingecko", error: String(error) })
      return null
    }
  }
  return result
}

// Kraken names Bitcoin XBT; other common coins keep their tickers.
const KRAKEN_NAMES: Record<string, string> = { BTC: "XBT" }

// Kraken's full ticker uses internal pair keys. New markets (e.g. ETHCHF) use the plain pair.
const LEGACY_BASE: Record<string, string> = {
  XBT: "XXBT", ETH: "XETH", ETC: "XETC", LTC: "XLTC", MLN: "XMLN", XLM: "XXLM", XMR: "XXMR", XRP: "XXRP", ZEC: "XZEC", USDT: "USDT",
}

interface Ticker {
  c?: [string, string]
}

function lastTrade(ticker?: Ticker) {
  const value = Array.isArray(ticker?.c) ? ticker.c[0] : undefined
  return typeof value === "string" && value.trim() ? Number(value) : NaN
}

async function krakenTicker(pair?: string) {
  const query = pair ? `?pair=${encodeURIComponent(pair)}` : ""
  // One dropped snapshot can leave an entire account unpriced. Share the deadline across both attempts.
  const signal = AbortSignal.timeout(6000)
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const response = await fetch(`https://api.kraken.com/0/public/Ticker${query}`, {
        headers: { accept: "application/json", "user-agent": USER_AGENT },
        signal,
      })
      if (!response.ok) return null
      const body = (await response.json()) as { result?: Record<string, Ticker>; error?: string[] } | null
      if (!body || (body.error !== undefined && (!Array.isArray(body.error) || body.error.length))) return null
      const { result } = body
      if (!result || typeof result !== "object" || Array.isArray(result)) return null
      return Object.values(result).some(ticker => Number.isFinite(lastTrade(ticker))) ? result : null
    } catch (error) {
      if (pair || signal.aborted || !(error instanceof TypeError)) return null
    }
  }
  return null
}

/** An unknown pair rejects a comma-separated request. For large lookups read the whole market once. */
async function kraken(symbols: string[], currency: string): Promise<Record<string, number | null> | null> {
  const result: Record<string, number | null> = {}
  const bulk = symbols.length >= 10
  const market = bulk ? await krakenTicker() : null
  if (bulk && !market) return null
  for (const symbol of symbols) {
    const base = KRAKEN_NAMES[symbol] ?? symbol
    let ticker: Ticker | undefined
    if (market) {
      ticker = market[(base === "DOGE" ? "XDG" : base) + currency]
      if (!ticker && LEGACY_BASE[base]) ticker = market[LEGACY_BASE[base] + "Z" + currency]
    } else {
      ticker = Object.values((await krakenTicker(base + currency)) ?? {})[0]
    }
    const price = lastTrade(ticker)
    result[symbol] = Number.isFinite(price) && price > 0 ? price : null
  }
  return result
}

/** Spot prices per troy ounce from gold-api.com (no key), in USD, converted to `currency` at the ECB rate. */
async function metals(symbols: string[], currency: string): Promise<Record<string, number | null> | null> {
  const usd = currency === "USD" ? 1 : (await rates(currency)).USD
  if (!usd) return null
  const result: Record<string, number | null> = {}
  for (const symbol of symbols) {
    try {
      const response = await fetch(`https://api.gold-api.com/price/${symbol}`, {
        headers: { accept: "application/json", "user-agent": USER_AGENT },
        signal: AbortSignal.timeout(6000),
      })
      if (!response.ok) throw new Error(`gold-api.com answered ${response.status}`)
      const body = (await response.json()) as { price?: number }
      result[symbol] = typeof body.price === "number" && body.price > 0 ? body.price / usd : null
    } catch (error) {
      log.warn({ action: "metal-prices", provider: "gold-api", error: String(error) })
      return null
    }
  }
  return result
}

/** Prices per unit in major units of `currency` (12345.67), keyed by the symbols as given. */
export async function quotes(symbols: string[], currency: string): Promise<Record<string, number | null>> {
  const unique = [...new Set(symbols.map((symbol) => symbol.toUpperCase()))]
  const out: Record<string, number | null> = {}
  const fiat = unique.filter(isFiat)
  if (fiat.length) {
    const table = await rates(currency)
    for (const symbol of fiat) {
      const rate = symbol === currency ? 1 : table[symbol]
      out[symbol] = rate ? 1 / rate : null
    }
  }
  const coins = unique.filter((symbol) => !isFiat(symbol))
  const stale: Record<string, number | null> = {}
  const missing: string[] = []
  const cachedCoins = await Promise.all(coins.map(async (symbol) => [symbol, (await kv.get<Cached>(`price:${currency}:${symbol}`))[1]] as const))
  for (const [symbol, cached] of cachedCoins) {
    if (cached && Date.now() - cached.at < TTL) out[symbol] = cached.price
    else {
      if (cached) stale[symbol] = cached.price
      missing.push(symbol)
    }
  }
  const missingMetals = missing.filter((symbol) => symbol in METALS)
  const missingCoins = missing.filter((symbol) => !(symbol in METALS))
  if (missing.length) {
    const [metal, fresh] = await Promise.all([
      missingMetals.length ? metals(missingMetals, currency) : Promise.resolve<Record<string, number | null>>({}),
      missingCoins.length ? coingecko(missingCoins, currency) : Promise.resolve<Record<string, number | null>>({}),
    ])
    const unanswered = missingCoins.filter((symbol) => fresh?.[symbol] == null)
    const fallback = unanswered.length ? await kraken(unanswered, currency) : {}
    const writes: Promise<void>[] = []
    for (const symbol of missing) {
      const isMetal = symbol in METALS
      const price = (isMetal ? metal?.[symbol] : fresh?.[symbol] ?? fallback?.[symbol]) ?? null
      const answered = isMetal ? metal : fresh && fallback
      if (price !== null || answered) {
        out[symbol] = price
        writes.push(
          kv.set(`price:${currency}:${symbol}`, { at: Date.now(), price } satisfies Cached).then(([cacheError]) => {
            if (cacheError) console.warn("[finance] Couldn't cache a price.", cacheError.code)
          }),
        )
      } else {
        // An old price beats none while both sources are down.
        out[symbol] = stale[symbol] ?? null
      }
    }
    await Promise.all(writes)
  }
  return out
}

/**
 * Holdings with their price and value in `currency`. A holding with the provider's own quote (a broker's mark price)
 * keeps it, converted at the ECB rate; the rest are priced as coins. Values come from the exact price, not the rounded
 * per-unit one.
 */
export async function valueHoldings<H extends { symbol: string; quantity: number; quote?: { currency: string; price: number; value: number } }>(
  holdings: H[],
  currency: string,
) {
  const prices = await quotes(
    holdings.filter((holding) => !holding.quote).map((holding) => holding.symbol),
    currency,
  )
  const table = holdings.some((holding) => holding.quote) ? await rates(currency) : {}
  const scale = 10 ** currencyDigits(currency)
  return holdings.map((holding) => {
    if (holding.quote) {
      // `rates` gives units of each currency per unit of `currency`; an unknown one counts 1:1, like fx.ts.
      const rate = holding.quote.currency.toUpperCase() === currency ? 1 : (table[holding.quote.currency.toUpperCase()] ?? 1)
      return { ...holding, priceMinor: Math.round((holding.quote.price / rate) * scale), valueMinor: Math.round((holding.quote.value / rate) * scale) }
    }
    const price = prices[holding.symbol.toUpperCase()] ?? null
    return {
      ...holding,
      priceMinor: price === null ? null : Math.round(price * scale),
      valueMinor: price === null ? 0 : Math.round(holding.quantity * price * scale),
    }
  })
}

// CoinGecko's ids for the coins wallets hold. Its keyless API serves a year of daily prices per coin. Gold and silver
// take tokens backed by one troy ounce each (PAX Gold, Kinesis Silver), which follow spot within about 1%:
// gold-api.com's history needs a key.
const COINGECKO_IDS: Record<string, string> = {
  BTC: "bitcoin",
  ETH: "ethereum",
  SOL: "solana",
  XRP: "ripple",
  NIM: "nimiq-2",
  XAU: "pax-gold",
  XAG: "kinesis-silver",
}
const HISTORY_TTL = 12 * 60 * 60 * 1000

/** A coin's daily price in `currency` over the last year, by `YYYY-MM-DD` (the price at 00:00 UTC), cached in KV. */
async function dailyPrices(symbol: string, currency: string): Promise<Record<string, number> | null> {
  const id = COINGECKO_IDS[symbol]
  if (!id) return null
  const key = `price-history:${currency}:${symbol}`
  const [, cached] = await kv.get<{ at: number; prices: Record<string, number> }>(key)
  if (cached && Date.now() - cached.at < HISTORY_TTL) return cached.prices
  const apiKey = useServerEnv().coingecko.apiKey?.unseal()
  try {
    const response = await fetch(`https://api.coingecko.com/api/v3/coins/${id}/market_chart?vs_currency=${currency.toLowerCase()}&days=365&interval=daily`, {
      headers: { accept: "application/json", "user-agent": USER_AGENT, ...(apiKey ? { "x-cg-demo-api-key": apiKey } : {}) },
      signal: AbortSignal.timeout(8000),
    })
    if (!response.ok) throw new Error(`CoinGecko answered ${response.status}`)
    const body = (await response.json()) as { prices?: Array<[number, number]> }
    const prices: Record<string, number> = {}
    for (const [time, price] of body.prices ?? [])
      if (Number.isFinite(price) && price > 0) prices[new Date(time).toISOString().slice(0, 10)] ??= price
    const [cacheError] = await kv.set(key, { at: Date.now(), prices })
    if (cacheError) console.warn("[finance] Couldn't cache a price history.", cacheError.code)
    return prices
  } catch (error) {
    console.warn(`[finance] Price history for ${symbol} unavailable`, error)
    return cached?.prices ?? null
  }
}

/** Each coin's year of daily prices in `currency`, sorted days included; null for a coin without history. */
async function priceHistories(symbols: string[], currency: string) {
  const unique = [...new Set(symbols.map((entry) => entry.toUpperCase()))]
  const loaded = await Promise.all(unique.map(async (symbol) => [symbol, await dailyPrices(symbol, currency)] as const))
  const history = new Map<string, { prices: Record<string, number>; days: string[] } | null>()
  for (const [symbol, prices] of loaded) {
    history.set(symbol, prices && Object.keys(prices).length ? { prices, days: Object.keys(prices).sort() } : null)
  }
  return history
}

/**
 * Coin movements as transactions in `currency`, valued at the coin's price on their day: what they were worth when they
 * happened, as a bank statement would show them. Days outside CoinGecko's year take the closest day it has; a coin with
 * no history takes today's price. Rows that round to nothing (dust, spam) and coins nobody can price are left out.
 */
export async function valueCoinTransactions<T extends { symbol: string; quantity: number; date: string }>(rows: T[], currency: string) {
  const symbols = [...new Set(rows.map((row) => row.symbol.toUpperCase()))]
  const history = await priceHistories(symbols, currency)
  const missing = symbols.filter((symbol) => !history.get(symbol))
  const today = await quotes(missing, currency)
  const scale = 10 ** currencyDigits(currency)
  const valued: Array<Omit<T, "symbol" | "quantity"> & { amountMinor: number; currency: string }> = []
  for (const row of rows) {
    const symbol = row.symbol.toUpperCase()
    const series = history.get(symbol)
    const price = series ? (series.prices[row.date] ?? series.prices[closest(series.days, row.date)]) : today[symbol]
    if (!price) continue
    const amountMinor = Math.round(row.quantity * price * scale)
    if (amountMinor === 0) continue
    const { symbol: _symbol, quantity: _quantity, ...rest } = row
    valued.push({ ...rest, amountMinor, currency })
  }
  return valued
}

/**
 * Each coin's price in `currency` when `date` closed: CoinGecko's price at 00:00 UTC the next day, or that day's own for
 * today. Days outside its year take the closest day it has. Null for a coin without a price history.
 */
export async function closingPrices(symbols: string[], currency: string) {
  const history = await priceHistories(symbols, currency)
  return (symbol: string, date: string): number | null => {
    const series = history.get(symbol.toUpperCase())
    if (!series) return null
    return series.prices[addDays(date, 1)] ?? series.prices[date] ?? series.prices[closest(series.days, date)] ?? null
  }
}

/** The latest of the sorted days on or before `date`, or the first one when `date` is before them all. */
function closest(days: string[], date: string) {
  let found = days[0]!
  for (const day of days) {
    if (day > date) break
    found = day
  }
  return found
}
