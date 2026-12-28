import assert from "node:assert/strict"
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs"
import { registerHooks } from "node:module"
import { DatabaseSync } from "node:sqlite"
import test from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"

const root = fileURLToPath(new URL("..", import.meta.url))
const { drizzle } = await import(pathToFileURL(realpathSync(`${root}/node_modules/drizzle-orm/d1.js`)).href)
const { sql } = await import(pathToFileURL(realpathSync(`${root}/node_modules/drizzle-orm/index.js`)).href)

const sqlite = new DatabaseSync(":memory:")
const migrationsDir = `${root}/server/databases/default/migrations`
for (const entry of readdirSync(migrationsDir).sort()) {
  const sqlPath = `${migrationsDir}/${entry}/migration.sql`
  if (!existsSync(sqlPath)) continue
  for (const stmt of readFileSync(sqlPath, "utf8").split("--> statement-breakpoint")) {
    if (stmt.trim()) sqlite.exec(stmt.trim())
  }
}

let failOnSql = null
function execStmt(sqlStr, bound) {
  if (failOnSql && failOnSql(sqlStr)) throw new Error("Simulated D1 write failure")
  const s = sqlite.prepare(sqlStr)
  if (s.columns().length > 0) return { results: s.all(...bound), success: true, meta: {} }
  s.run(...bound)
  return { results: [], success: true, meta: {} }
}

function statement(sqlStr, bound = []) {
  return {
    _sql: sqlStr,
    _bound: bound,
    bind: (...params) => statement(sqlStr, params),
    raw: async () => { const s = sqlite.prepare(sqlStr); s.setReturnArrays(true); return s.all(...bound) },
    all: async () => execStmt(sqlStr, bound),
    first: async () => sqlite.prepare(sqlStr).get(...bound) ?? null,
    run: async () => execStmt(sqlStr, bound),
  }
}

const d1Client = {
  prepare: (sqlStr) => statement(sqlStr),
  // Cloudflare D1 runs batch statements inside a single SQLite transaction, rolling back on error.
  batch: async (stmts) => {
    sqlite.exec("BEGIN")
    try {
      const results = stmts.map((st) => execStmt(st._sql, st._bound))
      sqlite.exec("COMMIT")
      return results
    } catch (error) {
      sqlite.exec("ROLLBACK")
      throw error
    }
  },
}

const cache = new Map()
globalThis.__ATOMIC_HOLDINGS_MOCK__ = {
  db: drizzle(d1Client),
  kv: {
    get: async (key) => [null, cache.get(key)],
    set: async (key, value) => { cache.set(key, value); return [null] },
  },
}

const mocks = {
  "vite-hub/kv": "export const kv = globalThis.__ATOMIC_HOLDINGS_MOCK__.kv;",
  "vite-hub/database": "export const db = globalThis.__ATOMIC_HOLDINGS_MOCK__.db; export const defineDatabase = (x) => x;",
  "vite-hub/cache": "export const defineCachedFunction = () => async () => ({ at: Date.now(), rates: { EUR: 1, USD: 1 } });",
  "vite-hub/env": "export const useServerEnv = () => ({ coingecko: {} });",
  "evlog": "export const log = { warn() {}, info() {}, error() {} }; export const createLogger = () => log;",
}

const aliases = registerHooks({
  resolve(specifier, context, next) {
    if (specifier in mocks) return { url: `data:text/javascript;base64,${Buffer.from(mocks[specifier]).toString("base64")}`, shortCircuit: true }
    if (specifier === "../providers/types" || (specifier === "./types" && context.parentURL?.includes("/server/providers/"))) return { url: `data:text/javascript;base64,${Buffer.from('export const USER_AGENT = "test"; export class ProviderError extends Error {}; export const providerMessageCode = () => null; export const asProviderError = (e) => e; export const mapped = (x) => x;').toString("base64")}`, shortCircuit: true }
    if (specifier === "@vitehub-finance/crypto") return next(new URL("../packages/crypto/src/index.ts", import.meta.url).href, context)
    if (specifier.startsWith("#shared/")) return next(new URL(`../shared/${specifier.slice(8)}.ts`, import.meta.url).href, context)
    if ((specifier.startsWith("./") || specifier.startsWith("../")) && !/\.\w+$/.test(specifier) && context.parentURL) {
      const candidate = new URL(`${specifier}.ts`, context.parentURL)
      if (existsSync(fileURLToPath(candidate))) return next(candidate.href, context)
      const idx = new URL(`${specifier}/index.ts`, context.parentURL)
      if (existsSync(fileURLToPath(idx))) return next(idx.href, context)
    }
    return next(specifier, context)
  },
})

