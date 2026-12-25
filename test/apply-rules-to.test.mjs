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
  for (const stmt of readFileSync(sqlPath, "utf8").split("--> statement-breakpoint")) if (stmt.trim()) sqlite.exec(stmt.trim())
}

const sent = []
let beforeWrite = null
function statement(sqlStr, bound = []) {
  const run = (how) => { sent.push({ sql: sqlStr, params: bound.length }); return sqlite.prepare(sqlStr)[how](...bound) }
  return {
    _sql: sqlStr,
    _bound: bound,
    bind: (...params) => statement(sqlStr, params),
    raw: async () => { const s = sqlite.prepare(sqlStr); s.setReturnArrays(true); sent.push({ sql: sqlStr, params: bound.length }); return s.all(...bound) },
    all: async () => ({ results: run("all"), success: true, meta: {} }),
    first: async () => run("get") ?? null,
    run: async () => { run("run"); return { results: [], success: true, meta: {} } },
  }
}
globalThis.__APPLY_RULES_MOCK__ = {
  db: drizzle({
    prepare: (sqlStr) => statement(sqlStr),
    batch: async (stmts) => {
      beforeWrite?.()
      return stmts.map((st) => {
        sent.push({ sql: st._sql, params: st._bound.length })
        const s = sqlite.prepare(st._sql)
        return s.columns().length > 0 ? { results: s.all(...st._bound), success: true, meta: {} } : (s.run(...st._bound), { results: [], success: true, meta: {} })
      })
    },
  }),
}

const mocks = { "vite-hub/database": "export const db = globalThis.__APPLY_RULES_MOCK__.db; export const defineDatabase = (x) => x;" }
const aliases = registerHooks({
  resolve(specifier, context, next) {
    if (specifier in mocks) return { url: `data:text/javascript;base64,${Buffer.from(mocks[specifier]).toString("base64")}`, shortCircuit: true }
    if (specifier.startsWith("#shared/")) return next(new URL(`../shared/${specifier.slice(8)}.ts`, import.meta.url).href, context)
    if ((specifier.startsWith("./") || specifier.startsWith("../")) && !/\.\w+$/.test(specifier) && context.parentURL) {
      const candidate = new URL(`${specifier}.ts`, context.parentURL)
      if (existsSync(fileURLToPath(candidate))) return next(candidate.href, context)
      const index = new URL(`${specifier}/index.ts`, context.parentURL)
      if (existsSync(fileURLToPath(index))) return next(index.href, context)
    }
    return next(specifier, context)
  },
})
const { applyRulesTo } = await import("../server/utils/categorize.ts")
aliases.deregister()

const now = Date.now()
sqlite.prepare("INSERT INTO organization (id, name, slug, created_at) VALUES ('hh', 'Home', 'home', ?)").run(now)
for (const id of ["u1", "u2"]) sqlite.prepare("INSERT INTO user (id, name, email, email_verified, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)").run(id, id, `${id}@example.com`, now, now)
for (const id of ["food", "bank", "other", "media", "work"]) sqlite.prepare("INSERT INTO category (id, household_id, name, kind, icon, color) VALUES (?, 'hh', ?, 'expense', 'i', 'p')").run(id, id)
const account = sqlite.prepare("INSERT INTO financial_account (id, household_id, owner_id, name, institution, kind, currency, balance_minor, visibility, household_permission, include_in_net_worth, archived, created_at) VALUES (?, 'hh', ?, ?, 'ING', 'checking', 'EUR', 0, ?, ?, 1, 0, ?)")
account.run("mine", "u1", "Mine", "household", "edit", now)
account.run("theirs", "u2", "Theirs", "household", "edit", now)
account.run("viewonly", "u2", "View only", "household", "view", now)
account.run("secret", "u2", "Secret", "private", "edit", now)

const insert = sqlite.prepare(
  `INSERT INTO "transaction" (id, household_id, account_id, dedupe_key, date, amount_minor, currency, description, counterparty, category_id, category_source, category_locked, status, excluded, exclude_source, hidden, created_at)
   VALUES (?, 'hh', ?, ?, '2026-02-05', -100, 'EUR', ?, ?, ?, ?, ?, 'booked', ?, ?, ?, ?)`,
)
const row = (id, description, extra = {}) => {
  const { accountId = "mine", counterparty = null, categoryId = null, source = null, locked = 0, excludeSource = null, hidden = 0 } = extra
  insert.run(id, accountId, `dk-${id}`, description, counterparty, categoryId, source, locked, excludeSource ? 1 : 0, excludeSource, hidden, now)
}
const addRule = sqlite.prepare("INSERT INTO rule (id, household_id, match, category_id, exclude) VALUES (?, 'hh', ?, ?, ?)")
const rules = [
  ["fee", "bank", 0],
  ["bank", "other", 0],
  ["netflix", null, 1],
  ["spotify", "media", 1],
  ["straße", "food", 0],
  ["lønoverførsel", "work", 0],
  ["late", null, 1],
  ["late", "other", 0],
  ["payment", null, 1],
]
rules.forEach(([match, categoryId, exclude], index) => addRule.run(`r${index}`, match, categoryId, exclude))

