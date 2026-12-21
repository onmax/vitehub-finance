import assert from "node:assert/strict"
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs"
import { registerHooks } from "node:module"
import { DatabaseSync } from "node:sqlite"
import test from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"

const root = fileURLToPath(new URL("..", import.meta.url))
const { drizzle } = await import(pathToFileURL(realpathSync(`${root}/node_modules/drizzle-orm/d1.js`)).href)

const sqlite = new DatabaseSync(":memory:")
const migrationsDir = `${root}/server/databases/default/migrations`
for (const entry of readdirSync(migrationsDir).sort()) {
  const sqlPath = `${migrationsDir}/${entry}/migration.sql`
  if (!existsSync(sqlPath)) continue
  for (const stmt of readFileSync(sqlPath, "utf8").split("--> statement-breakpoint")) {
    if (stmt.trim()) sqlite.exec(stmt.trim())
  }
}

let d1Calls = 0
let d1Batches = 0
const resetCounts = () => {
  d1Calls = 0
  d1Batches = 0
}

function statement(sqlStr, bound = []) {
  return {
    _sql: sqlStr,
    _bound: bound,
    bind: (...params) => statement(sqlStr, params),
    raw: async () => { d1Calls++; const s = sqlite.prepare(sqlStr); s.setReturnArrays(true); return s.all(...bound) },
    all: async () => { d1Calls++; return { results: sqlite.prepare(sqlStr).all(...bound), success: true, meta: {} } },
    first: async () => { d1Calls++; return sqlite.prepare(sqlStr).get(...bound) ?? null },
    run: async () => { d1Calls++; sqlite.prepare(sqlStr).run(...bound); return { results: [], success: true, meta: {} } },
  }
}

const d1Client = {
  prepare: (sqlStr) => statement(sqlStr),
  batch: async (stmts) => {
    d1Batches++
    d1Calls++
    return stmts.map((st) => {
      const s = sqlite.prepare(st._sql)
      if (s.columns().length > 0) return { results: s.all(...st._bound), success: true, meta: {} }
      s.run(...st._bound)
      return { results: [], success: true, meta: {} }
    })
  },
}

const kvStore = new Map()
globalThis.__BULK_BATCH_MOCK__ = {
  db: drizzle(d1Client),
  kv: {
    get: async (key) => [null, kvStore.get(key) ?? null],
    set: async (key, value) => { kvStore.set(key, value); return [null] },
    delete: async (key) => { kvStore.delete(key); return [null] },
  },
}

const mocks = {
  "vite-hub/database": "export const db = globalThis.__BULK_BATCH_MOCK__.db; export const defineDatabase = (x) => x; export const useLeases = () => ({ acquire: async () => ({ release: async () => {} }) });",
  "vite-hub/kv": "export const kv = globalThis.__BULK_BATCH_MOCK__.kv;",
  "vite-hub/cache": "export const defineCachedFunction = () => async (base) => ({ at: Date.now(), rates: { [base]: 1, EUR: 1 } });",
  "vite-hub/env": "export const useServerEnv = () => ({ enableBanking: {}, finance: {}, coingecko: {} });",
  "evlog": "export const log = { warn() {}, info() {}, error() {} }; export const createLogger = () => log;",
}