const { replaceHoldings, revalueManualHoldings } = await import("../server/utils/holdings.ts")
const { saveStaking } = await import("../server/utils/staking.ts")
aliases.deregister()

const now = Date.now()
sqlite.prepare("INSERT INTO organization (id, name, slug, created_at) VALUES ('hh', 'Home', 'home', ?)").run(now)
sqlite.prepare("INSERT INTO user (id, name, email, email_verified, created_at, updated_at) VALUES ('u1', 'Ada', 'ada@example.com', 1, ?, ?)").run(now, now)
sqlite.prepare("INSERT INTO financial_account (id, household_id, owner_id, name, institution, kind, currency, balance_minor, visibility, household_permission, include_in_net_worth, archived, created_at) VALUES ('acc-1', 'hh', 'u1', 'Crypto', 'Wallet', 'crypto', 'EUR', 100000, 'household', 'edit', 1, 0, ?)").run(now)

const isSimulatedFailure = (err) => /Simulated D1 write failure/.test(String(err?.cause?.message ?? err?.message ?? err))

test("replaceHoldings preserves previous holdings when a chunked insert fails mid-way", async () => {
  failOnSql = null
  await replaceHoldings("acc-1", [
    { symbol: "BTC", name: "Bitcoin", quantity: 1, priceMinor: 5000000, valueMinor: 5000000 },
    { symbol: "ETH", name: "Ethereum", quantity: 2, priceMinor: 250000, valueMinor: 500000 },
  ])

  const nextHoldings = Array.from({ length: 15 }, (_, i) => ({
    symbol: `COIN${i}`,
    name: `Coin ${i}`,
    quantity: 1,
    priceMinor: 1000,
    valueMinor: 1000,
  }))
  let inserts = 0
  failOnSql = (sqlStr) => sqlStr.includes('insert into "holding"') && ++inserts === 2
  await assert.rejects(() => replaceHoldings("acc-1", nextHoldings), isSimulatedFailure)
  failOnSql = null

  const rows = sqlite.prepare("SELECT symbol, value_minor FROM holding WHERE account_id = 'acc-1' ORDER BY symbol").all()
  assert.deepEqual(rows.map((r) => ({ symbol: r.symbol, valueMinor: r.value_minor })), [
    { symbol: "BTC", valueMinor: 5000000 },
    { symbol: "ETH", valueMinor: 500000 },
  ])
})

test("saveStaking preserves previous position and events when an event chunk insert fails", async () => {
  failOnSql = null
  const makeLedger = (validator, count) => ({
    asset: { chain: "solana", symbol: "SOL", decimals: 9 },
    validatorListed: true,
    from: "2026-01-01",
    to: "2026-02-01",
    notes: [],
    position: {
      validator,
      liquid: 1000n,
      active: 5000n,
      inactive: 0n,
      retired: 0n,
      observedAt: "2026-02-01T00:00:00.000Z",
    },
    events: Array.from({ length: count }, (_, i) => ({
      id: `ev-${validator}-${i}`,
      at: `2026-01-${String((i % 28) + 1).padStart(2, "0")}T00:00:00.000Z`,
      kind: "reward_paid",
      atoms: 100n,
      counterparty: validator,
      evidence: `tx-${i}`,
    })),
  })

  await saveStaking("acc-1", makeLedger("val-old", 2))

  let inserts = 0
  failOnSql = (sqlStr) => sqlStr.includes('insert into "staking_event"') && ++inserts === 2
  await assert.rejects(() => saveStaking("acc-1", makeLedger("val-new", 1001)), isSimulatedFailure)
  failOnSql = null

  const [pos] = sqlite.prepare("SELECT validator FROM staking_position WHERE account_id = 'acc-1'").all()
  const evs = sqlite.prepare("SELECT id FROM staking_event WHERE account_id = 'acc-1' ORDER BY id").all()
  assert.equal(pos?.validator, "val-old")
  assert.deepEqual(evs.map((r) => r.id), ["ev-val-old-0", "ev-val-old-1"])
})