row("fee", "Bank fee")
row("second-rule-skipped", "Bank fee", { categoryId: "food", source: "ai" })
row("locked", "Bank fee", { locked: 1 })
row("underscore", "xx_fee")
row("coffee", "Coffee")
row("counterparty", "Card 1", { counterparty: "Bank Foo" })
row("netflix", "NETFLIX.COM")
row("netflix-by-hand", "Netflix", { excludeSource: "manual" })
row("netflix-picked", "Netflix", { categoryId: "food", source: "manual" })
row("spotify", "Spotify AB")
row("straße", "STRASSE market")
row("lønoverførsel", "LØNOVERFØRSEL jan")
row("moved-custom", "Late payment", { source: "manual" })
row("theirs", "Bank fee", { accountId: "theirs" })
row("theirs-hidden", "Bank fee", { accountId: "theirs", hidden: 1 })
row("viewonly", "Bank fee", { accountId: "viewonly" })
row("secret", "Bank fee", { accountId: "secret" })

const state = () => Object.fromEntries(sqlite.prepare(`SELECT id, category_id, category_source, excluded, exclude_source FROM "transaction"`).all().map((r) => [r.id, [r.category_id, r.category_source, r.excluded, r.exclude_source]]))
const before = state()
const who = { userId: "u1", householdId: "hh" }
const everyAccount = ["mine", "theirs", "viewonly", "secret"]

test("applyRulesTo files and excludes in the first rule's order, and only what the person may change", async () => {
  sent.length = 0
  await applyRulesTo(who, everyAccount)
  const after = state()
  const changed = (id) => JSON.stringify(after[id]) !== JSON.stringify(before[id])
  assert.deepEqual(after.fee, ["bank", "rule", 0, null])
  assert.deepEqual(after.counterparty, ["other", "rule", 0, null])
  assert.deepEqual(after.underscore, [null, null, 0, null], "an underscore does not start a word")
  assert.deepEqual(after.coffee, [null, null, 0, null])
  assert.deepEqual(after.netflix, [null, null, 1, "rule"])
  assert.deepEqual(after.spotify, ["media", "rule", 1, "rule"])
  assert.deepEqual(after["straße"], ["food", "rule", 0, null], "capitals of SQLite's lower() still match")
  assert.deepEqual(after["lønoverførsel"], ["work", "rule", 0, null])
  assert.deepEqual(after["moved-custom"], ["other", "rule", 1, "rule"], "filing a row someone had cleared lets a later rule exclude it")
  assert.deepEqual(after.theirs, ["bank", "rule", 0, null])
  for (const id of ["second-rule-skipped", "locked", "netflix-by-hand", "netflix-picked", "theirs-hidden", "viewonly", "secret"]) assert.equal(changed(id), false, id)
  // Statements do not grow with the rules: one read of the rows, one batch of writes.
  const touched = sent.filter((entry) => /"transaction"/.test(entry.sql))
  assert.ok(touched.length <= 8, `expected a handful of transaction statements, got ${touched.length}`)
  assert.ok(sent.every((entry) => entry.params <= 100), "D1 binds at most 100 parameters")
  sqlite.exec(`UPDATE "transaction" SET category_id = NULL, category_source = NULL, excluded = 0, exclude_source = NULL WHERE id IN ('fee', 'counterparty', 'netflix', 'spotify', 'straße', 'lønoverførsel', 'moved-custom', 'theirs')`)
  sqlite.prepare(`UPDATE "transaction" SET category_source = 'manual' WHERE id = 'moved-custom'`).run()
})

test("applyRulesTo writes only rows that are still undecided when it writes", async () => {
  beforeWrite = () => {
    sqlite.exec(`UPDATE "transaction" SET category_id = 'food', category_locked = 1, category_source = 'manual' WHERE id = 'fee'`)
    sqlite.exec(`UPDATE "transaction" SET exclude_source = 'manual', excluded = 0 WHERE id = 'netflix'`)
  }
  try {
    await applyRulesTo(who, everyAccount)
  } finally {
    beforeWrite = null
  }
  const after = state()
  assert.deepEqual(after.fee, ["food", "manual", 0, null])
  assert.deepEqual(after.netflix, [null, null, 0, "manual"])
  assert.deepEqual(after.spotify, ["media", "rule", 1, "rule"])
})

test("applyRulesTo writes many rows in chunks", async () => {
  sqlite.exec(`DELETE FROM "transaction"; DELETE FROM rule`)
  addRule.run("many", "merchant", "food", 0)
  for (let index = 0; index < 2100; index++) row(`m${index}`, `Merchant ${index}`)
  sent.length = 0
  await applyRulesTo(who, ["mine"])
  assert.equal(sqlite.prepare(`SELECT count(*) AS n FROM "transaction" WHERE category_id = 'food' AND category_source = 'rule'`).get().n, 2100)
  assert.ok(sent.every((entry) => entry.params <= 100), "D1 binds at most 100 parameters")
})