const aliases = registerHooks({
  resolve(specifier, context, next) {
    if (specifier in mocks) return { url: `data:text/javascript;base64,${Buffer.from(mocks[specifier]).toString("base64")}`, shortCircuit: true }
    if (specifier === "../providers/types" || (specifier === "./types" && context.parentURL?.includes("/server/providers/"))) return { url: `data:text/javascript;base64,${Buffer.from('export const USER_AGENT = "test"; export class ProviderError extends Error {}; export const providerMessageCode = () => null; export const asProviderError = (e) => e; export const mapped = (x) => x;').toString("base64")}`, shortCircuit: true }
    if (specifier === "../providers/index") return { url: `data:text/javascript;base64,${Buffer.from('export const providerFor = () => { throw new Error("unused") }; export const WALLET_PROVIDERS = new Set();').toString("base64")}`, shortCircuit: true }
    if (specifier === "../providers/enable-banking") return { url: `data:text/javascript;base64,${Buffer.from('export const sessionDigest = async () => ""; export const listBanks = async () => []; export const startAuth = async () => ({}); export const bankApplication = async () => ({}); export const createSession = async () => ({}); export const deleteSession = async () => {};').toString("base64")}`, shortCircuit: true }
    if (specifier === "@vitehub-finance/banking") return next(new URL("../packages/banking/src/index.ts", import.meta.url).href, context)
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

const { bulkUpdateTransactions, undoTransactionBulk } = await import("../server/utils/transactions.ts")
const { insertTransactions } = await import("../server/utils/sync.ts")
aliases.deregister()

const now = Date.now()
sqlite.prepare("INSERT INTO organization (id, name, slug, created_at) VALUES ('hh', 'Home', 'home', ?)").run(now)
sqlite.prepare("INSERT INTO user (id, name, email, email_verified, created_at, updated_at) VALUES ('u1', 'Ada', 'ada@example.com', 1, ?, ?)").run(now, now)
sqlite.prepare("INSERT INTO member (id, organization_id, user_id, role, created_at) VALUES ('m1', 'hh', 'u1', 'owner', ?)").run(now)
sqlite.prepare("INSERT INTO household_settings (household_id, currency) VALUES ('hh', 'EUR')").run()
sqlite.prepare("INSERT INTO category (id, household_id, name, kind, icon, color) VALUES ('cat-food', 'hh', 'Food', 'expense', 'i', 'p')").run()
sqlite.prepare("INSERT INTO category (id, household_id, name, kind, icon, color) VALUES ('cat-work', 'hh', 'Work', 'expense', 'i', 'p')").run()
sqlite.prepare("INSERT INTO financial_account (id, household_id, owner_id, name, institution, kind, currency, balance_minor, visibility, household_permission, include_in_net_worth, archived, created_at) VALUES ('acc-1', 'hh', 'u1', 'Checking', 'ING', 'checking', 'EUR', 250000, 'household', 'edit', 1, 0, ?)").run(now)

const insTx = sqlite.prepare("INSERT INTO \"transaction\" (id, household_id, account_id, dedupe_key, date, amount_minor, currency, description, category_id, status, excluded, hidden, created_at) VALUES (?, 'hh', 'acc-1', ?, '2026-02-05', ?, 'EUR', ?, 'cat-food', 'booked', 0, 0, ?)")
const bulkIds = []
for (let i = 0; i < 50; i++) {
  const id = `bulk-${i}`
  bulkIds.push(id)
  insTx.run(id, `bdk-${i}`, -1500 - i, `Merchant ${i}`, now)
}
const who = { userId: "u1", householdId: "hh", role: "owner", via: "browser" }

test("bulkUpdateTransactions and undoTransactionBulk batch reads instead of per-row queries", async () => {
  resetCounts()
  const updated = await bulkUpdateTransactions(who, {
    ids: bulkIds,
    change: { categoryId: "cat-work", reviewed: true, assignedTo: "u1" },
  })
  assert.equal(updated.items.length, 50)
  assert.deepEqual(updated.items.map((item) => item.id), bulkIds)
  assert.ok(updated.items.every((item) => item.categoryId === "cat-work" && item.review.assignedTo === "u1" && item.review.reviewedAt !== null))
  assert.ok(d1Calls <= 10, `expected <=10 D1 calls for 50-row bulk update, got ${d1Calls}`)

  resetCounts()
  const undone = await undoTransactionBulk(who, updated.undoToken)
  assert.equal(undone.restored, 50)
  assert.ok(d1Calls <= 6, `expected <=6 D1 calls for 50-row bulk undo, got ${d1Calls}`)
  const restoredCats = sqlite.prepare("SELECT count(*) AS n FROM \"transaction\" WHERE id LIKE 'bulk-%' AND category_id = 'cat-food'").get().n
  assert.equal(restoredCats, 50)
})

test("bulkUpdateTransactions still enforces refund-link and category validation errors", async () => {
  insTx.run("exp-1", "dk-exp-1", -5000, "Flight", now)
  insTx.run("ref-1", "dk-ref-1", 2000, "Flight refund", now)
  sqlite.prepare("INSERT INTO transaction_review (transaction_id, reimbursement_of, revision) VALUES ('ref-1', 'exp-1', 'rev-1')").run()

  await assert.rejects(
    bulkUpdateTransactions(who, { ids: ["exp-1"], change: { categoryId: "cat-work" } }),
    (err) => err?.data?.code === "transactionUnlinkRefundFirst",
  )
  await assert.rejects(
    bulkUpdateTransactions(who, { ids: ["missing-tx"], change: { categoryId: "cat-missing" } }),
    (err) => err?.status === 404,
  )
})

test("insertTransactions batches inserts and processor settlement updates", async () => {
  const rows = Array.from({ length: 120 }, (_, i) => ({
    externalId: `ext-${i}`,
    dedupeKey: `imp-${i}`,
    date: "2026-02-10",
    amountMinor: -1000 - i,
    currency: "EUR",
    description: `Stripe charge ${i}`,
    payment: { provider: "stripe", status: "pending", feeMinor: 30, netMinor: -1030 },
  }))

  resetCounts()
  const added = await insertTransactions({ id: "acc-1", householdId: "hh" }, rows, [], undefined, { who })
  assert.equal(added, 120)
  assert.equal(d1Batches, 2, "120 rows group into 2 D1 batches of 80+40 rows")
  assert.equal(d1Calls, 2)
  const importedEvents = sqlite.prepare("SELECT count(*) AS n FROM transaction_activity WHERE json_extract(event, '$.action') = 'imported'").get().n
  assert.equal(importedEvents, 120)

  const settled = rows.map((row) => ({ ...row, payment: { ...row.payment, status: "booked" } }))
  resetCounts()
  const addedAgain = await insertTransactions({ id: "acc-1", householdId: "hh" }, settled, [], undefined, { who })
  assert.equal(addedAgain, 0)
  assert.equal(d1Batches, 4, "2 insert batches + 2 settlement update batches")
  assert.equal(d1Calls, 4)
  const booked = sqlite.prepare("SELECT count(*) AS n FROM \"transaction\" WHERE dedupe_key LIKE 'imp-%' AND status = 'booked'").get().n
  assert.equal(booked, 120)
})
