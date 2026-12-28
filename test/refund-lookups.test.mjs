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

const selects = []

function statement(sqlStr, bound = []) {
  if (/^select/i.test(sqlStr)) selects.push({ sql: sqlStr, bound })
  return {
    _sql: sqlStr,
    _bound: bound,
    bind: (...params) => statement(sqlStr, params),
    raw: async () => { const s = sqlite.prepare(sqlStr); s.setReturnArrays(true); return s.all(...bound) },
    all: async () => { return { results: sqlite.prepare(sqlStr).all(...bound), success: true, meta: {} } },
    first: async () => { return sqlite.prepare(sqlStr).get(...bound) ?? null },
    run: async () => { sqlite.prepare(sqlStr).run(...bound); return { results: [], success: true, meta: {} } },
  }
}

const d1Client = {
  prepare: (sqlStr) => statement(sqlStr),
  batch: async (stmts) => {
    return stmts.map((st) => {
      const s = sqlite.prepare(st._sql)
      if (s.columns().length > 0) return { results: s.all(...st._bound), success: true, meta: {} }
      s.run(...st._bound)
      return { results: [], success: true, meta: {} }
    })
  },
}

const kvStore = new Map()
globalThis.__REFUND_LOOKUP_MOCK__ = {
  db: drizzle(d1Client),
  kv: {
    get: async (key) => [null, kvStore.get(key) ?? null],
    set: async (key, value) => { kvStore.set(key, value); return [null] },
    delete: async (key) => { kvStore.delete(key); return [null] },
  },
}

const mocks = {
  "vite-hub/database": "export const db = globalThis.__REFUND_LOOKUP_MOCK__.db; export const defineDatabase = (x) => x; export const useLeases = () => ({ acquire: async () => ({ release: async () => {} }) });",
  "vite-hub/kv": "export const kv = globalThis.__REFUND_LOOKUP_MOCK__.kv;",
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

const { bulkUpdateTransactions, refundCandidates, searchTransactions, updateTransaction } = await import("../server/utils/transactions.ts")
aliases.deregister()

const now = Date.now()
const exec = (sql, ...params) => sqlite.prepare(sql).run(...params)
for (const hh of ["hh", "other"]) {
  exec("INSERT INTO organization (id, name, slug, created_at) VALUES (?, ?, ?, ?)", hh, hh, hh, now)
  exec("INSERT INTO household_settings (household_id, currency) VALUES (?, 'EUR')", hh)
}
for (const [id, hh] of [["u1", "hh"], ["u2", "hh"], ["u3", "other"]]) {
  exec("INSERT INTO user (id, name, email, email_verified, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)", id, id, `${id}@example.com`, now, now)
  exec("INSERT INTO member (id, organization_id, user_id, role, created_at) VALUES (?, ?, ?, 'member', ?)", `m-${id}`, hh, id, now)
}
for (const [id, hh] of [["cat-food", "hh"], ["cat-work", "hh"], ["cat-other", "other"]]) exec("INSERT INTO category (id, household_id, name, kind, icon, color) VALUES (?, ?, ?, 'expense', 'i', 'p')", id, hh, id)
const account = (id, hh, owner, visibility) => exec("INSERT INTO financial_account (id, household_id, owner_id, name, institution, kind, currency, balance_minor, visibility, household_permission, include_in_net_worth, archived, created_at) VALUES (?, ?, ?, ?, 'ING', 'checking', 'EUR', 0, ?, 'edit', 1, 0, ?)", id, hh, owner, id, visibility, now)
account("shared", "hh", "u1", "household")
account("private-u2", "hh", "u2", "private")
account("elsewhere", "other", "u3", "household")
const tx = (id, acc, hh, amount, { hidden = 0, category = "cat-food", of = null } = {}) => {
  exec("INSERT INTO \"transaction\" (id, household_id, account_id, dedupe_key, date, amount_minor, currency, description, category_id, status, excluded, hidden, created_at) VALUES (?, ?, ?, ?, '2026-02-05', ?, 'EUR', ?, ?, 'booked', 0, ?, ?)", id, hh, acc, id, amount, id, category, hidden, now)
  if (of) exec("INSERT INTO transaction_review (transaction_id, reimbursement_of, revision) VALUES (?, ?, ?)", id, of, `rev-${id}`)
}
tx("flight", "shared", "hh", -5000)
tx("flight-refund", "shared", "hh", 2000, { of: "flight" })
tx("hotel", "shared", "hh", -9000)
tx("hotel-refund-elsewhere", "elsewhere", "other", 3000, { of: "hotel" })
tx("secret", "private-u2", "hh", -4000)
tx("secret-refund", "private-u2", "hh", 1000, { of: "secret" })
const filler = Array.from({ length: 20 }, (_, index) => { tx(`filler-${index}`, "shared", "hh", -100 - index); return `filler-${index}` })
const u1 = { userId: "u1", householdId: "hh", role: "member", via: "browser" }
const u2 = { ...u1, userId: "u2" }

const code = (promise) => promise.then(() => null, (error) => error?.data?.code ?? error?.status)
const scans = (statements) => statements.filter(({ sql, bound }) => sqlite.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...bound).some((row) => /transaction_household_date_idx/.test(row.detail)))

