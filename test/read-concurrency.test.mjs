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

let rowsRead = 0
let active = 0
let maxParallel = 0
const resetTracking = () => {
  rowsRead = 0
  active = 0
  maxParallel = 0
}
const track = async (fn) => {
  active++
  if (active > maxParallel) maxParallel = active
  try {
    await new Promise((resolve) => setTimeout(resolve, 4))
    return fn()
  } finally {
    active--
  }
}

let dropReviewRead = false
let concurrentDismissalReads = 0
const reads = []
function statement(sqlStr, bound = []) {
  if (!bound.length) reads.push(sqlStr)
  if (bound.length && sqlStr.includes('from "alert_dismissal"') && sqlStr.includes("json_each")) concurrentDismissalReads = active
  assert.ok(bound.length <= 100, "D1 limits a statement to 100 parameters")
  return {
    bind: (...params) => statement(sqlStr, params),
    raw: () => track(() => {
      if (dropReviewRead && sqlStr.includes('join "transaction_review"')) {
        dropReviewRead = false
        throw new Error("disconnected")
      }
      const s = sqlite.prepare(sqlStr)
      s.setReturnArrays(true)
      const rows = s.all(...bound)
      rowsRead += rows.length
      return rows
    }),
    all: () => track(() => ({ results: sqlite.prepare(sqlStr).all(...bound), success: true, meta: {} })),
    first: () => track(() => sqlite.prepare(sqlStr).get(...bound) ?? null),
    run: () => track(() => { sqlite.prepare(sqlStr).run(...bound); return { results: [], success: true, meta: {} } }),
  }
}

const kvStore = new Map([
  ["banks:ES", { at: Date.now(), banks: [{ name: "ING", country: "ES", logo: "https://cdn.example/ing.png", maxConsentDays: 90 }] }],
  ["banks:DE", { at: Date.now(), banks: [{ name: "N26", country: "DE", logo: "https://cdn.example/n26.png", maxConsentDays: 90 }] }],
  ["banks:FR", { at: Date.now(), banks: [{ name: "BNP", country: "FR", logo: "https://cdn.example/bnp.png", maxConsentDays: 90 }] }],
])

let offline = false
const fxReads = []
let concurrentRateReads = 0
globalThis.__READ_CONCURRENCY_MOCK__ = {
  rates: async (base) => {
    fxReads.push(base)
    concurrentRateReads = active
    if (offline) throw new Error("offline")
    return { at: Date.now(), rates: { EUR: base === "SEK" ? 0.1 : 1, USD: 2, [base]: 1 } }
  },
  db: drizzle({ prepare: statement, batch: (writes) => Promise.all(writes.map(write => write.run())) }),
  kv: {
    get: (key) => track(() => [null, kvStore.get(key) ?? null]),
    set: async (key, value) => { kvStore.set(key, value); return [null] },
    delete: async (key) => { kvStore.delete(key); return [null] },
  },
}

const mocks = {
  "./connections": "export const summaryColumns = {}, toConnectionSummary = () => {};",
  "vite-hub/database": "export const db = globalThis.__READ_CONCURRENCY_MOCK__.db; export const defineDatabase = (x) => x;",
  "vite-hub/kv": "export const kv = globalThis.__READ_CONCURRENCY_MOCK__.kv;",
  "vite-hub/cache": "export const defineCachedFunction = () => globalThis.__READ_CONCURRENCY_MOCK__.rates;",
  "vite-hub/env": "export const useServerEnv = () => ({ enableBanking: {}, finance: {}, coingecko: {} });",
  "evlog": "export const log = { warn() {}, info() {}, error() {} };",
}

