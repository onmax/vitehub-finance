import { errorCode } from "./error-codes"
import { HTTPError } from "./http-error"
import { and, asc, desc, eq, isNotNull } from "drizzle-orm"
import { type H3Event } from "h3"
import * as v from "valibot"
import { db } from "vite-hub/database"
import { kv } from "vite-hub/kv"
import { useRuntimeConfig } from "nitro/runtime-config"
import { useServerEnv } from "vite-hub/env"
import type { Bank, ConnectionSummary, Scope, SyncRun } from "#shared/api"
import { connection, financialAccount, syncRun, user as users } from "../databases/default"
import type { Institution } from "@vitehub-finance/banking"
import { listBanks, startAuth, type EnableBankingConfig } from "../providers/enable-banking"
import { ProviderError, providerMessageCode } from "../providers/types"
import { bankLogos } from "./bank-logos"
import type { Member } from "./identity"
import { isDemo } from "../demo/mode"
import { translator } from "./translate"
import { linkOrigin, remembersRequestOrigin, type OriginSettings } from "./origin"

export type ConnectionRow = typeof connection.$inferSelect
export const summaryColumns = {
  id: connection.id,
  name: connection.name,
  provider: connection.provider,
  institution: connection.institution,
  country: connection.country,
  status: connection.status,
  ownerId: connection.ownerId,
  consentExpiresAt: connection.consentExpiresAt,
  lastSyncedAt: connection.lastSyncedAt,
  lastError: connection.lastError,
  lastErrorCode: connection.lastErrorCode,
}

/** A failure message people can read: an HTTP error's text, a provider's explanation, or the error's own message. */
export function errorMessage(error: unknown) {
  if (error instanceof Error) return error.message
  return String(error)
}

/** An HTTPError whose JSON body and status line both carry the readable reason. */
export const fail = (status: number, message: string, code?: string, params?: Record<string, string | number>) =>
  new HTTPError({ status, statusText: message, message, ...(code ? { data: { code, params } } : {}) })

/** Parses a JSON body with a valibot schema; a 400 names the first problem. */
export async function readValid<S extends v.GenericSchema>(event: H3Event, schema: S): Promise<v.InferOutput<S>> {
  const body = await event.req.json().catch(() => {
    throw fail(400, "The request body must be JSON.")
  })
  const result = v.safeParse(schema, body)
  if (result.success) return result.output
  const issue = result.issues[0]
  const path = issue.path?.map((item) => item.key).join(".")
  throw fail(400, path ? `${path}: ${issue.message}` : issue.message, errorCode(issue.message) === "providerUnavailable" ? "invalidField" : errorCode(issue.message), { field: path ?? "" })
}

/** Enable Banking's app id and key, or null when this ViteHub Finance has none. */
export function bankConfig(): EnableBankingConfig | null {
  const env = useServerEnv()
  const appId = env.enableBanking.appId?.trim()
  const privateKey = env.enableBanking.privateKey?.unseal()?.trim()
  return appId && privateKey ? { appId, privateKey } : null
}

/**
 * The demo (`FINANCE_DEMO=1`) links no banks for anyone: Enable Banking's restricted apps only reach the accounts
 * their owner linked in its control panel, so a stranger's bank would fail at the consent screen.
 */
const PUBLIC_NO_BANKS = "Bank connections aren't available on this public server. Import a CSV, or connect a wallet, an exchange, or Interactive Brokers."

/** Why this ViteHub Finance can't link banks, or null when it can. */
export function banksUnavailable(): "public" | "setup" | null {
  if (isDemo()) return "public"
  return bankConfig() ? null : "setup"
}

export function requireBankConfig() {
  if (isDemo()) throw fail(503, PUBLIC_NO_BANKS)
  const config = bankConfig()
  if (!config)
    throw fail(
      503,
      "Bank connections aren't set up on this server. Set ENABLE_BANKING_APP_ID and ENABLE_BANKING_PRIVATE_KEY from enablebanking.com, then restart.",
    )
  return config
}

/** Turns provider failures into HTTP answers: a rejected key is 401, a bank limit 429, the rest 502. */
export function providerHttpError(error: unknown) {
  if (error instanceof HTTPError) return error
  if (error instanceof ProviderError) {
    const status = error.code === "auth" ? 401 : error.code === "rate_limited" ? 429 : error.code === "expired" ? 409 : 502
    return fail(status, error.message, providerMessageCode(error))
  }
  return fail(502, errorMessage(error))
}

