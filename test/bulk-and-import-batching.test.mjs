import assert from "node:assert/strict"
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs"
import { registerHooks } from "node:module"
import { DatabaseSync } from "node:sqlite"
import test from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"
import { sql } from "drizzle-orm"
import { createSqlLeaseStore } from "vite-hub/runtime"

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

let rowsRead = 0
let d1Calls = 0
let d1Batches = 0
let batchedStatements = 0
const resetCounts = () => {
  rowsRead = 0
  d1Calls = 0
  d1Batches = 0
  batchedStatements = 0
}

function statement(sqlStr, bound = []) {
  return {
    _sql: sqlStr,
    _bound: bound,
    bind: (...params) => statement(sqlStr, params),
    raw: async () => {
      assert.ok(bound.length <= 100, "D1 parameter limit")
      d1Calls++
      const s = sqlite.prepare(sqlStr)
      s.setReturnArrays(true)
      const rows = s.all(...bound)
      rowsRead += rows.length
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
    batchedStatements += stmts.length
    d1Batches++
    d1Calls++
    // D1 runs a batch as one transaction.
    sqlite.exec("SAVEPOINT batch")
    try {
      return stmts.map((st) => {
        const s = sqlite.prepare(st._sql)
        if (s.columns().length > 0) return { results: s.all(...st._bound), success: true, meta: {} }
        s.run(...st._bound)
        return { results: [], success: true, meta: {} }
      })
    } catch (error) {
      sqlite.exec("ROLLBACK TO batch")
      throw error
    } finally {
      sqlite.exec("RELEASE batch")
    }
  },
}

const kvStore = new Map()
globalThis.__BULK_BATCH_MOCK__ = {
  db: drizzle(d1Client),
  leases: createSqlLeaseStore({ dialect: "sqlite", query: async (sql, params) => sqlite.prepare(sql).all(...params) }),
  kv: {
    get: async (key) => [null, kvStore.get(key) ?? null],
    set: async (key, value) => { kvStore.set(key, value); return [null] },
    delete: async (key) => { kvStore.delete(key); return [null] },
  },
}

const mocks = {
  "./ai-gateway": "export const routeFor = async () => ({ route: 'typesafe', source: 'server', gateway: { ask: (...args) => globalThis.__BULK_BATCH_MOCK__.ask(...args) } });",
  "../demo/mode": "export const isDemo = () => false; export const isDemoPerson = () => false; export const refuseDemoPerson = () => {};",
  "./ai-categorize": "export const categorizeWithAi = async () => null; export const SYNC_LIMIT = 400;",
  "vite-hub/database": "export const db = globalThis.__BULK_BATCH_MOCK__.db; export const defineDatabase = (x) => x; export const useLeases = () => globalThis.__BULK_BATCH_MOCK__.leases;",
  "vite-hub/kv": "export const kv = globalThis.__BULK_BATCH_MOCK__.kv;",
  "vite-hub/cache": "export const defineCachedFunction = () => async (base) => ({ at: Date.now(), rates: { [base]: 1, EUR: 1 } });",
  "vite-hub/env": "export const useServerEnv = () => ({ enableBanking: {}, finance: {}, coingecko: {} });",
  "evlog/nitro/v3": "export const useLogger = () => ({ set() {}, warn() {} });",
  "vite-hub/mcp": "export const defineMcpTool = (tool) => tool;",
  "../../utils/identity": "export const requireMember = async () => ({ userId: 'u1', householdId: 'hh', role: 'owner', via: 'agent' });",
  "../../demo/mode": "export const refuseDemoPerson = () => {};",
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
const { detectTransfers, transferHouseholds } = await import("../server/utils/transfers.ts")
const { confirmRecurring, detectRecurring } = await import("../server/utils/recurring.ts")
const { overview } = await import("../server/utils/overview.ts")
const { stakingView, stakingOverview } = await import("../server/utils/staking.ts")
const { remapReviewCategories } = await import("../server/utils/finance-lifecycle.ts")
const { listForecastPlans } = await import("../server/utils/forecast-plans.ts")
const { AiBusy, categorizeWithAi } = await import("../server/utils/ai-categorize.ts")
const { importRows, ImportRows } = await import("../server/utils/import.ts")
const { default: addTransactions } = await import("../server/mcp/tools/add_transactions.ts")
const { default: getFinances } = await import("../server/mcp/tools/get_finances.ts")
const { MCP_INSTRUCTIONS } = await import("../server/mcp/info.ts")
const { csvBatches, mapCsvRows, suggestCsvMapping } = await import("../app/utils/csv.ts")
const { parse } = await import("valibot")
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
  assert.equal(d1Batches, 1, "rows and their activity share a batch")
  assert.equal(d1Calls, 1)
  const importedEvents = sqlite.prepare("SELECT count(*) AS n FROM transaction_activity WHERE json_extract(event, '$.action') = 'imported'").get().n
  assert.equal(importedEvents, 120)

  const settled = rows.map((row) => ({ ...row, payment: { ...row.payment, status: "booked" } }))
  resetCounts()
  const addedAgain = await insertTransactions({ id: "acc-1", householdId: "hh" }, settled, [], undefined, { who })
  assert.equal(addedAgain, 0)
  assert.equal(d1Batches, 2, "one insert and one settlement batch")
  assert.equal(d1Calls, 2)
  const booked = sqlite.prepare("SELECT count(*) AS n FROM \"transaction\" WHERE dedupe_key LIKE 'imp-%' AND status = 'booked'").get().n
  assert.equal(booked, 120)
})

const dayAgo = (n) => new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10)
const addAccount = (id) =>
  sqlite.prepare("INSERT INTO financial_account (id, household_id, owner_id, name, institution, kind, currency, balance_minor, visibility, household_permission, include_in_net_worth, archived, created_at) VALUES (?, 'hh', 'u1', ?, 'ING', 'checking', 'EUR', 0, 'household', 'edit', 1, 0, ?)").run(id, id, now)
const addTx = (id, accountId, date, amountMinor, description) =>
  sqlite.prepare("INSERT INTO \"transaction\" (id, household_id, account_id, dedupe_key, date, amount_minor, currency, description, status, excluded, hidden, created_at) VALUES (?, 'hh', ?, ?, ?, ?, 'EUR', ?, 'booked', 0, 0, ?)").run(id, accountId, `dk-${id}`, date, amountMinor, description, now)