test("a visible refund blocks splitting and recategorizing its original", async () => {
  const splits = [{ categoryId: "cat-food", amountMinor: -2000 }, { categoryId: "cat-work", amountMinor: -3000 }]
  assert.equal(await code(updateTransaction(u1, "flight", { splits })), "transactionSplitHasRefunds")
  assert.equal(await code(bulkUpdateTransactions(u1, { ids: ["flight", ...filler], change: { categoryId: "cat-work" } })), "transactionUnlinkRefundFirst")
  assert.equal(await code(updateTransaction(u1, "flight", { categoryId: "cat-work" })), "transactionUnlinkRefundFirst")
})

test("a refund in another household or in a private account does not block the original", async () => {
  assert.equal(await code(updateTransaction(u1, "hotel", { categoryId: "cat-work" })), null)
  assert.equal(await code(bulkUpdateTransactions(u1, { ids: ["hotel"], change: { categoryId: "cat-food" } })), null)
  assert.equal(await code(updateTransaction(u1, "secret", { categoryId: "cat-work" })), "errorNoSuchTransaction")
  assert.equal(await code(updateTransaction(u2, "secret", { categoryId: "cat-work" })), "transactionUnlinkRefundFirst")
})

test("refund lookups read through the review index and the primary key, never the household index", async () => {
  selects.length = 0
  await code(updateTransaction(u1, "flight", { categoryId: "cat-work" }))
  await code(bulkUpdateTransactions(u1, { ids: ["flight", ...filler], change: { categoryId: "cat-work" } }))
  assert.ok(selects.some(({ sql }) => /"transaction_review"."reimbursement_of"/.test(sql)))
  assert.deepEqual(scans(selects).map(({ sql }) => sql.slice(0, 60)), [])
  const plan = (sql) => sqlite.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...selects.find((entry) => entry.sql === sql).bound).map((row) => row.detail).join("\n")
  assert.match(plan(selects.find(({ sql }) => /from "transaction_review" where "transaction_review"."reimbursement_of"/.test(sql)).sql), /transaction_review_reimbursement_idx/)
})

test("refund candidates use only the household's expense categories and respect visibility", async () => {
  account("partner", "hh", "u2", "household")
  tx("partner-expense", "partner", "hh", -5000)
  tx("partner-hidden", "partner", "hh", -5000, { hidden: 1 })
  tx("wrong-category", "shared", "hh", -5000, { category: "cat-other" })
  selects.length = 0
  const candidates = await refundCandidates(u1, "flight-refund")
  assert.deepEqual(candidates.map(row => row.id).sort(), ["flight", "hotel", "partner-expense", ...filler].sort())
  const { sql, bound } = selects.at(-1)
  const plan = sqlite.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...bound)
  assert.ok(plan.some(row => row.detail.includes("category_household_idx")))
})

test("marking an expense reviewed skips refund validation and updates the next Needs review page", async () => {
  for (const id of ["secret", "hotel-refund-elsewhere", "partner-hidden"])
    assert.equal(await code(updateTransaction(u1, id, { reviewed: true })), "errorNoSuchTransaction")
  assert.equal(await code(updateTransaction(u1, "flight", { reviewed: true, categoryId: "cat-work" })), "transactionUnlinkRefundFirst")
  const filters = { review: "needs-review", hideExcluded: true }
  const before = await searchTransactions(u1, filters)
  selects.length = 0
  const saved = await updateTransaction(u1, "flight", { reviewed: true })
  assert.equal(saved.review.reviewedBy, u1.userId)
  assert.ok(!selects.some(({ sql }) => /from "transaction_review" where "transaction_review"."reimbursement_of"/.test(sql)))

  const after = await searchTransactions(u1, filters)
  assert.deepEqual(after.items.map(row => row.id), before.items.filter(row => row.id !== "flight").map(row => row.id))
  assert.deepEqual(after.totals, { ...before.totals, count: before.totals.count - 1, outMinor: before.totals.outMinor - 5000 })
  assert.equal(after.items.find(row => row.id === "flight-refund").review.reimbursementOf, "flight")
  await updateTransaction(u1, "flight", { reviewed: false })
  assert.deepEqual((await searchTransactions(u1, filters)).totals, before.totals)
})
