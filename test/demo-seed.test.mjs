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

let lastRead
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
    raw: async () => {
      d1Calls++
      const s = sqlite.prepare(sqlStr)
      s.setReturnArrays(true)
      const rows = s.all(...bound)
      lastRead = { rows: rows.length, bindings: bound.length }
      return rows
    },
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

// Stands in for Better Auth: the user row, then the sign-up hook (server/auth.ts).
async function signUpEmail({ body }) {
  const id = crypto.randomUUID()
  sqlite.prepare("INSERT INTO user (id, name, email, email_verified, created_at, updated_at) VALUES (?, ?, ?, 1, 0, 0)").run(id, body.name, body.email)
  await createHousehold({ id, name: body.name })
}

const kvStore = new Map()
globalThis.__DEMO_SEED_MOCK__ = {
  db: drizzle(d1Client),
  useAuth: () => ({ api: { signUpEmail } }),
  kv: {
    get: async (key) => [null, kvStore.get(key) ?? null],
    set: async (key, value) => { kvStore.set(key, value); return [null] },
    delete: async (key) => { kvStore.delete(key); return [null] },
  },
}

const mocks = {
  "vite-hub/database": "export const db = globalThis.__DEMO_SEED_MOCK__.db; export const defineDatabase = (x) => x; export const useLeases = () => ({ acquire: async () => ({ release: async () => {} }) });",
  "vite-hub/kv": "export const kv = globalThis.__DEMO_SEED_MOCK__.kv;",
  "vite-hub/cache": "export const defineCachedFunction = () => async (base) => ({ at: Date.now(), rates: { [base]: 1, EUR: 1 } });",
  "vite-hub/auth/server": "export const useAuth = globalThis.__DEMO_SEED_MOCK__.useAuth;",
  "nitro/runtime-config": "export const useRuntimeConfig = () => ({ public: { demo: true } });",
  "vite-hub/env": "export const useServerEnv = () => ({ auth: { secret: { unseal: () => 'test' } }, enableBanking: {}, finance: {}, coingecko: {} });",
  "evlog": "export const log = { warn() {}, info() {}, error() {} }; export const createLogger = () => log;",
}

registerHooks({
  resolve(specifier, context, next) {
    if (specifier.endsWith(".json")) return { url: `data:text/javascript,${encodeURIComponent(`export default ${readFileSync(new URL(specifier, context.parentURL), "utf8")}`)}`, shortCircuit: true }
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

const { createHousehold } = await import("../server/utils/household.ts")
const { householdsOf } = await import("../server/utils/erase.ts")
const { seedDemo } = await import("../server/demo/seed.ts")

const count = (table) => sqlite.prepare(`SELECT count(*) AS n FROM "${table}"`).get().n
const TABLES = ["user", "organization", "member", "household_settings", "category", "rule", "connection", "sync_run", "financial_account", "holding", "transaction", "transaction_review", "balance_snapshot", "budget", "goal", "recurring"]

test("the demo household is written in batches, not a round trip per statement", async () => {
  resetCounts()
  await seedDemo()
  assert.ok(d1Calls <= 100, `expected <=100 D1 calls to seed the demo, got ${d1Calls}`)
  assert.equal(count("user"), 2)
  assert.equal(count("organization"), 1)
  assert.ok(count("transaction") > 500)
  assert.ok(count("balance_snapshot") > 500)
  assert.deepEqual(sqlite.prepare("PRAGMA foreign_key_check").all(), [])
})

test("a second run replaces the demo household instead of adding to it", async () => {
  const before = Object.fromEntries(TABLES.map((table) => [table, count(table)]))
  await seedDemo()
  assert.deepEqual(Object.fromEntries(TABLES.map((table) => [table, count(table)])), before)
})

test("erasure reads all members of just the affected households and keeps shared households on reset", async () => {
  await seedDemo()
  const demo = sqlite.prepare("SELECT user_id FROM member").all().map(row => row.user_id)
  const original = sqlite.prepare("SELECT id FROM organization").get().id
  for (const id of ["partner", "unrelated"]) {
    sqlite.prepare("INSERT INTO user (id, name, email, email_verified, created_at, updated_at) VALUES (?, ?, ?, 1, 0, 0)")
      .run(id, id, `${id}@example.org`)
    await createHousehold({ id, name: id })
  }
  const shared = sqlite.prepare("SELECT organization_id FROM member WHERE user_id = 'partner'").get().organization_id
  sqlite.prepare("INSERT INTO member (id, organization_id, user_id, created_at) VALUES ('extra', ?, ?, 0)").run(shared, demo[0])

  resetCounts()
  assert.deepEqual(await householdsOf([]), { alone: [], shared: [] })
  assert.equal(d1Calls, 1)
  assert.equal(lastRead.rows, 0)

  resetCounts()
  const others = Array.from({ length: 101 }, (_, i) => `missing-${i}`)
  assert.deepEqual(await householdsOf([demo[0], ...others, demo[1]]), { alone: [original], shared: [shared] })
  assert.equal(d1Calls, 1)
  assert.equal(lastRead.rows, 4)
  assert.ok(lastRead.bindings <= 100)

  await seedDemo()
  assert.equal(sqlite.prepare("SELECT id FROM organization WHERE id = ?").get(original), undefined)
  assert.equal(sqlite.prepare("SELECT id FROM organization WHERE id = ?").get(shared).id, shared)
  assert.deepEqual(sqlite.prepare("SELECT user_id FROM member WHERE organization_id = ?").all(shared).map(row => row.user_id), ["partner"])
  assert.equal(count("organization"), 3)
})