test("the nightly sweep selects eligible households and restores missing transfer categories", async () => {
  sqlite.exec("SAVEPOINT sweep")
  try {
    sqlite.exec(`
      INSERT INTO organization (id, name, slug, created_at) VALUES ('empty', 'Empty', 'empty', 1);
      INSERT INTO household_settings (household_id) VALUES ('empty');
      INSERT INTO category (id, household_id, name, kind, icon, color) VALUES ('tr', 'hh', 'Traslados', 'transfer', 'i', 'p');
      UPDATE "transaction" SET excluded = 1;
    `)
    addTx("old", "acc-1", dayAgo(401), -100, "Shop")
    addTx("locked", "acc-1", dayAgo(1), -100, "Shop")
    addTx("paired", "acc-1", dayAgo(1), -100, "Shop")
    sqlite.exec(`
      UPDATE "transaction" SET category_locked = 1 WHERE id = 'locked';
      UPDATE "transaction" SET transfer_id = 'pair' WHERE id = 'paired';
    `)
    resetCounts()
    assert.deepEqual(await transferHouseholds(), [{ householdId: "empty" }])
    assert.equal(d1Calls, 1)
    await detectTransfers("empty")
    assert.deepEqual(await transferHouseholds(), [])

    addTx("boundary", "acc-1", dayAgo(400), -100, "Exchanged to USD")
    sqlite.exec(`UPDATE "transaction" SET hidden = 1 WHERE id = 'boundary'`)
    assert.deepEqual(await transferHouseholds(), [{ householdId: "hh" }])
    assert.deepEqual(await detectTransfers("hh"), { paired: 0, marked: 1 })
  } finally {
    sqlite.exec("ROLLBACK TO sweep; RELEASE sweep")
  }
})

test("detectTransfers writes its pairs and marked rows in batches of at most 100 statements", async () => {
  addAccount("acc-t1")
  addAccount("acc-t2")
  for (let i = 0; i < 230; i++) {
    addTx(`t-out-${i}`, "acc-t1", dayAgo(5 + (i % 300)), -(1000 + i * 7), "Transfer to my savings")
    addTx(`t-in-${i}`, "acc-t2", dayAgo(5 + (i % 300)), 1000 + i * 7, "Deposit")
  }
  for (let i = 0; i < 3; i++) addTx(`t-mark-${i}`, "acc-t1", dayAgo(2 + i), -(555 + i), "Exchanged to USD")

  resetCounts()
  const result = await detectTransfers("hh")
  assert.deepEqual(result, { paired: 230, marked: 3 })
  // category read, rows, household currency, a missing transfer category's insert, then 233 updates in 3 batches
  assert.equal(d1Batches, 3)
  assert.ok(d1Calls <= 8, `expected <=8 D1 calls, got ${d1Calls}`)
  const rows = sqlite.prepare("SELECT transfer_id AS t, count(*) AS n FROM \"transaction\" WHERE id LIKE 't-out-%' OR id LIKE 't-in-%' GROUP BY transfer_id").all()
  assert.equal(rows.length, 230)
  assert.ok(rows.every((row) => row.t !== null && row.n === 2))
  assert.equal(sqlite.prepare("SELECT count(*) AS n FROM \"transaction\" WHERE id LIKE 't-mark-%' AND category_source = 'rule' AND transfer_id IS NULL").get().n, 3)

  resetCounts()
  assert.deepEqual(await detectTransfers("hh"), { paired: 0, marked: 0 })
  assert.equal(d1Batches, 0, "nothing to write sends no batch")
})

test("detectRecurring skips sparse accounts and sees changes made during earlier writes", async () => {
  const sparse = Array.from({ length: 81 }, (_, i) => `sparse-${i}`)
  for (const id of sparse) {
    addAccount(id)
    addTx(id, id, dayAgo(10), -1299, "Streamco")
  }
  resetCounts()
  await detectRecurring("hh", sparse)
  assert.equal(d1Calls, 2, "one account lookup per 80 ids")

  const ids = ["race-a", "race-b", "race-c"]
  for (const id of ids) {
    addAccount(id)
    for (const day of [10, 375]) addTx(`${id}-${day}`, id, dayAgo(day), -1299, "Streamco")
  }
  await detectRecurring("hh", ["race-c"])
  sqlite.exec(`
    UPDATE "transaction" SET excluded = 1 WHERE account_id = 'race-c';
    CREATE TEMP TRIGGER edit_during_detection AFTER INSERT ON recurring WHEN NEW.account_id = 'race-a'
    BEGIN
      UPDATE "transaction" SET hidden = 1 WHERE account_id = 'race-b';
      UPDATE recurring SET status = 'confirmed' WHERE account_id = 'race-c';
    END;
  `)
  await detectRecurring("hh", ids)
  sqlite.exec("DROP TRIGGER edit_during_detection")
  const rows = sqlite.prepare("SELECT account_id, status FROM recurring WHERE account_id LIKE 'race-%' ORDER BY account_id").all()
  assert.deepEqual(rows.map((row) => [row.account_id, row.status]), [["race-a", "detected"], ["race-c", "confirmed"]])
})

test("detectRecurring updates, inserts and removes series in one batch per account", async () => {
  addAccount("acc-r1")
  const series = (name, count, amount, start = 10) => {
    for (let i = 0; i < count; i++) addTx(`r-${name}-${i}`, "acc-r1", dayAgo(start + 30 * i), amount, `Streamco ${name}`)
  }
  for (const name of ["alpha", "bravo", "charlie", "delta", "echo", "foxtrot", "golf", "hotel"]) series(name, 5, -1299)

  resetCounts()
  await detectRecurring("hh", ["acc-r1"])
  assert.equal(sqlite.prepare("SELECT count(*) AS n FROM recurring WHERE account_id = 'acc-r1'").get().n, 8)
  assert.equal(d1Batches, 1, "8 inserts in 2 statements, one batch")

  sqlite.prepare("UPDATE recurring SET status = 'confirmed' WHERE account_id = 'acc-r1' AND key = 'out:streamco alpha'").run()
  sqlite.prepare("UPDATE recurring SET amount_minor = 1, next_date = '2020-01-01' WHERE account_id = 'acc-r1'").run()
  sqlite.prepare("UPDATE \"transaction\" SET excluded = 1 WHERE id LIKE 'r-alpha-%' OR id LIKE 'r-bravo-%'").run()
  series("india", 5, -500)

  resetCounts()
  await detectRecurring("hh", ["acc-r1"])
  assert.equal(d1Batches, 1)
  assert.equal(d1Calls, 4, "accounts, transactions, recurring rows, one batch")
  const rows = Object.fromEntries(sqlite.prepare("SELECT key, amount_minor AS m, next_date AS n, status FROM recurring WHERE account_id = 'acc-r1'").all().map((row) => [row.key, row]))
  assert.equal(Object.keys(rows).length, 8, "bravo removed, india added, confirmed alpha kept")
  assert.equal(rows["out:streamco bravo"], undefined)
  assert.equal(rows["out:streamco charlie"].m, -1299)
  assert.equal(rows["out:streamco india"].m, -500)
  assert.equal(rows["out:streamco alpha"].status, "confirmed")
  assert.equal(rows["out:streamco alpha"].m, 1, "a confirmed series keeps its values")
  assert.ok(rows["out:streamco alpha"].n > "2020-01-01", "but its next date moves past today")
})