const aliases = registerHooks({
  resolve(specifier, context, next) {
    if (specifier in mocks) return { url: `data:text/javascript;base64,${Buffer.from(mocks[specifier]).toString("base64")}`, shortCircuit: true }
    if (specifier === "../providers/types") return { url: `data:text/javascript;base64,${Buffer.from('export const USER_AGENT = "test";').toString("base64")}`, shortCircuit: true }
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

const { bankLogos } = await import("../server/utils/bank-logos.ts")
const { detectTransfers } = await import("../server/utils/transfers.ts")
const { accountDetail, accountSummary, balanceHistory, dailyChanges, listAccounts } = await import("../server/utils/accounts.ts")
const { listRules, listRuleSuggestions } = await import("../server/utils/rules.ts")
const { createGoal, listGoals, updateGoal } = await import("../server/utils/goals.ts")
const { moneyFlow } = await import("../server/utils/flow.ts")
const { listBudgets } = await import("../server/utils/budgets.ts")
const { dismissAlert, listAlerts, restoreAlert, saveAlertSettings } = await import("../server/utils/alerts.ts")
const { overview } = await import("../server/utils/overview.ts")
const { recurringOverview } = await import("../server/utils/recurring.ts")
const { forecast } = await import("../server/utils/forecast.ts")
const { setupStatus } = await import("../server/utils/setup.ts")
const { spendingView } = await import("../server/mcp/views.ts")
aliases.deregister()

const now = Date.now()
sqlite.prepare("INSERT INTO organization (id, name, slug, created_at) VALUES (?, ?, ?, ?)").run("hh", "Home", "home", now)
sqlite.prepare("INSERT INTO user (id, name, email, email_verified, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)").run("u1", "Ada", "ada@example.com", now, now)
sqlite.prepare("INSERT INTO household_settings (household_id, currency) VALUES (?, ?)").run("hh", "EUR")
sqlite.prepare("INSERT INTO category (id, household_id, name, kind, icon, color) VALUES (?, ?, ?, ?, ?, ?)").run("cat-food", "hh", "Food", "expense", "i-lucide-utensils", "primary")
sqlite.prepare("INSERT INTO financial_account (id, household_id, owner_id, name, institution, kind, currency, balance_minor, visibility, household_permission, include_in_net_worth, archived, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 0, ?)")
  .run("acc-1", "hh", "u1", "Checking", "ING", "checking", "EUR", 250000, "household", "edit", now)
sqlite.prepare("INSERT INTO balance_snapshot (account_id, date, balance_minor) VALUES (?, ?, ?)").run("acc-1", "2026-01-01", 200000)
sqlite.prepare("INSERT INTO balance_snapshot (account_id, date, balance_minor) VALUES (?, ?, ?)").run("acc-1", "2026-02-05", 225000)
sqlite.prepare("INSERT INTO \"transaction\" (id, household_id, account_id, dedupe_key, date, amount_minor, currency, description, category_id, status, excluded, hidden, created_at) VALUES (?, ?, ?, ?, ?, ?, 'EUR', ?, ?, 'booked', 0, 0, ?)")
  .run("tx-1", "hh", "acc-1", "dk-1", "2026-02-05", -4500, "Groceries", "cat-food", now)
sqlite.prepare("INSERT INTO budget (id, household_id, owner_id, category_id, amount_minor, created_at) VALUES (?, ?, NULL, ?, ?, ?)").run("b-1", "hh", "cat-food", 30000, now)
sqlite.prepare("INSERT INTO budget_version (budget_id, effective_month, amount_minor, carry_enabled) VALUES (?, ?, ?, 0)").run("b-1", "2026-02", 30000)
sqlite.prepare("INSERT INTO goal (id, household_id, owner_id, name, icon, target_minor, saved_minor, allocation_reviewed, account_id, created_at) VALUES (?, ?, NULL, ?, ?, ?, ?, 1, ?, ?)")
  .run("g-1", "hh", "Reserve", "i-lucide-target", 100000, 50000, "acc-1", now)

const who = { userId: "u1", householdId: "hh", role: "owner", via: "browser" }

test("overview only needs rates for visible amounts, including foreign transactions on archived accounts", async (t) => {
  sqlite.exec("SAVEPOINT dashboard")
  t.after(() => {
    offline = false
    sqlite.exec("ROLLBACK TO dashboard; RELEASE dashboard")
  })
  sqlite.exec(`
    UPDATE household_settings SET currency = 'PLN';
    UPDATE financial_account SET currency = 'PLN';
    UPDATE "transaction" SET date = date('now'), currency = 'USD', hidden = 1;
  `)
  const partner = { ...who, userId: "u2" }
  const visible = await overview(partner, "household")
  assert.equal(visible.month.outMinor, 0)
  assert.deepEqual(visible.recent, [])
  assert.equal(visible.netWorthMinor, 250000)
  assert.ok(!fxReads.includes("PLN"))
  sqlite.exec("UPDATE financial_account SET archived = 1")
  offline = true
  assert.equal((await overview(who, "household")).month.outMinor, 4500)
  offline = false
  const result = await overview(who, "household")
  assert.equal(result.accountCount, 0)
  assert.equal(result.month.outMinor, 2250)
  assert.equal(result.spending[0].amountMinor, 2250)
  assert.equal(fxReads.filter(base => base === "PLN").length, 2)
  sqlite.exec(`UPDATE "transaction" SET date = date('now','start of month','-1 month')`)
  assert.equal((await overview(who, "household")).month.previousOutMinor, 2250)
})

test("overview converts upcoming bills independently of balances and converts historical balances", async (t) => {
  sqlite.exec("SAVEPOINT bills")
  t.after(() => sqlite.exec("ROLLBACK TO bills; RELEASE bills"))
  sqlite.exec(`
    DELETE FROM "transaction";
    INSERT INTO recurring (id, household_id, account_id, key, name, amount_minor, currency, cadence, last_date, next_date, occurrences)
      VALUES ('bill', 'hh', 'acc-1', 'out:bill', 'Bill', -5000, 'USD', 'monthly', date('now','-30 days'), date('now'), 4);
  `)
  assert.equal((await overview(who, "me")).upcoming[0].monthlyMinor, -2500)
  sqlite.exec(`
    DELETE FROM recurring;
    UPDATE financial_account SET currency = 'USD';
    DELETE FROM balance_snapshot;
    INSERT INTO balance_snapshot VALUES ('acc-1', date('now','-1 day'), 200000);
  `)
  const result = await overview(who, "me")
  assert.equal(result.netWorthMinor, 125000)
  assert.deepEqual(result.netWorthSeries.map(day => day.valueMinor), [100000, 125000])
})

test("setup counts reviews in one pass over visible accounts", async (t) => {
  sqlite.exec("SAVEPOINT inbox")
  t.after(() => sqlite.exec("ROLLBACK TO inbox; RELEASE inbox"))
  sqlite.exec(`
    INSERT INTO budget (id, household_id, owner_id, category_id, amount_minor, created_at) VALUES ('personal', 'hh', 'u1', 'cat-food', 5000, 0);
    INSERT INTO user (id, name, email, email_verified, created_at, updated_at) VALUES ('partner', 'Bea', 'bea@example.org', 1, 1, 1);
    INSERT INTO financial_account (id, household_id, owner_id, name, kind, currency, balance_minor, visibility, created_at)
      VALUES ('shared', 'hh', 'partner', 'Shared', 'checking', 'EUR', 0, 'household', 1),
             ('private', 'hh', 'partner', 'Private', 'checking', 'EUR', 0, 'private', 1);
    WITH items(id, account) AS (VALUES ('mine', 'acc-1'), ('excluded', 'acc-1'), ('done', 'acc-1'),
      ('open', 'shared'), ('theirs', 'shared'), ('hidden', 'shared'), ('secret', 'private'))
    INSERT INTO "transaction" (id, household_id, account_id, dedupe_key, date, amount_minor, currency, description, status, excluded, hidden, created_at)
      SELECT id, 'hh', account, id, '2026-01-01', 1, 'EUR', id, 'booked', id = 'excluded', id IN ('mine', 'hidden'), 1
      FROM items;
    INSERT INTO transaction_review (transaction_id, assigned_to, reviewed_at, revision)
      SELECT id, CASE WHEN id = 'theirs' THEN 'partner' ELSE 'u1' END, CASE WHEN id = 'done' THEN 1 END, 'r'
      FROM "transaction" WHERE id != 'tx-1';
  `)
  async function counts(scope) {
    reads.length = 0
    const { transactionCount, needsReview, assignedToMe } = await setupStatus(who, scope)
    const queries = reads.filter(query => query.includes('from "transaction"'))
    assert.equal(queries.length, 1)
    const plan = sqlite.prepare("EXPLAIN QUERY PLAN " + queries[0]).all()
    assert.ok(plan.some(row => /SEARCH transaction USING (?:COVERING )?INDEX .*\(account_id=\?\)/.test(row.detail)))
    return [transactionCount, needsReview, assignedToMe]
  }
  assert.deepEqual(await counts("me"), [4, 2, 1])
  assert.deepEqual(await counts("household"), [6, 4, 2])
  dropReviewRead = true
  await assert.rejects(setupStatus(who, "me"), error => error.cause?.message === "disconnected")
  assert.deepEqual(await counts("me"), [4, 2, 1])
})

test("recurring and forecast only need rates for visible conversions, including the EUR subscription threshold", async (t) => {
  sqlite.exec("SAVEPOINT fx")
  t.after(() => sqlite.exec("ROLLBACK TO fx; RELEASE fx"))
  sqlite.exec(`
    UPDATE household_settings SET currency = 'SEK';
    UPDATE financial_account SET currency = 'SEK';
    UPDATE "transaction" SET currency = 'USD', hidden = 1, date = date('now');
    UPDATE category SET name = 'Subscriptions';
    UPDATE budget_version SET effective_month = strftime('%Y-%m','now');
    INSERT INTO recurring (id, household_id, account_id, key, name, amount_minor, currency, cadence, last_date, next_date, occurrences)
      VALUES ('bill', 'hh', 'acc-1', 'out:bill', 'Bill', -5000, 'SEK', 'monthly', date('now','-30 days'), date('now','+1 day'), 4);
  `)
  const other = { ...who, userId: "u2" }
  assert.deepEqual((await recurringOverview(other, "me")).items, [])
  assert.equal((await recurringOverview(other, "household")).totals.monthlyOutMinor, 5000)
  const ahead = await forecast(other, "household", 2)
  assert.equal(ahead.planning.fxAt, null)
  assert.equal(ahead.planning.budgetMonthlyMinor, 30000)
  assert.ok(!fxReads.includes("SEK"))

  sqlite.exec("UPDATE recurring SET category_id = 'cat-food'")
  assert.deepEqual((await recurringOverview(other, "household")).insights, [])
  assert.ok(fxReads.includes("SEK"))
  sqlite.exec("UPDATE recurring SET amount_minor = -30000")
  assert.equal((await recurringOverview(other, "household")).insights[0].kind, "large_subscription")
})

test("foreign series on a domestic account convert in forecasts and recurring totals", async (t) => {
  sqlite.exec("SAVEPOINT series")
  t.after(() => sqlite.exec("ROLLBACK TO series; RELEASE series"))
  sqlite.exec(`
    UPDATE household_settings SET currency = 'DKK';
    UPDATE financial_account SET currency = 'DKK';
    UPDATE "transaction" SET currency = 'DKK';
    INSERT INTO recurring (id, household_id, account_id, key, name, amount_minor, currency, cadence, last_date, next_date, occurrences)
      VALUES ('bill', 'hh', 'acc-1', 'out:bill', 'Bill', -5000, 'USD', 'monthly', date('now','-30 days'), date('now','+1 day'), 4);
  `)
  const ahead = await forecast(who, "household", 2)
  assert.ok(ahead.planning.fxAt)
  assert.equal(ahead.series[0].amountMinor, -2500)
  assert.equal((await recurringOverview(who, "household")).totals.yearlyOutMinor, 30000)
})

test("startup reads recurring payments once and matches the full forecast and carried budget without FX", async (t) => {
  sqlite.exec("SAVEPOINT alerts")
  t.after(() => sqlite.exec("ROLLBACK TO alerts; RELEASE alerts"))
  sqlite.exec(`
    UPDATE household_settings SET currency = 'CHF';
    UPDATE financial_account SET currency = 'CHF', balance_minor = 100;
    UPDATE budget_version SET effective_month = strftime('%Y-%m','now','start of month','-1 month'), carry_enabled = 1;
    UPDATE "transaction" SET date = date('now'), currency = 'CHF', amount_minor = -58000;
    INSERT INTO recurring (id, household_id, account_id, key, name, amount_minor, previous_amount_minor, currency, cadence, last_date, next_date, occurrences)
      VALUES ('bill', 'hh', 'acc-1', 'out:bill', 'Bill', -5000, -4000, 'CHF', 'monthly', date('now','-30 days'), date('now','+1 day'), 4);
  `)
  reads.length = 0
  const result = await listAlerts(who)
  assert.equal(reads.filter(sql => sql.includes('from "recurring"')).length, 1)
  assert.ok(!reads.some(sql => /from "(balance_snapshot|goal)"/.test(sql)))
  assert.ok(!fxReads.includes("CHF"))
  assert.equal(result.open, 4)
  const alert = kind => result.alerts.find(row => row.kind === kind)
  assert.equal(alert("price_increase").percent, 25)
  assert.equal(alert("large_transaction").amountMinor, -58000)
  assert.equal(alert("budget").amountMinor, 60000)
  assert.equal(alert("budget").amountMinor, (await listBudgets(who, "household")).items[0].availableMinor)
  const ahead = await forecast(who, "household", 2)
  assert.equal(alert("low_balance").balanceMinor, ahead.days.find(day => day.date > ahead.today && day.balanceMinor < 0).balanceMinor)
})

test("payment dismissal lookups overlap other reads past the cutoff and keep budget dismissals", async (t) => {
  sqlite.exec("SAVEPOINT mixed")
  t.after(() => sqlite.exec("ROLLBACK TO mixed; RELEASE mixed"))
  sqlite.exec(`
    UPDATE "transaction" SET date = date('now'), amount_minor = -58000;
    UPDATE budget_version SET effective_month = strftime('%Y-%m','now');
    WITH RECURSIVE seq(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM seq WHERE i<1022)
    INSERT INTO alert_dismissal(user_id, key) SELECT 'u1', 'transaction:old-' || i FROM seq;
  `)
  const { alerts } = await listAlerts(who)
  assert.deepEqual(alerts.map(row => row.kind), ["budget", "large_transaction"])
  for (const alert of alerts) await dismissAlert(who, alert.key)
  concurrentDismissalReads = 0
  const expected = await listAlerts(who)
  assert.equal(expected.open, 0)
  assert.equal(concurrentDismissalReads, 0)
  await dismissAlert(who, "transaction:old-last")
  assert.deepEqual(await listAlerts(who), expected)
  assert.ok(concurrentDismissalReads > 0)

  sqlite.exec("UPDATE alert_dismissal SET key = 'budget:' || key WHERE key LIKE 'transaction:old-%'")
  await dismissAlert(who, "budget:old-last")
  assert.deepEqual(await listAlerts(who), expected)
})

test("long dismissal histories only load a bounded sample and current matches for this person", async (t) => {
  sqlite.exec("SAVEPOINT dismissals")
  t.after(() => sqlite.exec("ROLLBACK TO dismissals; RELEASE dismissals"))
  sqlite.exec(`
    UPDATE "transaction" SET date = date('now'), amount_minor = -58000;
    WITH RECURSIVE seq(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM seq WHERE i<12000)
    INSERT INTO alert_dismissal(user_id, key) SELECT 'u1', 'transaction:old-' || i FROM seq;
  `)
  const key = "transaction:tx-1"
  await dismissAlert(who, key)
  const { created_at } = sqlite.prepare("SELECT created_at FROM alert_dismissal WHERE key = ?").get(key)
  resetTracking()
  const result = await listAlerts(who)
  assert.ok(rowsRead < 1200)
  assert.equal(result.alerts.find(row => row.key === key).dismissedAt, new Date(created_at).toISOString())
  const partner = await listAlerts({ ...who, userId: "u2" })
  assert.equal(partner.alerts.find(row => row.key === key).dismissedAt, null)
  const settings = {
    budget: { enabled: false, percent: 90 },
    lowBalance: { enabled: false, thresholdMinor: 0 },
    largeTransaction: { enabled: false, thresholdMinor: 50000 },
    priceIncrease: { enabled: false },
  }
  await saveAlertSettings(who, settings)
  assert.deepEqual((await listAlerts(who)).alerts, [])
  settings.largeTransaction.enabled = true
  await saveAlertSettings(who, settings)
  assert.equal((await listAlerts(who)).open, 0)
  await restoreAlert(who, key)
  assert.equal((await listAlerts(who)).open, 1)
})

test("foreign payments hidden from a member do not trigger FX, and visible ones retry after an outage", async (t) => {
  sqlite.exec("SAVEPOINT payments")
  t.after(() => {
    offline = false
    sqlite.exec("ROLLBACK TO payments; RELEASE payments")
  })
  sqlite.exec(`
    UPDATE household_settings SET currency = 'AUD';
    UPDATE financial_account SET currency = 'AUD';
    UPDATE budget_version SET effective_month = strftime('%Y-%m','now');
    UPDATE "transaction" SET date = date('now'), currency = 'USD', amount_minor = -80000, hidden = 1;
  `)
  offline = true
  assert.equal((await listAlerts({ ...who, userId: "u2" })).open, 0)
  assert.ok(!fxReads.includes("AUD"))
  const failed = await listAlerts(who)
  assert.equal(failed.alerts.find(row => row.kind === "budget").spentMinor, 80000)
  assert.equal(fxReads.filter(base => base === "AUD").length, 1)
  offline = false
  const recovered = await listAlerts(who)
  assert.equal(recovered.alerts.find(row => row.kind === "budget").spentMinor, 40000)
  assert.ok(!recovered.alerts.some(row => row.kind === "large_transaction"))
  assert.deepEqual(await listAlerts(who), recovered)
  assert.equal(fxReads.filter(base => base === "AUD").length, 2)
})

test("only visible foreign balances need rates, and the same rates serve list, summary and detail", async (t) => {
  sqlite.exec("SAVEPOINT balances")
  t.after(() => sqlite.exec("ROLLBACK TO balances; RELEASE balances"))
  sqlite.exec("UPDATE household_settings SET currency = 'GBP'; UPDATE financial_account SET currency = 'GBP'")
  const other = { ...who, userId: "u2" }
  sqlite.exec("UPDATE financial_account SET visibility = 'private'")
  assert.deepEqual(await listAccounts(other), [])
  assert.equal(await accountSummary(other, "acc-1"), null)
  assert.equal(await accountDetail(other, "acc-1"), null)
  assert.equal((await accountSummary(who, "acc-1")).balanceBaseMinor, 250000)
  assert.equal((await accountDetail(who, "acc-1")).balanceBaseMinor, 250000)
  assert.equal((await listAccounts(who))[0].balanceBaseMinor, 250000)
  assert.ok(!fxReads.includes("GBP"))

  sqlite.prepare("INSERT INTO financial_account (id, household_id, owner_id, name, kind, currency, balance_minor, created_at) VALUES ('usd', 'hh', 'u1', 'Cash', 'checking', 'USD', 200, ?)").run(now)
  assert.equal((await listAccounts(who)).find(row => row.id === "usd").balanceBaseMinor, 100)
  assert.equal((await accountSummary(who, "usd")).balanceBaseMinor, 100)
  assert.equal((await accountDetail(who, "usd")).balanceBaseMinor, 100)
  assert.equal(fxReads.filter(base => base === "GBP").length, 1)
})

test("daily changes add up the latest 200 visible booked transactions of one account", async (t) => {
  sqlite.exec("SAVEPOINT changes")
  t.after(() => sqlite.exec("ROLLBACK TO changes; RELEASE changes"))
  sqlite.exec(`DELETE FROM "transaction"`)
  const day = (ago) => new Date(Date.now() - ago * 86_400_000).toISOString().slice(0, 10)
  const insert = sqlite.prepare(`INSERT INTO "transaction" (id, household_id, account_id, dedupe_key, date, amount_minor, currency, description, status, excluded, hidden, created_at) VALUES (?, 'hh', 'acc-1', ?, ?, ?, 'EUR', 'Shop', ?, ?, ?, ?)`)
  const add = (id, ago, amount, { status = "booked", excluded = 0, hidden = 0 } = {}) => insert.run(id, id, day(ago), amount, status, excluded, hidden, now)
  const partner = { ...who, userId: "u2" }
  add("a", 1, -100)
  assert.deepEqual(await dailyChanges(who, "acc-1"), [])
  add("b", 1, 30)
  add("c", 3, -7, { hidden: 1 })
  add("d", 2, 999, { status: "pending" })
  add("e", 2, 999, { excluded: 1 })
  add("f", 190, 999)
  assert.deepEqual(await dailyChanges(who, "acc-1"), [{ date: day(1), amountMinor: -70 }, { date: day(3), amountMinor: -7 }])
  assert.deepEqual(await dailyChanges(partner, "acc-1"), [{ date: day(1), amountMinor: -70 }])
  sqlite.exec("UPDATE financial_account SET visibility = 'private'")
  assert.deepEqual(await dailyChanges(partner, "acc-1"), [])
  for (let index = 0; index < 250; index++) add(`many-${index}`, 0, 1)
  assert.deepEqual(await dailyChanges(who, "acc-1"), [{ date: day(0), amountMinor: 200 }])
})

test("transfer pairing uses candidate currencies even when both accounts use another currency", async (t) => {
  sqlite.exec("SAVEPOINT transfers")
  t.after(() => sqlite.exec("ROLLBACK TO transfers; RELEASE transfers"))
  sqlite.exec(`DELETE FROM "transaction"; UPDATE household_settings SET currency = 'CAD'`)
  sqlite.prepare("INSERT INTO financial_account (id, household_id, owner_id, name, kind, currency, balance_minor, created_at) VALUES ('other', 'hh', 'u1', 'Cash', 'checking', 'EUR', 100, ?)").run(now)
  const add = sqlite.prepare(`INSERT INTO "transaction" (id, household_id, account_id, dedupe_key, date, amount_minor, currency, description, status, created_at) VALUES (?, 'hh', ?, ?, date('now'), ?, ?, 'Transfer to my savings', 'booked', ?)`)
  add.run("out", "acc-1", "out", -200, "USD", now)
  add.run("in", "other", "in", 200, "USD", now)
  add.run("zero", "other", "zero", 0, "EUR", now)
  assert.deepEqual(await detectTransfers("hh"), { paired: 1, marked: 0 })
  assert.ok(!fxReads.includes("CAD"))

  add.run("usd", "acc-1", "usd", -200, "USD", now)
  add.run("cad", "other", "cad", 100, "CAD", now)
  assert.deepEqual(await detectTransfers("hh"), { paired: 1, marked: 0 })
  assert.equal(fxReads.filter(base => base === "CAD").length, 1)
})

test("MCP spending only looks up rates for visible outflows in another currency", async (t) => {
  sqlite.exec("SAVEPOINT spending")
  t.after(() => {
    offline = false
    sqlite.exec("ROLLBACK TO spending; RELEASE spending")
  })
  sqlite.exec(`
    UPDATE household_settings SET currency = 'NOK';
    UPDATE "transaction" SET currency = 'NOK';
    INSERT INTO budget (id, household_id, owner_id, category_id, amount_minor, created_at) VALUES ('personal', 'hh', 'u1', 'cat-food', 5000, 0);
    INSERT INTO user (id, name, email, email_verified, created_at, updated_at) VALUES ('partner', 'Bea', 'bea@example.org', 1, 1, 1);
    INSERT INTO financial_account (id, household_id, owner_id, name, kind, currency, balance_minor, visibility, created_at)
      VALUES ('shared', 'hh', 'partner', 'Shared', 'checking', 'NOK', 0, 'household', 1),
             ('private', 'hh', 'partner', 'Private', 'checking', 'USD', 0, 'private', 1);
    WITH items(id, account) AS (VALUES ('hidden', 'shared'), ('secret', 'private'), ('excluded', 'acc-1'))
    INSERT INTO "transaction" (id, household_id, account_id, dedupe_key, date, amount_minor, currency, description, status, excluded, hidden, created_at)
      SELECT id, 'hh', account, id, '2026-02-01', -600, 'USD', id, 'booked', id = 'excluded', id = 'hidden', 1 FROM items;
  `)
  const agent = { ...who, via: "agent" }
  const spending = async (scope, month = "2026-02") => (await spendingView(agent, scope, month)).structuredContent
  assert.equal((await spending("household", "2026-03")).totalMinor, 0)
  reads.length = 0
  assert.equal((await spending("household")).totalMinor, 4500)
  const queries = reads.filter(query => query.includes('from "transaction"'))
  assert.equal(queries.length, 1)
  assert.doesNotMatch(queries[0], /group by .*substr/i)
  sqlite.exec(`UPDATE "transaction" SET hidden = 0 WHERE id = 'hidden'`)
  assert.equal((await spending("me")).totalMinor, 4500)
  assert.ok(!fxReads.includes("NOK"))
  offline = true
  assert.equal((await spending("household")).totalMinor, 5100)
  offline = false
  const result = await spending("household")
  assert.equal(result.totalMinor, 4800)
  assert.deepEqual(result.categories, [
    { categoryId: "cat-food", name: "Food", icon: "i-lucide-utensils", color: "primary", amountMinor: 4500 },
    { categoryId: null, name: "Uncategorized", icon: "i-lucide-circle-help", color: "neutral", amountMinor: 300 },
  ])
  assert.equal(fxReads.filter(base => base === "NOK").length, 2)
})

test("bankLogos fetches distinct country caches concurrently", async () => {
  resetTracking()
  const lookup = await bankLogos([
    { institution: "ING", country: "ES" },
    { institution: "N26", country: "DE" },
    { institution: "BNP", country: "FR" },
  ])
  assert.equal(maxParallel, 3)
  assert.equal(lookup({ institution: "ING", country: "ES" }), "https://cdn.example/ing.png")
  assert.equal(lookup({ institution: "N26", country: "DE" }), "https://cdn.example/n26.png")
  assert.equal(lookup({ institution: "BNP", country: "FR" }), "https://cdn.example/bnp.png")
})

test("balanceHistory runs window and baseline queries concurrently and carries prior balance forward", async () => {
  resetTracking()
  const series = await balanceHistory(["acc-1"], "2026-02-01", "2026-02-06")
  assert.equal(maxParallel, 2)
  const days = series.get("acc-1")
  assert.equal(days?.[0]?.value, 200000)
  assert.equal(days?.[4]?.value, 225000)
  assert.equal(days?.[5]?.value, 225000)
})

test("only active, reviewed goals with visible foreign funding need rates", async (t) => {
  sqlite.exec("SAVEPOINT goals")
  t.after(() => {
    offline = false
    sqlite.exec("ROLLBACK TO goals; RELEASE goals")
  })
  sqlite.exec(`
    UPDATE household_settings SET currency = 'NZD';
    UPDATE financial_account SET currency = 'NZD';
    INSERT INTO financial_account (id, household_id, owner_id, name, currency, balance_minor)
      VALUES ('unused', 'hh', 'u1', 'Cash', 'USD', 200);
  `)
  const second = await createGoal(who, { name: "Trip", targetMinor: 100000, accountId: "acc-1", savedMinor: 40000 })
  assert.equal((await updateGoal(who, second.id, { savedMinor: 50000 })).progressMinor, 50000)
  sqlite.exec("UPDATE financial_account SET currency = 'USD', visibility = 'private', balance_minor = 100002")
  const hidden = await listGoals({ ...who, userId: "u2" })
  assert.equal(hidden.length, 2)
  assert.ok(hidden.every(g => g.fundingUnavailable && !g.accountId && !g.savedMinor && !g.progressMinor && !g.allocationNeedsReview))
  assert.ok((await listGoals(who)).every(g => g.allocationNeedsReview && !g.progressMinor))
  sqlite.exec("UPDATE financial_account SET visibility = 'household'; UPDATE goal SET allocation_reviewed = 0 WHERE id = 'g-1'")
  await updateGoal(who, second.id, { completed: true })
  assert.ok(!fxReads.includes("NZD"))

  sqlite.exec("UPDATE goal SET allocation_reviewed = 1, completed_at = NULL")
  offline = true
  assert.deepEqual((await listGoals(who)).map(g => g.progressMinor), [50000, 50000])
  offline = false
  const goals = await listGoals(who)
  assert.deepEqual(goals.map(g => g.progressMinor), [25001, 25000])
  assert.deepEqual(goals.map(g => g.shortfallMinor), [24999, 25000])
  await assert.rejects(updateGoal(who, second.id, { savedMinor: 2 }), { status: 409 })
  assert.equal((await updateGoal(who, second.id, { savedMinor: 1 })).progressMinor, 1)
  assert.equal(fxReads.filter(base => base === "NZD").length, 2)
})

test("monthly totals need rates only for visible foreign spending, transfers or budget history", async (t) => {
  sqlite.exec("SAVEPOINT monthly")
  t.after(() => {
    offline = false
    sqlite.exec("ROLLBACK TO monthly; RELEASE monthly")
  })
  sqlite.exec(`
    UPDATE household_settings SET currency = 'MXN';
    UPDATE financial_account SET currency = 'MXN';
    UPDATE "transaction" SET currency = 'MXN';
    INSERT INTO category (id, household_id, name, kind, icon, color) VALUES ('move', 'hh', 'Move', 'transfer', 'home', 'primary');
    INSERT INTO "transaction" (id, household_id, account_id, dedupe_key, date, amount_minor, currency, description, category_id, status, excluded, hidden, created_at)
      VALUES ('transfer', 'hh', 'acc-1', 'transfer', '2026-02-01', -1002, 'USD', 'Move', 'move', 'booked', 0, 1, 0);
  `)
  const partner = { ...who, userId: "u2" }
  for (const read of [moneyFlow, listBudgets]) {
    assert.equal((await read(partner, "household", "2026-02")).movedMinor, 0)
    assert.equal((await read(partner, "me", "2026-02")).movedMinor, 0)
  }
  assert.ok(!fxReads.includes("MXN"))
  offline = true
  assert.equal((await listBudgets(who, "me", "2026-02")).movedMinor, 1002)
  assert.ok(concurrentRateReads > 0, "a visible foreign transfer starts rates before the remaining budget reads finish")
  offline = false
  const flow = await moneyFlow(who, "me", "2026-02")
  assert.equal(flow.movedMinor, 501)
  assert.equal(flow.outMinor, 4500)
  assert.equal((await listBudgets(who, "me", "2026-02")).movedMinor, 501)
  assert.equal(fxReads.filter(base => base === "MXN").length, 2)

  sqlite.exec(`
    UPDATE household_settings SET currency = 'JPY';
    UPDATE financial_account SET currency = 'JPY';
    UPDATE "transaction" SET currency = 'JPY' WHERE id = 'tx-1';
    UPDATE "transaction" SET category_id = 'cat-food', date = '2026-01-01' WHERE id = 'transfer';
    UPDATE budget_version SET effective_month = '2026-01', carry_enabled = 1;
  `)
  assert.equal((await moneyFlow(who, "household", "2026-02")).outMinor, 4500)
  assert.ok(!fxReads.includes("JPY"))
  const budgets = await listBudgets(who, "household", "2026-02")
  assert.equal(budgets.items[0].carriedMinor, 29995)
  assert.equal(budgets.suggestions.personal[0].amountMinor, 5)
  assert.equal((await moneyFlow(who, "household", "2026-01")).outMinor, 5)
})

test("listGoals, moneyFlow, and listBudgets fan out independent database reads in parallel", async () => {
  resetTracking()
  const goals = await listGoals(who)
  assert.equal(maxParallel, 2)
  assert.equal(rowsRead, 2)
  assert.equal(goals.length, 1)
  assert.equal(goals[0]?.progressMinor, 50000)

  resetTracking()
  const flow = await moneyFlow(who, "household", "2026-02")
  assert.equal(maxParallel, 4)
  assert.equal(flow.currency, "EUR")
  assert.equal(flow.outMinor, 4500)

  resetTracking()
  const budgets = await listBudgets(who, "household", "2026-02")
  assert.ok(maxParallel >= 4)
  assert.equal(budgets.items.length, 1)
  assert.equal(budgets.items[0]?.spentMinor, 4500)
})

test("rule counts skip history without rules and match only visible word starts", async (t) => {
  sqlite.exec("SAVEPOINT rules")
  t.after(() => sqlite.exec("ROLLBACK TO rules; RELEASE rules"))
  sqlite.exec(`UPDATE "transaction" SET description = 'Pago CAFÉ', counterparty = 'Café Madrid'`)
  sqlite.exec("INSERT INTO organization (id, name, slug, created_at) VALUES ('other', 'Other', 'other', 0)")
  sqlite.exec("INSERT INTO rule (id, household_id, match, exclude, created_at) VALUES ('other', 'other', 'Café', 1, 0)")
  resetTracking()
  assert.deepEqual(await listRules(who), [])
  assert.equal(rowsRead, 0)

  sqlite.prepare("INSERT INTO rule (id, household_id, match, category_id, created_at) VALUES ('coffee', 'hh', 'Café', 'cat-food', ?)").run(now)
  const add = sqlite.prepare(`INSERT INTO "transaction" (id, household_id, account_id, dedupe_key, date, amount_minor, currency, description, counterparty, hidden, status, created_at) VALUES (?, 'hh', 'acc-1', ?, '2026-02-05', -100, 'EUR', ?, ?, ?, 'booked', ?)`)
  add.run("inside", "inside", "Écafé", null, 0, now)
  add.run("payee", "payee", "Payment", "A-Café", 0, now)
  add.run("hidden", "hidden", "Café", null, 1, now)
  const other = { ...who, userId: "u2" }
  resetTracking()
  assert.equal((await listRules(other))[0].matches, 2)
  assert.equal(maxParallel, 2)
  assert.equal((await listRules(who))[0].matches, 3)
  sqlite.exec("UPDATE financial_account SET visibility = 'private'")
  assert.equal((await listRules(other))[0].matches, 0)
})

test("rule suggestions read only non-hidden shared history the caller can edit", async (t) => {
  sqlite.exec("SAVEPOINT suggestions")
  t.after(() => sqlite.exec("ROLLBACK TO suggestions; RELEASE suggestions"))
  sqlite.exec(`DELETE FROM "transaction"`)
  const add = sqlite.prepare(`INSERT INTO "transaction" (id, household_id, account_id, dedupe_key, date, amount_minor, currency, description, counterparty, hidden, transfer_id, status, created_at)
    VALUES (?, 'hh', 'acc-1', ?, '2026-02-05', -100, 'EUR', 'Payment', 'Market', ?, ?, 'booked', 0)`)
  for (let i = 0; i < 5; i++) add.run(String(i), String(i), Number(i === 3), i === 4 ? "move" : null)

  const partner = { ...who, userId: "u2" }
  const check = async (caller, eligible) => {
    resetTracking()
    const suggestions = await listRuleSuggestions(caller)
    assert.deepEqual(suggestions.map(({ match, count }) => [match, count]), eligible ? [["market", 3]] : [])
    assert.equal(rowsRead, eligible ? 4 : 0)
    assert.equal(maxParallel, 4)
  }
  await check(who, true)
  await check(partner, true)
  sqlite.exec("UPDATE financial_account SET household_permission = 'view'")
  await check(who, true)
  await check(partner, false)
  sqlite.exec("UPDATE financial_account SET visibility = 'private', household_permission = 'edit'")
  await check(who, false)
  await check(partner, false)

  sqlite.exec(`
    UPDATE financial_account SET visibility = 'household';
    INSERT INTO financial_account (id, household_id, owner_id, name, kind, currency, balance_minor, visibility, household_permission, created_at)
      VALUES ('second', 'hh', 'u1', 'Savings', 'checking', 'EUR', 0, 'household', 'edit', 0);
    UPDATE "transaction" SET account_id = 'second', description = 'First payment', date = '2026-02-01' WHERE id = '1';
  `)
  assert.equal((await listRuleSuggestions(partner))[0].example, "First payment")
})

test("budget histories keep personal carry, scheduled changes and unversioned limits separate", async (t) => {
  sqlite.exec("SAVEPOINT plans")
  t.after(() => sqlite.exec("ROLLBACK TO plans; RELEASE plans"))
  sqlite.exec(`
    INSERT INTO category (id, household_id, name, kind, icon, color) VALUES ('rent', 'hh', 'Rent', 'expense', 'home', 'primary');
    INSERT INTO budget (id, household_id, owner_id, category_id, amount_minor, created_at) VALUES
      ('mine', 'hh', 'u1', 'cat-food', 9000, 0),
      ('legacy', 'hh', NULL, 'rent', 60000, 0);
    INSERT INTO budget_version (budget_id, effective_month, amount_minor, carry_enabled) VALUES
      ('mine', '2026-03', 9000, 1),
      ('b-1', '2026-04', 35000, 0),
      ('mine', '2026-01', 8000, 1);
  `)
  const january = await listBudgets(who, "household", "2026-01")
  assert.deepEqual(january.scheduled.map(b => [b.id, b.effectiveMonth, b.nextChangeMonth]), [["b-1", "2026-02", "2026-04"]])
  const legacy = january.items.find(b => b.id === "legacy")
  assert.equal(legacy.effectiveMonth, "1970-01")
  assert.equal(legacy.availableMinor, 60000)
  const february = await listBudgets(who, "me", "2026-02")
  const personal = february.items.find(b => b.id === "mine")
  assert.equal(personal.carriedMinor, 8000)
  assert.equal(personal.spentMinor, 4500)
  assert.equal(personal.nextChangeMonth, "2026-03")
  assert.equal(february.items.find(b => b.id === "b-1").availableMinor, 30000)
  assert.deepEqual(february.scheduled, [])
})

test("one spending scan keeps partner refunds and activity out of personal budgets", async (t) => {
  sqlite.exec("SAVEPOINT joint")
  t.after(() => sqlite.exec("ROLLBACK TO joint; RELEASE joint"))
  sqlite.exec(`
    INSERT INTO budget (id, household_id, owner_id, category_id, amount_minor, created_at) VALUES ('personal', 'hh', 'u1', 'cat-food', 5000, 0);
    INSERT INTO user (id, name, email, email_verified, created_at, updated_at) VALUES ('partner', 'Partner', 'partner@example.com', 1, 0, 0);
    INSERT INTO financial_account (id, household_id, owner_id, name, kind, currency, balance_minor, visibility, created_at)
      VALUES ('joint', 'hh', 'partner', 'Shared', 'checking', 'EUR', 100, 'household', 0);
    INSERT INTO "transaction" (id, household_id, account_id, dedupe_key, date, amount_minor, currency, description, category_id, status, excluded, hidden, created_at) VALUES
      ('prior', 'hh', 'joint', 'prior', '2025-12-10', -100, 'EUR', 'Prior', 'cat-food', 'booked', 0, 0, 0),
      ('refund', 'hh', 'joint', 'refund', '2026-02-05', 5000, 'EUR', 'Refund', 'cat-food', 'booked', 0, 0, 0),
      ('march', 'hh', 'joint', 'march', '2026-03-05', -1200, 'EUR', 'March', 'cat-food', 'booked', 0, 0, 0),
      ('hidden', 'hh', 'joint', 'hidden', '2026-03-05', -1000, 'EUR', 'Hidden', 'cat-food', 'booked', 0, 1, 0),
      ('april', 'hh', 'acc-1', 'april', '2026-04-05', -900, 'EUR', 'April', 'cat-food', 'booked', 0, 0, 0);
  `)
  reads.length = 0
  const joint = await listBudgets(who, "household", "2026-05")
  assert.equal(reads.filter(query => query.includes("transaction_split") && query.includes("substr")).length, 1)
  assert.deepEqual(joint.suggestions.household, [{ categoryId: "cat-food", amountMinor: 700, sampleMonths: ["2026-02", "2026-03", "2026-04"] }])
  assert.deepEqual(joint.suggestions.personal, [{ categoryId: "cat-food", amountMinor: 900, sampleMonths: ["2026-04"] }])
  assert.deepEqual((await listBudgets(who, "me", "2026-05")).suggestions.household, joint.suggestions.personal)
  const february = await listBudgets(who, "household", "2026-02")
  assert.equal(february.items.find(item => !item.ownerId).spentMinor, 0)
  assert.equal(february.items.find(item => item.ownerId).spentMinor, 4500)
  assert.equal((await listBudgets(who, "me", "2026-02")).items[0].spentMinor, 4500)
})

test("budget suggestions use recent full months with activity, and any older transaction completes the first one", async () => {
  sqlite.exec(`DELETE FROM "transaction"`)
  const add = (id, date, options = {}) => sqlite.prepare(`INSERT INTO "transaction" (id, household_id, account_id, dedupe_key, date, amount_minor, currency, description, category_id, status, excluded, hidden, created_at) VALUES (?, 'hh', 'acc-1', ?, ?, -900, 'EUR', 'Groceries', 'cat-food', 'booked', ?, 0, ?)`).run(id, id, date, options.excluded ? 1 : 0, now)
  const months = async () => (await listBudgets(who, "household", "2026-05")).suggestions.household[0]?.sampleMonths ?? []

  assert.deepEqual(await months(), [])
  add("may", "2026-05-03")
  assert.deepEqual(await months(), [])
  add("feb", "2026-02-10")
  add("apr", "2026-04-10")
  assert.deepEqual(await months(), ["2026-04"], "February started halfway and March has no activity")
  add("excluded", "2025-01-10", { excluded: true })
  assert.deepEqual(await months(), ["2026-04"])
  add("first", "2026-02-01")
  assert.deepEqual(await months(), ["2026-02", "2026-04"], "the first day makes February a full month")
  sqlite.exec(`DELETE FROM "transaction" WHERE id = 'first'`)
  add("older", "2024-07-10")
  assert.deepEqual(await months(), ["2026-02", "2026-04"])
})

test("balanceHistory keeps opening balances separate across batches of visible accounts", async () => {
  const ids = Array.from({ length: 101 }, (_, i) => `history-${i}`)
  const account = sqlite.prepare("INSERT INTO financial_account (id, household_id, owner_id, name, kind, currency, balance_minor, created_at) VALUES (?, 'hh', 'u1', 'Cash', 'checking', 'EUR', 100, ?)")
  const snapshot = sqlite.prepare("INSERT INTO balance_snapshot (account_id, date, balance_minor) VALUES (?, ?, ?)")
  for (const id of ids) account.run(id, now)
  snapshot.run(ids[0], "2025-01-01", 100)
  snapshot.run(ids[0], "2026-01-31", 0)
  snapshot.run(ids[0], "2026-02-03", 15)
  snapshot.run(ids[0], "2026-02-04", 20)
  snapshot.run(ids[49], "2026-02-01", -1)
  snapshot.run(ids[50], "2026-02-02", 5)
  snapshot.run(ids[100], "2024-01-01", -200)

  resetTracking()
  const series = await balanceHistory(ids, "2026-02-01", "2026-02-03")
  assert.equal(maxParallel, 6)
  assert.deepEqual([...series.keys()], ids)
  const values = (index) => series.get(ids[index]).map((day) => day.value)
  assert.deepEqual(values(0), [0, 0, 15])
  assert.deepEqual(values(1), [null, null, null])
  assert.deepEqual(values(49), [-1, -1, -1])
  assert.deepEqual(values(50), [null, 5, 5])
  assert.deepEqual(values(100), [-200, -200, -200])
})

test("net worth history handles sparse, dense and new accounts, and builds its calendar once for all of them", async (t) => {
  sqlite.exec("SAVEPOINT history")
  t.after(() => sqlite.exec("ROLLBACK TO history; RELEASE history"))
  sqlite.exec(`
    DELETE FROM balance_snapshot;
    UPDATE household_settings SET currency = 'EUR';
    UPDATE financial_account SET include_in_net_worth = 0;
  `)
  const day = (ago) => new Date(Date.now() - ago * 86_400_000).toISOString().slice(0, 10)
  const snapshot = sqlite.prepare("INSERT INTO balance_snapshot (account_id, date, balance_minor) VALUES (?, ?, ?)")
  const add = (id, currency = "EUR", visibility = "household", owner = "u1") =>
    sqlite.prepare("INSERT INTO financial_account (id, household_id, owner_id, name, kind, currency, balance_minor, visibility, created_at) VALUES (?, 'hh', ?, 'Cash', 'checking', ?, 1000, ?, ?)").run(id, owner, currency, visibility, now)
  add("sparse")
  snapshot.run("sparse", day(200), 100)
  snapshot.run("sparse", day(10), 300)
  add("dense", "USD")
  for (let ago = 95; ago >= 0; ago--) snapshot.run("dense", day(ago), ago * 2)
  add("new")
  snapshot.run("new", day(5), 7)

  const original = Date.prototype.toISOString
  let formatted = 0
  t.mock.method(Date.prototype, "toISOString", function () { formatted++; return original.call(this) })
  const { netWorthSeries } = await overview(who, "household")
  const calls = formatted
  assert.equal(netWorthSeries.length, 90)
  assert.deepEqual(netWorthSeries, Array.from({ length: 90 }, (_, index) => {
    const ago = 89 - index
    return { date: day(ago), valueMinor: ago === 0 ? 2500 : (ago > 10 ? 100 : 300) + ago + 7 }
  }))

  for (let index = 0; index < 60; index++) add(`empty-${index}`)
  formatted = 0
  const larger = await overview(who, "household")
  assert.equal(formatted, calls, "more accounts don't format more dates")
  assert.deepEqual(larger.netWorthSeries.slice(0, -1).map((point) => point.valueMinor),
    netWorthSeries.slice(0, -1).map((point) => point.valueMinor + 60_000))
})