async function originSettings(): Promise<OriginSettings> {
  const [, remembered] = await kv.get<string>("app:origin")
  return { built: useRuntimeConfig().origin, configured: useServerEnv().finance.origin, remembered: remembered ?? null }
}

/**
 * The schedule has no request to read its origin from. Without FINANCE_DOMAIN or FINANCE_ORIGIN, remember the first
 * one people connect something from; later requests never replace it (server/utils/origin.ts).
 */
export async function rememberOrigin(event: H3Event) {
  if (!remembersRequestOrigin(await originSettings())) return
  // Not saved yet: the next request that connects something tries again.
  const [saveError] = await kv.set("app:origin", event.url.origin)
  if (saveError) console.warn("[finance] Couldn't remember the app origin.", saveError.code)
}

/** Where links in emails point, or null before anyone connected anything on a host that doesn't know its origin. */
export async function knownOrigin() {
  return linkOrigin(await originSettings())
}

const BANKS_TTL = 24 * 60 * 60 * 1000

/** A country's banks, cached for a day: the list barely changes and every call costs a signed request. */
export async function banksIn(config: EnableBankingConfig, country: string): Promise<Institution[]> {
  const key = `banks:${country}`
  const [, cached] = await kv.get<{ at: number; banks: Institution[] }>(key)
  if (cached && Date.now() - cached.at < BANKS_TTL) return cached.banks
  const banks = await listBanks(config, country)
  const [cacheError] = await kv.set(key, { at: Date.now(), banks })
  if (cacheError) console.warn("[finance] Couldn't cache the bank list.", cacheError.code)
  return banks
}

export const toBank = ({ name, country, logo, maxConsentDays }: Institution): Bank => ({ name, country, logo, maxConsentDays })

export async function findBank(config: EnableBankingConfig, name: string, country: string) {
  const banks = await banksIn(config, country)
  return banks.find((bank) => bank.name === name) ?? banks.find((bank) => bank.name.toLowerCase() === name.toLowerCase()) ?? null
}

export interface LinkState {
  connectionId: string
  userId: string
  at: number
}

export const STATE_TTL = 30 * 60 * 1000

/**
 * Sends someone to their bank for a consent on this connection. The random `state` in KV ties the bank's redirect back
 * to this connection and person for 30 minutes.
 */
export async function startBankLink(event: H3Event, who: Member, row: ConnectionRow, bank: Institution) {
  const config = requireBankConfig()
  const state = crypto.randomUUID().replace(/-/g, "")
  const [stateError] = await kv.set(`eb-state:${state}`, { connectionId: row.id, userId: who.userId, at: Date.now() } satisfies LinkState)
  if (stateError) throw stateError
  await rememberOrigin(event)
  return startAuth(config, {
    institution: { name: bank.name, country: bank.country },
    state,
    redirectUrl: `${event.url.origin}/api/connect/callback`,
    validDays: bank.maxConsentDays,
  })
}

/** A connection in the caller's household that the caller owns; others get 403, strangers 404. */
export async function requireOwnConnection(who: Member, id: string | undefined) {
  const [row] = id
    ? await db
        .select()
        .from(connection)
        .where(and(eq(connection.id, id), eq(connection.householdId, who.householdId)))
        .limit(1)
    : []
  if (!row) throw fail(404, "No such connection.")
  if (row.ownerId !== who.userId) throw fail(403, "Only the person who connected it can do that.")
  return row
}

const iso = (date: Date | null | undefined) => (date ? date.toISOString() : null)

/** The English copy of a stable error code (app/locales/en.json), which the browser translates; unknown codes read as `providerUnavailable`. */
export async function englishError(code: string | null | undefined) {
  const english = await translator("en")
  try {
    return english(code || "providerUnavailable")
  } catch {
    return english("providerUnavailable")
  }
}

/**
 * A connection's last failure as `who` reads it. Anyone who sees one shared account of a connection gets it, so for
 * them it's the copy of its stable code, which never names an account or repeats a provider's words. Its owner, who owns
 * every account it feeds, reads what was stored: the sync stores only that copy too (sync.ts), but older rows and the
 * bank callback may say more. Per-account details live in the sync runs, which only the owner reads (`recentRuns`).
 */