test("a deleted category leaves every split transaction in one batch", async () => {
  sqlite.exec("INSERT INTO category (id, household_id, name) VALUES ('cat-gone', 'hh', 'Gone')")
  const insReview = sqlite.prepare("INSERT INTO transaction_review (transaction_id, revision) VALUES (?, 'before')")
  const insSplit = sqlite.prepare("INSERT INTO transaction_split (transaction_id, position, category_id, amount_minor) VALUES (?, ?, ?, ?)")
  insTx.run("unsplit", "dk-unsplit", -1000, "No split", now)
  insReview.run("unsplit")
  for (let i = 0; i < 40; i++) {
    insTx.run(`split-${i}`, `dk-split-${i}`, -1000, `Split ${i}`, now)
    insReview.run(`split-${i}`)
    insSplit.run(`split-${i}`, 0, "cat-food", -600)
    insSplit.run(`split-${i}`, 1, i % 2 ? "cat-gone" : "cat-work", -400)
  }
  resetCounts()
  await remapReviewCategories("hh", new Map([["cat-gone", null]]))
  assert.equal(d1Calls, 1)
  assert.equal(rowsRead, 0, "no split crosses the database boundary")
  const parts = Map.groupBy(sqlite.prepare("SELECT * FROM transaction_split ORDER BY position").all(), part => part.transaction_id)
  const rows = sqlite.prepare("SELECT t.id, r.revision, t.category_locked AS locked FROM transaction_review r JOIN \"transaction\" t ON t.id = r.transaction_id WHERE t.id LIKE 'split-%' ORDER BY t.rowid").all()
  rows.forEach((row, i) => {
    assert.deepEqual(parts.get(row.id).map((part) => [part.category_id, part.amount_minor]), [["cat-food", -600], [i % 2 ? null : "cat-work", -400]])
    assert.equal(row.revision !== "before", i % 2 === 1)
    assert.equal(row.locked, 1)
  })
})

test("saved plans are read together, without those that name a hidden account or a payment that's gone", async () => {
  sqlite.prepare("INSERT INTO user (id, name, email, email_verified, created_at, updated_at) VALUES ('u2', 'Bo', 'bo@example.com', 1, ?, ?)").run(now, now)
  sqlite.prepare("INSERT INTO financial_account (id, household_id, owner_id, name, institution, kind, currency, balance_minor, visibility, household_permission, include_in_net_worth, archived, created_at) VALUES ('acc-private', 'hh', 'u2', 'Private', 'ING', 'checking', 'EUR', 0, 'private', 'view', 1, 0, ?)").run(now)
  const insSeries = sqlite.prepare("INSERT INTO recurring (id, household_id, account_id, key, name, amount_minor, currency, cadence, next_date, last_date, occurrences) VALUES (?, 'hh', ?, ?, ?, -100, 'EUR', 'monthly', '2027-01-01', '2026-12-01', 3)")
  insSeries.run("series-shared", "acc-1", "ks", "Shared")
  insSeries.run("series-private", "acc-private", "kp", "Private")
  const insPlan = sqlite.prepare("INSERT INTO forecast_plan (id, household_id, owner_id, name, visibility, scenario, updated_at) VALUES (?, 'hh', 'u2', ?, 'household', ?, ?)")
  const plan = (id, scenario) => insPlan.run(id, id, JSON.stringify({ skip: [], ...scenario }), now)
  for (let i = 0; i < 10; i++) plan(`shared-${i}`, { accountId: "acc-1", skip: ["series-shared"] })
  plan("private-account", { accountId: "acc-private" })
  plan("private-payment", { skip: ["series-private"] })
  plan("gone-payment", { skip: ["series-shared", "series-gone"] })

  resetCounts()
  const plans = await listForecastPlans(who)
  assert.deepEqual(plans.map((row) => row.id).sort(), Array.from({ length: 10 }, (_, i) => `shared-${i}`))
  assert.equal(d1Calls, 3)
})

test("repeat sync skips unchanged rows across chunks, scopes keys to the account and retries a dropped lookup", async () => {
  addAccount("repeat")
  const account = { id: "repeat", householdId: "hh" }
  const bank = { date: "2026-02-01", amountMinor: -320, description: "Coffee", currency: "EUR" }
  const rows = Array.from({ length: 2000 }, (_, i) => ({ ...bank, externalId: `bank-${i}` }))
  rows.push(bank, bank)
  assert.equal(await insertTransactions(account, rows, []), 2002)
  resetCounts()
  assert.equal(await insertTransactions(account, rows, []), 0)
  assert.equal(d1Calls, 3)
  assert.equal(d1Batches, 0)
  assert.equal(await insertTransactions({ id: "acc-1", householdId: "hh" }, [rows[0]], []), 1)

  const next = [{ ...bank, externalId: "new" }, ...rows]
  resetCounts()
  const prepare = d1Client.prepare
  try {
    d1Client.prepare = (query) => {
      if (d1Calls === 1) throw new Error("disconnected")
      return prepare(query)
    }
    await assert.rejects(insertTransactions(account, next, []), (error) => error.cause?.message === "disconnected")
  } finally {
    d1Client.prepare = prepare
  }
  assert.equal(d1Batches, 0)
  assert.equal(await insertTransactions(account, next, [{ match: "coffee", categoryId: "cat-food" }]), 1)
  assert.equal(sqlite.prepare(`SELECT category_id FROM "transaction" WHERE external_id = 'new'`).get().category_id, "cat-food")
})

test("Stripe refreshes only changed settlement data and preserves private edits", async () => {
  addAccount("stripe")
  const account = { id: "stripe", householdId: "hh" }
  const row = {
    externalId: "txn_123", dedupeKey: "stripe:txn_123", date: "2026-02-01", amountMinor: 970, description: "Stripe charge", currency: "EUR",
    payment: { grossMinor: 1000, feeMinor: 30, netMinor: 970, status: "pending", availableOn: "2026-02-03T00:00:00.000Z", type: "charge", reportingCategory: "charge", sourceId: null },
  }
  assert.equal(await insertTransactions(account, [row], []), 1)
  sqlite.exec(`UPDATE "transaction" SET hidden = 1, excluded = 1, note = 'mine', category_locked = 1, category_id = 'cat-work' WHERE account_id = 'stripe'`)
  resetCounts()
  assert.equal(await insertTransactions(account, [row], []), 0)
  assert.equal(d1Batches, 0)
  const settled = { ...row, payment: { ...row.payment, status: "available" } }
  assert.equal(await insertTransactions(account, [row, settled], []), 0)
  settled.payment.sourceId = "ch_123"
  assert.equal(await insertTransactions(account, [settled], []), 0)
  const stored = sqlite.prepare(`SELECT payment, status, hidden, excluded, note, category_locked, category_id FROM "transaction" WHERE account_id = 'stripe'`).get()
  assert.deepEqual({ ...stored, payment: JSON.parse(stored.payment) }, {
    payment: settled.payment, status: "booked", hidden: 1, excluded: 1, note: "mine", category_locked: 1, category_id: "cat-work",
  })
  resetCounts()
  assert.equal(await insertTransactions(account, [settled], []), 0)
  assert.equal(d1Batches, 0)
})

