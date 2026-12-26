import { kv } from "vite-hub/kv"
import type { Institution } from "@vitehub-finance/banking"

const HOLD_MS = 10 * 60 * 1000
/** The lists this process read lately: the sidebar and most pages look logos up, and a list holds a country's every bank. */
const lists = new Map<string, { readAt: number; banks: Institution[] }>()

async function cachedBanks(country: string) {
  const held = lists.get(country)
  if (held && Date.now() - held.readAt < HOLD_MS) return held.banks
  const [, cached] = await kv.get<{ at: number; banks: Institution[] }>(`banks:${country}`)
  // A country nobody opened yet isn't held, so its logos show as soon as `banksIn` caches it.
  if (cached) lists.set(country, { readAt: Date.now(), banks: cached.banks })
  return cached?.banks ?? []
}

/**
 * Enable Banking's logo for banks by name and country, from the lists `banksIn` cached per country, stale ones too (a
 * logo rarely changes). Every linked bank's country was loaded to link it, so existing connections get theirs without
 * relinking. Returns a lookup; a bank whose country isn't cached gets null, and the UI falls back to shared/banks.ts.
 */
export async function bankLogos(banks: Array<{ institution: string | null; country: string | null }>) {
  const logos = new Map<string, string>()
  const countries = [...new Set(banks.flatMap((bank) => (bank.institution && bank.country ? [bank.country] : [])))]
  const entries = await Promise.all(countries.map(async (country) => [country, await cachedBanks(country)] as const))
  for (const [country, listed] of entries) {
    for (const bank of listed) if (bank.logo?.startsWith("https://")) logos.set(`${country}:${bank.name}`, bank.logo)
  }
  return (bank: { institution: string | null; country: string | null }) =>
    (bank.institution && bank.country && logos.get(`${bank.country}:${bank.institution}`)) || null
}