async function lastErrorFor(who: Pick<Member, "userId">, row: Pick<ConnectionRow, "ownerId" | "lastError" | "lastErrorCode">) {
  if (!row.lastError || row.ownerId === who.userId) return row.lastError
  return englishError(row.lastErrorCode)
}

/**
 * The caller's own connections, plus in the household view other members' that feed at least one shared account. Lists
 * only the accounts the caller may see; credentials never leave the server.
 */
export async function listConnections(who: Member, options: { scope?: Scope; onlyId?: string } = {}): Promise<ConnectionSummary[]> {
  const { scope = "household", onlyId } = options
  const [rows, accounts] = await Promise.all([
    db
      .select({ connection: summaryColumns, ownerName: users.name })
      .from(connection)
      .innerJoin(users, eq(users.id, connection.ownerId))
      .where(and(eq(connection.householdId, who.householdId), onlyId ? eq(connection.id, onlyId) : undefined))
      .orderBy(desc(connection.createdAt)),
    db
      .select({ id: financialAccount.id, name: financialAccount.name, connectionId: financialAccount.connectionId, ownerId: financialAccount.ownerId, visibility: financialAccount.visibility })
      .from(financialAccount)
      .where(and(eq(financialAccount.householdId, who.householdId), isNotNull(financialAccount.connectionId)))
      .orderBy(asc(financialAccount.name)),
  ])
  const visible = new Map<string, Array<{ id: string; name: string }>>()
  const shared = new Set<string>()
  for (const account of accounts) {
    if (!account.connectionId) continue
    if (account.visibility === "household") shared.add(account.connectionId)
    if (account.ownerId === who.userId || account.visibility === "household")
      visible.set(account.connectionId, [...(visible.get(account.connectionId) ?? []), { id: account.id, name: account.name }])
  }
  const listed = rows.filter(({ connection: row }) => row.ownerId === who.userId || (scope === "household" && shared.has(row.id)))
  const logoOf = await bankLogos(listed.filter(({ connection: row }) => row.provider === "enable_banking").map(({ connection: row }) => row))
  return Promise.all(listed.map(({ connection: row, ownerName }) => toConnectionSummary(who, row, ownerName, visible.get(row.id) ?? [], logoOf)))
}

/** A connection as `who` reads it: only the accounts given, its last failure as `lastErrorFor` says, never credentials. */
export async function toConnectionSummary(
  who: Pick<Member, "userId">,
  row: Pick<ConnectionRow, keyof typeof summaryColumns>,
  ownerName: string,
  accounts: Array<{ id: string; name: string }>,
  logoOf: (bank: { institution: string | null; country: string | null }) => string | null,
): Promise<ConnectionSummary> {
  return {
    id: row.id,
    provider: row.provider,
    name: row.name,
    institution: row.institution,
    logo: row.provider === "enable_banking" ? logoOf(row) : null,
    status: row.status,
    ownerId: row.ownerId,
    ownerName,
    consentExpiresAt: iso(row.consentExpiresAt),
    lastSyncedAt: iso(row.lastSyncedAt),
    lastError: await lastErrorFor(who, row),
    lastErrorCode: row.lastErrorCode,
    accounts,
    canManage: row.ownerId === who.userId,
  }
}

export async function connectionSummary(who: Member, id: string) {
  const [summary] = await listConnections(who, { onlyId: id })
  if (!summary) throw fail(404, "No such connection.")
  return summary
}

export async function recentRuns(connectionId: string, limit = 20): Promise<SyncRun[]> {
  const rows = await db.select().from(syncRun).where(eq(syncRun.connectionId, connectionId)).orderBy(desc(syncRun.startedAt)).limit(limit)
  return rows.map((row) => ({
    id: row.id,
    trigger: row.trigger,
    status: row.status,
    added: row.added,
    error: row.error,
    errorCode: row.errorCode,
    startedAt: row.startedAt.toISOString(),
    finishedAt: iso(row.finishedAt),
  }))
}

/** The same owner linking the same wallet or exchange key twice would double their net worth. */
export async function assertNotLinked(who: Member, provider: ConnectionRow["provider"], externalId: string) {
  const [existing] = await db
    .select({ id: connection.id })
    .from(connection)
    .where(
      and(
        eq(connection.householdId, who.householdId),
        eq(connection.ownerId, who.userId),
        eq(connection.provider, provider),
        eq(connection.externalId, externalId),
      ),
    )
    .limit(1)
  if (existing) throw fail(409, "You've already connected this. Sync or remove the existing connection instead.")
}