test("overview batches staking and quotes while respecting each wallet's hidden rewards", async (t) => {
  const position = sqlite.prepare(`INSERT INTO staking_position
    (account_id, chain, symbol, decimals, liquid, active, inactive, retired, observed_at, coverage_from, coverage_to, updated_at)
    VALUES (?, 'nimiq', 'NIM', 5, '0', '12345678', '3', '2', '2026-03-01', '2025-01-01', '2026-03-01', 1)`)
  const event = sqlite.prepare("INSERT INTO staking_event (account_id, id, at, kind, atoms, evidence) VALUES (?, ?, ?, ?, ?, 'test')")
  const wallets = Array.from({ length: 101 }, (_, i) => ({ id: `wallet-${i}`, name: `wallet-${i}`, ownerId: "u1", currency: "EUR" }))
  for (const { id } of wallets) {
    addAccount(id)
    position.run(id)
    event.run(id, "same:hash:value", "2026-01-01", "reward_paid", "9007199254740993")
    event.run(id, "restake:digest", "2026-01-02", "reward_restaked", "7")
    event.run(id, "fee:fee", "2026-01-02", "fee", "20")
    event.run(id, "late:value", "2026-03-01", "reward_paid", "10")
  }
  addTx("hidden-reward", "wallet-0", "2026-01-01", 100, "Reward")
  sqlite.exec(`UPDATE "transaction" SET hidden = 1, external_id = 'same:hash' WHERE id = 'hidden-reward'`)
  const partner = { ...who, userId: "partner" }
  const fetchPrice = t.mock.method(globalThis, "fetch", async () => Response.json({ nim: { eur: 0.01, jpy: 2 } }))
  resetCounts()
  const rows = await stakingOverview(partner, wallets, (minor) => minor)
  assert.equal(rows.length, 101)
  assert.equal(d1Calls, 6, "two batches each for positions, rewards and hidden hashes")
  assert.equal(fetchPrice.mock.callCount(), 1)
  const first = rows.find((row) => row.accountId === "wallet-0")
  assert.equal(first.rewards, "0.00007")
  assert.equal(first.staked, "123.45683")
  assert.equal(first.stakedValueMinor, 123)
  assert.equal(rows.find((row) => row.accountId === "wallet-1").rewards, "90071992547.41")
  assert.equal((await stakingView(partner, wallets[0], "EUR")).amounts.rewards, first.rewards)
  assert.equal((await stakingOverview(who, [wallets[0]], (minor) => minor))[0].rewards, "90071992547.41")

  const mixed = await stakingOverview(who, [wallets[0], { ...wallets[1], currency: "JPY" }], (minor, currency) => currency === "JPY" ? minor * 2 : minor)
  assert.equal(mixed.find((row) => row.accountId === "wallet-1").stakedValueMinor, 494)
  assert.equal(fetchPrice.mock.callCount(), 2)

  sqlite.exec("UPDATE financial_account SET visibility = 'private' WHERE id = 'wallet-1'")
  kvStore.clear()
  fetchPrice.mock.mockImplementation(async () => { throw new Error("offline") })
  const { staking } = await overview(partner, "household")
  assert.equal(staking.length, 100)
  assert.ok(staking.every((row) => row.accountId !== "wallet-1" && row.stakedValueMinor === null))
  assert.equal(staking.find((row) => row.accountId === "wallet-0").rewards, first.rewards)
})

test("an import pairs its rows without reading the household's other months", async () => {
  sqlite.exec("SAVEPOINT near")
  try {
    sqlite.exec(`UPDATE "transaction" SET excluded = 1`)
    addAccount("near")
    addAccount("other")
    for (let i = 0; i < 300; i++) addTx(`far-${i}`, "other", dayAgo(60 + i), -100 - i, "Shop")
    addTx("before", "other", dayAgo(34), 5000, "Deposit")
    addTx("after", "other", dayAgo(16), 6000, "Deposit")
    addTx("too-early", "other", dayAgo(35), 7000, "Deposit")
    addTx("too-late", "other", dayAgo(15), 8000, "Deposit")
    const rows = [[30, -50], [20, -60], [30, -70], [20, -80]].map(([days, amount]) =>
      ({ date: dayAgo(days), amount, description: "Transfer to my savings" }))
    const account = { id: "near", householdId: "hh", currency: "EUR" }
    resetCounts()
    assert.deepEqual(await importRows(account, rows, { set() {}, warn: assert.fail }, who), { added: 4, skipped: 0 })
    assert.ok(rowsRead < 50, `expected only nearby rows, got ${rowsRead}`)
    const paired = sqlite.prepare(`SELECT id FROM "transaction" WHERE account_id = 'other' AND transfer_id IS NOT NULL ORDER BY id`).all()
    assert.deepEqual(paired.map((row) => row.id), ["after", "before"])

    // A date the calendar can't go past still leaves the other rows paired.
    addTx("today", "other", dayAgo(0), 9000, "Deposit")
    await importRows(account, [{ date: dayAgo(0), amount: -90, description: "Transfer to my savings" }, { date: "9999-12-31", amount: -1, description: "Typo" }], { set() {}, warn: assert.fail }, who)
    assert.ok(sqlite.prepare(`SELECT transfer_id AS t FROM "transaction" WHERE id = 'today'`).get().t)
  } finally {
    sqlite.exec("ROLLBACK TO near; RELEASE near")
  }
})

test("an import leaves a waiting transfer to its closer match just outside the imported dates", async () => {
  sqlite.exec("SAVEPOINT chain")
  try {
    sqlite.exec(`UPDATE "transaction" SET excluded = 1`)
    for (const id of ["chain-new", "chain-a", "chain-b"]) addAccount(id)
    // Older rows an earlier check never matched. Each middle row can pair with the import or with the row past it.
    addTx("early-out", "chain-a", dayAgo(36), -5000, "Transfer to my savings")
    addTx("early-in", "chain-b", dayAgo(33), 5000, "Deposit")
    addTx("late-out", "chain-a", dayAgo(17), -6000, "Transfer to my savings")
    addTx("late-in", "chain-b", dayAgo(15), 6000, "Deposit")
    const rows = [{ date: dayAgo(30), amount: -50, description: "Transfer to my savings" }, { date: dayAgo(20), amount: 60, description: "Deposit" }]
    await importRows({ id: "chain-new", householdId: "hh", currency: "EUR" }, rows, { set() {}, warn: assert.fail }, who)
    const pairs = sqlite.prepare(`SELECT group_concat(id) AS ids FROM (SELECT id, transfer_id FROM "transaction" WHERE account_id LIKE 'chain-%' AND transfer_id IS NOT NULL ORDER BY id) GROUP BY transfer_id ORDER BY ids`).all()
    assert.deepEqual(pairs.map((row) => row.ids), ["early-in,early-out", "late-in,late-out"])
  } finally {
    sqlite.exec("ROLLBACK TO chain; RELEASE chain")
  }
})