test("saveStaking writes only the events that changed since the last read", async () => {
  sqlite.exec("DELETE FROM staking_event; DELETE FROM staking_position")
  const event = (i, over = {}) => ({
    id: `hash-${i}:value`, at: "2026-01-02T00:00:00.000Z", kind: "unclassified", atoms: 9007199254740993n + BigInt(i),
    counterparty: i === 1 ? null : "NQ07 \"sender\"", evidence: "Transaction on chain", ...over,
  })
  const ledger = (events) => ({
    asset: { chain: "nimiq", symbol: "NIM", decimals: 5 }, validatorListed: null, notes: [], from: "2026-01-01", to: "2026-02-01",
    position: { validator: null, liquid: 0n, active: 0n, inactive: 0n, retired: 0n, observedAt: "2026-02-01T00:00:00.000Z" },
    events,
  })
  const stored = () => sqlite.prepare("SELECT id, at, kind, atoms, counterparty, evidence FROM staking_event WHERE account_id = 'acc-1' ORDER BY id").all().map((row) => ({ ...row }))
  const expected = (events) => events.map((row) => ({ ...row, atoms: String(row.atoms) })).sort((a, b) => (a.id < b.id ? -1 : 1))
  const save = async (events, guard) => {
    const before = sqlite.prepare("SELECT total_changes() AS n").get().n
    await saveStaking("acc-1", ledger(events), guard)
    return sqlite.prepare("SELECT total_changes() AS n").get().n - before
  }

  // Three chunks, so a delete that knew only its own chunk's ids would drop the others.
  const first = Array.from({ length: 2001 }, (_, i) => event(i))
  assert.equal(await save(first), 2002)
  assert.deepEqual(stored(), expected(first))
  assert.equal(await save(first), 1, "only the position")

  sqlite.exec("INSERT INTO financial_account (id, household_id, owner_id, name, kind, currency, balance_minor, created_at) VALUES ('acc-2', 'hh', 'u1', 'Other', 'crypto', 'EUR', 0, 1)")
  sqlite.exec("INSERT INTO staking_event (account_id, id, at, kind, atoms, evidence) VALUES ('acc-2', 'gone', '2026-01-02', 'fee', '1', 'tx')")
  // One gone, one new, a sender that became a known validator, and a counterparty that was null.
  const next = [...first.slice(1), event(2001)]
  next[0] = event(1, { counterparty: "NQ08" })
  next[1500] = event(1501, { kind: "reward_paid", evidence: "Payment on chain from a known validator address" })
  assert.equal(await save(next, sql`1 = 0`), 0, "a delivery that lost its turn")
  assert.deepEqual(stored(), expected(first))
  assert.equal(await save(next, sql`1 = 1`), 5)
  assert.deepEqual(stored(), expected(next))

  await save([])
  assert.deepEqual(stored(), [])
  assert.equal(sqlite.prepare("SELECT count(*) AS n FROM staking_event WHERE account_id = 'acc-2'").get().n, 1)
})

test("daily revaluation retries shared quotes once and saves only fully priced accounts", async (t) => {
  sqlite.exec("DELETE FROM holding")
  const add = sqlite.prepare("INSERT INTO financial_account (id, household_id, owner_id, name, kind, currency, balance_minor, created_at) VALUES (?, 'hh', 'u1', 'Metals', 'investment', ?, 500, ?)")
  for (const [id, currency, symbols] of [
    ["one", "USD", ["XAG", "XAU"]],
    ["two", "USD", ["XAU", "XAG"]],
    ["three", "USD", ["XAG"]],
    ["four", "EUR", ["XAG", "XAU"]],
  ]) {
    add.run(id, currency, now)
    await replaceHoldings(id, symbols.map((symbol) => ({ symbol, quantity: id === "two" ? 3 : 2, priceMinor: 125, valueMinor: 250 })))
  }

  let offline = true
  let partial = false
  let dropNext = false
  const requests = t.mock.method(globalThis, "fetch", async (url) => {
    if (offline || dropNext) {
      dropNext = false
      throw new Error("offline")
    }
    return Response.json(partial && url.endsWith("/XAU") ? {} : { price: 10 })
  })
  assert.equal(await revalueManualHoldings(), 0)
  // Two attempts for the shared USD pair, one each for USD silver and the EUR pair.
  assert.equal(requests.mock.callCount(), 4)
  assert.equal(sqlite.prepare("SELECT count(*) AS n FROM financial_account WHERE balance_minor = 500").get().n, 4)
  const snapshots = () => sqlite.prepare("SELECT balance_minor FROM balance_snapshot ORDER BY account_id").all().map((row) => row.balance_minor)
  assert.deepEqual(snapshots(), [])

  offline = false
  partial = true
  assert.equal(await revalueManualHoldings(), 1)
  assert.deepEqual(snapshots(), [2000])

  // Leave the two matching accounts and start cold so the first lookup drops regardless of row order.
  sqlite.exec("DELETE FROM financial_account WHERE id IN ('three', 'four')")
  cache.clear()
  partial = false
  dropNext = true
  requests.mock.resetCalls()
  assert.equal(await revalueManualHoldings(), 2)
  assert.equal(requests.mock.callCount(), 3)
  assert.deepEqual(snapshots(), [4000, 6000])
})