test("the nightly run pairs what a failed check left in a household without connections", async () => {
  sqlite.exec("SAVEPOINT failed")
  const prepare = d1Client.prepare
  try {
    sqlite.exec(`UPDATE "transaction" SET excluded = 1`)
    addAccount("manual-a")
    addAccount("manual-b")
    addTx("waiting", "manual-b", dayAgo(40), 5000, "Deposit")
    const account = { id: "manual-a", householdId: "hh", currency: "EUR" }
    const rows = [{ date: dayAgo(40), amount: -50, description: "Transfer to my savings" }]
    const warnings = []
    d1Client.prepare = (query) => {
      if (query.includes('"category"."kind"')) throw new Error("database dropped")
      return prepare(query)
    }
    assert.deepEqual(await importRows(account, rows, { set() {}, warn: (message) => warnings.push(message) }, who), { added: 1, skipped: 0 })
    d1Client.prepare = prepare
    assert.deepEqual(warnings, ["Transfer detection failed"])
    assert.deepEqual(await importRows(account, rows, { set() {}, warn: assert.fail }, who), { added: 0, skipped: 1 })
    const waiting = () => sqlite.prepare(`SELECT transfer_id AS t FROM "transaction" WHERE id = 'waiting'`).get().t
    assert.equal(waiting(), null)
    for (const { householdId } of await transferHouseholds()) await detectTransfers(householdId)
    assert.ok(waiting())
  } finally {
    d1Client.prepare = prepare
    sqlite.exec("ROLLBACK TO failed; RELEASE failed")
  }
})

test("CSV retries keep every occurrence across requests and only one activity per transaction", async () => {
  addAccount("csv")
  const addRule = sqlite.prepare("INSERT INTO rule (id, household_id, match, category_id, exclude) VALUES (?, 'hh', ?, 'cat-food', 0)")
  for (let i = 0; i < 100; i++) addRule.run(`shop-${i}`, `Shop ${i}`)
  addRule.run("coffee", "coffee")
  const account = { id: "csv", householdId: "hh", currency: "EUR" }
  const lines = Array.from({ length: 5001 }, (_, i) =>
    `2026-03-01;-1.00;${i === 499 || i === 500 ? "Coffee" : i === 5000 ? "COFFEE" : `Shop ${i}`}`)
  const { rows, mapping } = suggestCsvMapping(["Date;Amount;Description", ...lines].join("\n"))
  const parsed = mapCsvRows(rows, mapping)
  const batches = [...csvBatches(parsed)]
  assert.deepEqual(batches.map((batch) => batch.length), [...Array(10).fill(500), 1])
  assert.equal(parse(ImportRows, batches.slice(0, 10).flat()).length, 5000)
  const send = (chunk) => importRows(account, parse(ImportRows, JSON.parse(JSON.stringify(chunk))), { set() {}, warn: assert.fail }, who)
  const batch = d1Client.batch
  resetCounts()
  try {
    d1Client.batch = async (statements) => {
      const result = await batch(statements)
      if (d1Batches === 1) throw new Error("response dropped after commit")
      return result
    }
    await assert.rejects(send(batches[0]), /response dropped/)
  } finally {
    d1Client.batch = batch
  }
  sqlite.exec(`UPDATE "transaction" SET hidden = 1, note = 'private', excluded = 1, category_locked = 1, category_id = 'cat-work'
    WHERE account_id = 'csv' AND description = 'Coffee'`)
  assert.deepEqual(await send(batches[0]), { added: 0, skipped: 500 })
  for (const chunk of batches.slice(1)) assert.deepEqual(await send(chunk), { added: chunk.length, skipped: 0 })
  resetCounts()
  for (const chunk of csvBatches(parsed)) assert.deepEqual(await send(chunk), { added: 0, skipped: chunk.length })
  assert.equal(d1Batches, 11)
  assert.equal(batchedStatements, 42)
  const stats = sqlite.prepare(`SELECT count(*) n, count(distinct t.id) ids, sum(lower(description) = 'coffee') coffees,
    sum(category_id = 'cat-food' AND category_source = 'rule') filed,
    sum(hidden AND excluded AND category_locked AND note = 'private' AND category_id = 'cat-work') edits
    FROM "transaction" t JOIN transaction_activity a ON a.transaction_id = t.id
    WHERE t.account_id = 'csv' AND a.user_id = 'u1' AND json_extract(a.event, '$.subject') = t.id AND json_extract(a.event, '$.action') = 'imported'`).get()
  assert.deepEqual({ ...stats }, { n: 5001, ids: 5001, coffees: 3, filed: 5000, edits: 1 })
})

test("a lost answer to a new account is recovered with its id, never by sending newAccount again", async () => {
  assert.equal(addTransactions.annotations.idempotentHint, false)
  assert.match(addTransactions.description, /newAccount isn't safe to send again/)
  assert.match(MCP_INSTRUCTIONS, /newAccount call is lost, don't send it again/)

  const call = async (tool, input) => {
    const { value, issues } = await tool.input["~standard"].validate(input)
    assert.equal(issues, undefined)
    return (await tool.handler(value, { event: {} })).structuredContent
  }
  const listed = async () => (await call(getFinances, { view: "accounts" })).accounts.map((account) => account.id)
  const stored = (id) => sqlite.prepare('SELECT count(*) n FROM "transaction" WHERE account_id = ?').get(id).n
  const rows = Array.from({ length: 5 }, (_, i) => ({ date: "2026-04-01", amount: -1 - i, description: `Lost ${i}` }))
  const newAccount = { name: "Lost answer", currency: "eur", kind: "savings" }

  // The user already has an account with the same name and rows. Recovery must leave it alone.
  const twin = (await call(addTransactions, { newAccount, rows })).account.id
  for (const saved of [0, 2, 5]) {
    const before = await listed()
    const batch = d1Client.batch
    try {
      // The account is always saved. With 0 rows the import fails first; otherwise the answer is lost after the commit.
      if (saved === 0) d1Client.batch = async () => { throw new Error("import failed") }
      const lost = call(addTransactions, { newAccount, rows: rows.slice(0, saved || rows.length) })
      if (saved === 0) await assert.rejects(lost, /import failed|Failed query/)
      else await lost
    } finally {
      d1Client.batch = batch
    }
    const created = (await listed()).filter((id) => !before.includes(id))
    assert.equal(created.length, 1)
    const [account] = created // The user confirms this id.
    assert.equal(stored(account), saved)

    const { added, skipped } = await call(addTransactions, { account, rows })
    assert.deepEqual({ added, skipped }, { added: 5 - saved, skipped: saved })
    const again = await call(addTransactions, { account, rows })
    assert.deepEqual({ added: again.added, skipped: again.skipped }, { added: 0, skipped: 5 })
    assert.equal(stored(account), 5)
    assert.equal(stored(twin), 5)
    assert.equal((await listed()).length, before.length + 1)
  }

  // Why the guidance exists: the same newAccount call again makes another account with its own copy of the rows.
  const before = await listed()
  await call(addTransactions, { newAccount, rows })
  await call(addTransactions, { newAccount, rows })
  assert.equal((await listed()).length, before.length + 2)
})

test("confirmRecurring saves many payments at once and keeps each account's permissions", async () => {
  const user = sqlite.prepare("INSERT INTO user (id, name, email, email_verified, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)")
  user.run("cr-2", "Cy", "cy@example.com", now, now)
  sqlite.prepare("INSERT INTO organization (id, name, slug, created_at) VALUES ('cr-hh', 'Other', 'cr-other', ?)").run(now)
  const account = sqlite.prepare("INSERT INTO financial_account (id, household_id, owner_id, name, kind, currency, balance_minor, visibility, household_permission, include_in_net_worth, archived, created_at) VALUES (?, ?, 'cr-2', ?, 'checking', 'EUR', 0, ?, ?, 1, 0, ?)")
  account.run("cr-shared", "hh", "Shared", "household", "edit", now)
  account.run("cr-view", "hh", "View", "household", "view", now)
  account.run("cr-private", "hh", "Private", "private", "edit", now)
  account.run("cr-elsewhere", "cr-hh", "Elsewhere", "household", "edit", now)
  const payment = sqlite.prepare("INSERT INTO recurring (id, household_id, account_id, key, name, amount_minor, currency, cadence, last_date, next_date, occurrences, status, updated_at) VALUES (?, ?, ?, ?, ?, -900, 'EUR', 'monthly', '2026-02-05', '2026-03-05', 4, ?, ?)")
  const add = (id, accountId, status = "detected", household = "hh") => payment.run(id, household, accountId, id, id, status, now)
  const mine = Array.from({ length: 94 }, (_, index) => `cr-mine-${index}`)
  for (const id of mine) add(id, "acc-1")
  add("cr-a", "cr-shared")
  add("cr-b", "cr-view")
  add("cr-c", "cr-private")
  add("cr-d", "cr-elsewhere", "detected", "cr-hh")
  add("cr-e", "acc-1", "dismissed")
  add("cr-unasked", "acc-1")
  const statusOf = (id) => sqlite.prepare("SELECT status FROM recurring WHERE id = ?").get(id).status

  const ids = [...mine, "cr-a", "cr-b", "cr-c", "cr-d", "cr-e", "cr-missing"]
  assert.equal(ids.length, 100)
  resetCounts()
  const items = await confirmRecurring(who, ids)
  assert.ok(d1Calls <= 4, `expected <=4 D1 calls for 100 payments, got ${d1Calls}`)
  const answered = new Map(items.map((item) => [item.id, item.status]))
  assert.equal(items.length, 97)
  for (const id of [...mine, "cr-a"]) assert.equal(answered.get(id), "confirmed")
  assert.equal(answered.get("cr-b"), "detected")
  assert.equal(answered.get("cr-e"), "dismissed")
  for (const id of ["cr-c", "cr-d", "cr-missing"]) assert.ok(!answered.has(id))
  for (const id of ["cr-b", "cr-c", "cr-d", "cr-unasked"]) assert.equal(statusOf(id), "detected")

  // Someone dismisses one before a lost answer is sent again.
  sqlite.prepare("UPDATE recurring SET status = 'dismissed' WHERE id = 'cr-mine-0'").run()
  const again = new Map((await confirmRecurring(who, ids)).map((item) => [item.id, item.status]))
  assert.equal(again.get("cr-mine-0"), "dismissed")
  assert.equal(again.get("cr-mine-1"), "confirmed")
})

test("categorizeWithAi saves a round in one batch and keeps what people changed while it asked", async () => {
  sqlite.prepare("INSERT INTO organization (id, name, slug, created_at) VALUES ('ai-hh', 'AI', 'ai', ?)").run(now)
  sqlite.prepare("INSERT INTO member (id, organization_id, user_id, role, created_at) VALUES ('ai-m', 'ai-hh', 'u1', 'member', ?)").run(now)
  sqlite.prepare("INSERT INTO financial_account (id, household_id, owner_id, name, kind, currency, balance_minor, visibility, household_permission, include_in_net_worth, archived, created_at) VALUES ('ai-acc', 'ai-hh', 'u1', 'Mine', 'checking', 'EUR', 0, 'household', 'edit', 1, 0, ?)").run(now)
  for (let i = 0; i < 20; i++) sqlite.prepare("INSERT INTO category (id, household_id, name, kind) VALUES (?, 'ai-hh', ?, 'expense')").run(`ai-c${i}`, `C${i}`)
  const row = sqlite.prepare("INSERT INTO \"transaction\" (id, household_id, account_id, dedupe_key, date, amount_minor, currency, description, created_at) VALUES (?, 'ai-hh', 'ai-acc', ?, '2026-02-05', -500, 'EUR', ?, ?)")
  // Row i belongs to category i % 20. AI is sure about the first hundred and only guesses the rest.
  for (let i = 0; i < 200; i++) row.run(`ai-${i}`, `ai-${i}`, `Shop ${i}`, now)
  let first = true
  globalThis.__BULK_BATCH_MOCK__.ask = async (state) => {
    if (first) {
      first = false
      sqlite.prepare("DELETE FROM category WHERE id = 'ai-c7'").run()
      sqlite.prepare("UPDATE \"transaction\" SET category_id = 'ai-c1', category_source = 'manual', category_locked = 1 WHERE id = 'ai-0'").run()
      sqlite.prepare("UPDATE \"transaction\" SET category_locked = 1 WHERE id = 'ai-102'").run()
    }
    return [null, Object.fromEntries(state.transactions.flatMap(({ description }, index) => {
      const i = Number(description.slice(5))
      return [[`category_${index}`, { choice: `C${i % 20}`, confidence: i < 100 ? 0.9 : 0.4 }], [`fits_${index}`, { chance: 0.9 }]]
    }))]
  }
  const caller = { userId: "u1", householdId: "ai-hh" }
  const saved = (id) => ({ ...sqlite.prepare("SELECT category_id AS category, category_source AS source, ai_guess_id AS guess, ai_checked_at IS NOT NULL AS checked FROM \"transaction\" WHERE id = ?").get(id) })

  resetCounts()
  // Five sure rows and five guesses named the deleted category; one row was filed by hand.
  assert.deepEqual(await categorizeWithAi("ai-hh", { caller }, { limit: 200 }), { asked: 200, categorized: 94, remaining: 10 })
  assert.equal(d1Batches, 1)
  assert.ok(d1Calls <= 8, `expected <=8 D1 calls for a round, got ${d1Calls}`)
  assert.deepEqual(saved("ai-0"), { category: "ai-c1", source: "manual", guess: null, checked: 0 })
  assert.deepEqual(saved("ai-1"), { category: "ai-c1", source: "ai", guess: null, checked: 1 })
  // Left without a category by hand, so no guess comes back.
  assert.deepEqual(saved("ai-102"), { category: null, source: null, guess: null, checked: 0 })
  assert.deepEqual(saved("ai-101"), { category: null, source: null, guess: "ai-c1", checked: 1 })
  for (const id of ["ai-7", "ai-107"]) assert.deepEqual(saved(id), { category: null, source: null, guess: null, checked: 0 })
})

/** A household of its own with one account of 40 uncategorized rows, two gateway requests a round. */
function aiHousehold(hh) {
  sqlite.prepare("INSERT INTO organization (id, name, slug, created_at) VALUES (?, ?, ?, ?)").run(hh, hh, hh, now)
  for (const kind of ["Food", "Fun"]) sqlite.prepare("INSERT INTO category (id, household_id, name, kind) VALUES (?, ?, ?, 'expense')").run(`${hh}-${kind}`, hh, kind)
  aiAccount(hh, `${hh}-acc`, "household", 40)
}
function aiAccount(hh, id, visibility, rows) {
  sqlite.prepare("INSERT INTO financial_account (id, household_id, owner_id, name, kind, currency, balance_minor, visibility, household_permission, include_in_net_worth, archived, created_at) VALUES (?, ?, 'u1', ?, 'checking', 'EUR', 0, ?, 'edit', 1, 0, ?)").run(id, hh, id, visibility, now)
  for (let i = 0; i < rows; i++)
    sqlite.prepare("INSERT INTO \"transaction\" (id, household_id, account_id, dedupe_key, date, amount_minor, currency, description, created_at) VALUES (?, ?, ?, ?, '2026-02-05', -500, 'EUR', ?, ?)").run(`${id}-${i}`, hh, id, `${id}-${i}`, `${id} ${i}`, now)
}
/** A slow gateway that is sure of everything and keeps what it was asked. */
function slowGateway(asked, answer = async () => {}) {
  globalThis.__BULK_BATCH_MOCK__.ask = async (state) => {
    asked.push(...state.transactions.map((row) => row.description))
    await new Promise((resolve) => setTimeout(resolve, 50))
    const error = await answer()
    if (error) return [error]
    return [null, Object.fromEntries(state.transactions.flatMap((_, index) => [[`category_${index}`, { choice: "Food", confidence: 0.9 }], [`fits_${index}`, { chance: 0.9 }]]))]
  }
}
const categorized = (hh) => sqlite.prepare("SELECT count(*) AS n FROM \"transaction\" WHERE household_id = ? AND category_source = 'ai' AND ai_checked_at IS NOT NULL").get(hh).n
const aiLease = (hh) => globalThis.__BULK_BATCH_MOCK__.leases.get(`ai-categorize:${hh}`)

test("rounds of one household at the same time never ask about the same row", async () => {
  aiHousehold("ai-twice")
  const asked = []
  slowGateway(asked)
  const caller = { userId: "u1", householdId: "ai-twice" }
  const rounds = await Promise.all([
    categorizeWithAi("ai-twice", { caller }, { limit: 200 }),
    categorizeWithAi("ai-twice", { caller }, { limit: 200 }),
    categorizeWithAi("ai-twice", { accounts: sql`1` }, { limit: 200 }),
  ])
  assert.deepEqual(rounds.map((round) => round.asked).sort(), [0, 0, 40])
  assert.equal(asked.length, 40)
  assert.equal(categorized("ai-twice"), 40)
  assert.deepEqual(await aiLease("ai-twice"), [undefined, null])
})

test("a round that waited applies what changed meanwhile, and asks only about its caller's rows", async () => {
  aiHousehold("ai-wait")
  aiAccount("ai-wait", "ai-wait-private", "private", 5)
  aiAccount("ai-wait", "ai-wait-late", "household", 5)
  const asked = []
  slowGateway(asked, async () => { sqlite.prepare("UPDATE financial_account SET visibility = 'private' WHERE id = 'ai-wait-late'").run() })
  const first = categorizeWithAi("ai-wait", { accounts: sql`${sql.identifier("financial_account")}.id = 'ai-wait-acc'` }, { limit: 200 })
  // Another member: the first member's private accounts are not theirs, even one made private during the wait.
  const second = await categorizeWithAi("ai-wait", { caller: { userId: "u2", householdId: "ai-wait" } }, { limit: 200 })
  assert.equal((await first).asked, 40)
  assert.deepEqual(second, { asked: 0, categorized: 0, remaining: 0 })
  assert.equal(asked.length, 40)

  sqlite.prepare("UPDATE financial_account SET visibility = 'household' WHERE id = 'ai-wait-late'").run()
  sqlite.prepare("INSERT INTO household_settings (household_id, currency) VALUES ('ai-wait', 'EUR')").run()
  slowGateway(asked, async () => { sqlite.prepare("UPDATE household_settings SET ai_categorize = 0 WHERE household_id = 'ai-wait'").run() })
  const caller = { userId: "u1", householdId: "ai-wait" }
  const [, off] = await Promise.all([categorizeWithAi("ai-wait", { caller }, { limit: 5 }), categorizeWithAi("ai-wait", { caller }, { limit: 5 })])
  assert.equal(off, null)
  assert.equal(asked.length, 45)
})

test("a failed AI save is tried again without asking again, and one that keeps failing leaves the rows for later", async (t) => {
  aiHousehold("ai-save")
  const { db } = globalThis.__BULK_BATCH_MOCK__
  const caller = { userId: "u1", householdId: "ai-save" }
  const asked = []
  slowGateway(asked)
  let failures = 2
  const batch = db.batch.bind(db)
  // The last statement fails, so what the batch wrote before it must go too.
  t.mock.method(db, "batch", (writes) => batch(failures-- > 0 ? [...writes, db.run(sql`insert into missing_table values (1)`)] : writes))
  await assert.rejects(categorizeWithAi("ai-save", { caller }, { limit: 200 }))
  assert.equal(categorized("ai-save"), 0)
  assert.deepEqual(await aiLease("ai-save"), [undefined, null])

  failures = 1
  assert.deepEqual(await categorizeWithAi("ai-save", { caller }, { limit: 200 }), { asked: 40, categorized: 40, remaining: 0 })
  assert.equal(categorized("ai-save"), 40)
  assert.equal(asked.length, 80)
})

test("a gateway outage frees the household for the next press", async () => {
  aiHousehold("ai-down")
  const caller = { userId: "u1", householdId: "ai-down" }
  slowGateway([], async () => new Error("gateway down"))
  await assert.rejects(categorizeWithAi("ai-down", { caller }, { limit: 200 }), /gateway down/)
  slowGateway([])
  assert.equal((await categorizeWithAi("ai-down", { caller }, { limit: 200 })).categorized, 40)
})

test("a press while AI hangs waits until every cancelled request ended, then asks", async (t) => {
  aiHousehold("ai-hang")
  const caller = { userId: "u1", householdId: "ai-hang" }
  const timeout = AbortSignal.timeout
  t.mock.method(AbortSignal, "timeout", () => timeout.call(AbortSignal, 100))
  let open = 0
  let cancelled = 0
  globalThis.__BULK_BATCH_MOCK__.ask = async (_state, _questions, { signal }) => {
    open++
    await new Promise((resolve) => signal.addEventListener("abort", resolve))
    // The second request takes a second longer to end than the first.
    await new Promise((resolve) => setTimeout(resolve, cancelled++ * 1000))
    open--
    throw signal.reason
  }
  const hung = assert.rejects(categorizeWithAi("ai-hang", { caller }, { limit: 200 }), { name: "TimeoutError" })
  while (open < 2) await new Promise((resolve) => setTimeout(resolve, 5))
  const asked = []
  const overlaps = []
  slowGateway(asked, async () => { overlaps.push(open) })
  assert.equal((await categorizeWithAi("ai-hang", { caller }, { limit: 200 })).categorized, 40)
  await hung
  assert.equal(cancelled, 2)
  assert.deepEqual(overlaps, [0, 0])
  assert.equal(asked.length, 40)
})

test("a round whose server died makes the next one give up after a minute", async (t) => {
  aiHousehold("ai-dead")
  const caller = { userId: "u1", householdId: "ai-dead" }
  const key = "ai-categorize:ai-dead"
  const { leases } = globalThis.__BULK_BATCH_MOCK__
  await leases.acquire(key, { ttl: 120 })
  const asked = []
  slowGateway(asked)
  const clock = Date.now
  let ahead = 0
  t.mock.method(Date, "now", () => clock() + ahead)
  const blocked = assert.rejects(categorizeWithAi("ai-dead", { caller }, { limit: 200 }), AiBusy)
  // Let it find the household busy before a minute passes.
  await new Promise((resolve) => setTimeout(resolve, 200))
  ahead = 61_000
  await blocked
  assert.equal(asked.length, 0)
})

test("a round slower than its lease keeps it, so another round can't start", async (t) => {
  aiHousehold("ai-slow")
  t.mock.timers.enable({ apis: ["setInterval"] })
  const { leases } = globalThis.__BULK_BATCH_MOCK__
  const key = "ai-categorize:ai-slow"
  const asked = []
  let others = 0
  slowGateway(asked, async () => {
    // Three minutes pass while AI answers: the lease runs down by 30 seconds, then its timer ticks.
    for (let i = 0; i < 6; i++) {
      sqlite.prepare("UPDATE vitehub_leases SET expires_at = expires_at - 30000 WHERE key = ?").run(key)
      t.mock.timers.tick(30_000)
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    const [, other] = await leases.acquire(key, { ttl: 120 })
    if (other) others++
  })
  assert.equal((await categorizeWithAi("ai-slow", { caller: { userId: "u1", householdId: "ai-slow" } }, { limit: 200 })).categorized, 40)
  assert.equal(others, 0)
  assert.equal(asked.length, 40)
})

test("a round that lost its lease stops asking, changes nothing the next one saved, and leaves its lease alone", async (t) => {
  aiHousehold("ai-stale")
  aiAccount("ai-stale", "ai-stale-more", "household", 60)
  const { leases } = globalThis.__BULK_BATCH_MOCK__
  const key = "ai-categorize:ai-stale"
  const caller = { userId: "u1", householdId: "ai-stale" }
  const acquire = leases.acquire
  let stale
  t.mock.method(leases, "acquire", async (...args) => {
    const result = await acquire(...args)
    stale ??= result[1]
    return result
  })
  const asked = { old: [], next: [] }
  const answers = (state, choice, confidence) => [null, Object.fromEntries(state.transactions.flatMap((_, i) => [[`category_${i}`, { choice, confidence }], [`fits_${i}`, { chance: 0.9 }]]))]
  let thaw
  const frozen = new Promise((resolve) => { thaw = resolve })
  let old = 0
  // The old round is sure of its first request and guesses the others.
  globalThis.__BULK_BATCH_MOCK__.ask = async (state) => {
    asked.old.push(...state.transactions.map((row) => row.description))
    const sure = old++ === 0
    await frozen
    return answers(state, "Fun", sure ? 0.9 : 0.4)
  }
  const first = categorizeWithAi("ai-stale", { caller }, { limit: 200 })
  while (old < 3) await new Promise((resolve) => setTimeout(resolve, 5))

  // Its server froze past the lease, and the next round takes over: sure of half of each request, guessing the rest.
  sqlite.prepare("UPDATE vitehub_leases SET expires_at = 0 WHERE key = ?").run(key)
  stale.expiresAt = new Date(0)
  const ask = globalThis.__BULK_BATCH_MOCK__.ask
  globalThis.__BULK_BATCH_MOCK__.ask = async (state) => {
    if (thawed) return ask(state)
    asked.next.push(...state.transactions.map((row) => row.description))
    const [, sure] = answers(state, "Food", 0.9)
    const [, unsure] = answers(state, "Food", 0.4)
    return [null, Object.fromEntries(Object.keys(sure).map((name) => [name, (Number(name.split("_")[1]) % 2 ? sure : unsure)[name]]))]
  }
  let thawed = false
  assert.equal((await categorizeWithAi("ai-stale", { caller }, { limit: 200 })).asked, 100)
  const rows = () => sqlite.prepare("SELECT id, category_id, ai_guess_id FROM \"transaction\" WHERE household_id = 'ai-stale' ORDER BY id").all().map((row) => ({ ...row }))
  const before = rows()
  const [, third] = await leases.acquire(key, { ttl: 120 })
  thawed = true
  thaw()
  await first
  const after = rows()
  t.diagnostic(`old round asked ${asked.old.length} of 100 rows, ${after.filter((row, i) => row.ai_guess_id !== before[i].ai_guess_id).length} guesses overwritten`)
  assert.equal(asked.old.length, 60)
  // What the next round filed stays, and so do its guesses; the old round may only file a row still without a category.
  assert.deepEqual(after.filter((_, i) => before[i].category_id), before.filter((row) => row.category_id))
  assert.deepEqual(after.map((row) => row.ai_guess_id), before.map((row) => row.ai_guess_id))
  assert.equal((await leases.get(key))[1]?.id, third.id)
})

test("what people change between a failed AI save and its second try stays", async (t) => {
  aiHousehold("ai-edit")
  const { db } = globalThis.__BULK_BATCH_MOCK__
  const caller = { userId: "u1", householdId: "ai-edit", role: "owner", via: "browser" }
  // Even rows are sure, odd ones a guess.
  globalThis.__BULK_BATCH_MOCK__.ask = async (state) => [null, Object.fromEntries(state.transactions.flatMap((row, i) => [
    [`category_${i}`, { choice: "Food", confidence: Number(row.description.split(" ")[1]) % 2 ? 0.4 : 0.9 }], [`fits_${i}`, { chance: 0.9 }],
  ]))]
  const batch = db.batch.bind(db)
  let failed = false
  t.mock.method(db, "batch", async (writes) => {
    if (failed) return batch(writes)
    failed = true
    await batch([...writes, db.run(sql`insert into missing_table values (1)`)]).catch(() => {})
    // Filed under Fun by hand, and deliberately left without a category.
    for (const [ids, category] of [["0,1", "ai-edit-Fun"], ["2,3", null]])
      for (const id of ids.split(",")) sqlite.prepare("UPDATE \"transaction\" SET category_id = ?, category_source = ?, category_locked = 1, ai_guess_id = NULL WHERE id = ?").run(category, category && "manual", `ai-edit-acc-${id}`)
    throw new Error("save failed")
  })
  assert.deepEqual(await categorizeWithAi("ai-edit", { caller }, { limit: 200 }), { asked: 40, categorized: 18, remaining: 0 })
  const row = (i) => ({ ...sqlite.prepare("SELECT category_id AS category, category_source AS source, category_locked AS locked, ai_guess_id AS guess FROM \"transaction\" WHERE id = ?").get(`ai-edit-acc-${i}`) })
  for (const i of [0, 1]) assert.deepEqual(row(i), { category: "ai-edit-Fun", source: "manual", locked: 1, guess: null })
  for (const i of [2, 3]) assert.deepEqual(row(i), { category: null, source: null, locked: 1, guess: null })
  assert.equal(row(5).guess, "ai-edit-Food")
})
