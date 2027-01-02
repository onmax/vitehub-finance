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

const queries = []

function statement(sqlStr, bound = []) {
  return {
    _sql: sqlStr,
    _bound: bound,
    bind: (...params) => statement(sqlStr, params),
    raw: async () => { queries.push({ sql: sqlStr, bound }); const s = sqlite.prepare(sqlStr); s.setReturnArrays(true); return s.all(...bound) },
    all: async () => { queries.push({ sql: sqlStr, bound }); return { results: sqlite.prepare(sqlStr).all(...bound), success: true, meta: {} } },
    first: async () => { queries.push({ sql: sqlStr, bound }); return sqlite.prepare(sqlStr).get(...bound) ?? null },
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
const rateReads = []
globalThis.__TX_PAGES_MOCK__ = {
  rateReads,
  db: drizzle(d1Client),
  kv: {
    get: async (key) => [null, kvStore.get(key) ?? null],
    set: async (key, value) => { kvStore.set(key, value); return [null] },
    delete: async (key) => { kvStore.delete(key); return [null] },
  },
}

const mocks = {
  "vite-hub/database": "export const db = globalThis.__TX_PAGES_MOCK__.db; export const defineDatabase = (x) => x; export const useLeases = () => ({ acquire: async () => ({ release: async () => {} }) });",
  "vite-hub/kv": "export const kv = globalThis.__TX_PAGES_MOCK__.kv;",
  "vite-hub/cache": "export const defineCachedFunction = () => async (base) => { globalThis.__TX_PAGES_MOCK__.rateReads.push(base); return { at: Date.now(), rates: { EUR: 2, CAD: 2, [base]: 1 } } };",
  "vite-hub/env": "export const useServerEnv = () => ({ enableBanking: {}, finance: {}, coingecko: {} });",
  "vite-hub/mcp": "export const defineMcpTool = (tool) => tool;",
  "../../utils/identity": "export const requireMember = async (event) => event.who;",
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

const { bulkUpdateTransactions, searchTransactions, undoTransactionBulk, updateTransaction } = await import("../server/utils/transactions.ts")
const { default: searchTool } = await import("../server/mcp/tools/search_transactions.ts")
const { default: deleteCategory } = await import("../server/api/categories/[id].delete.ts")
const { eraseAccounts } = await import("../server/utils/finance-lifecycle.ts")
aliases.deregister()

const now = Date.now()
sqlite.prepare("INSERT INTO organization (id, name, slug, created_at) VALUES ('hh', 'Home', 'home', ?)").run(now)
for (const [id, name] of [["u1", "Ada"], ["u2", "Bo"]]) {
  sqlite.prepare("INSERT INTO user (id, name, email, email_verified, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)").run(id, name, `${id}@example.com`, now, now)
  sqlite.prepare("INSERT INTO member (id, organization_id, user_id, role, created_at) VALUES (?, 'hh', ?, ?, ?)").run(`m-${id}`, id, id === "u1" ? "owner" : "member", now)
}
sqlite.prepare("INSERT INTO household_settings (household_id, currency) VALUES ('hh', 'EUR')").run()
const insAccount = sqlite.prepare("INSERT INTO financial_account (id, household_id, owner_id, name, institution, kind, currency, balance_minor, visibility, household_permission, include_in_net_worth, archived, created_at) VALUES (?, 'hh', ?, ?, 'ING', 'checking', 'EUR', 0, ?, 'edit', 1, 0, ?)")
insAccount.run("shared", "u1", "Shared", "household", now)
insAccount.run("private-u2", "u2", "Private", "private", now)

// Many rows share a date, so a page can end in the middle of a day and the next one has to continue from its id.
const insTx = sqlite.prepare("INSERT INTO \"transaction\" (id, household_id, account_id, dedupe_key, date, amount_minor, currency, description, status, excluded, hidden, created_at) VALUES (?, 'hh', ?, ?, ?, ?, 'EUR', ?, 'booked', 0, ?, ?)")
const dates = ["2026-03-01", "2026-03-01", "2026-03-02", "2026-03-04", "2026-03-04", "2026-03-04"]
for (let i = 0; i < 60; i++) {
  const account = i % 4 === 3 ? "private-u2" : "shared"
  insTx.run(`t${String(i * 7 % 60).padStart(3, "0")}`, account, `dk-${i}`, dates[i % dates.length], i % 5 ? -1000 - i : 5000, `Shop ${i}`, i % 11 === 0 && account === "shared" ? 1 : 0, now)
}
const u1 = { userId: "u1", householdId: "hh", role: "owner", via: "browser" }
const u2 = { userId: "u2", householdId: "hh", role: "member", via: "browser" }

function expectedIds(who) {
  return sqlite.prepare(`SELECT t.id FROM "transaction" t JOIN financial_account a ON a.id = t.account_id WHERE (a.visibility = 'household' OR a.owner_id = ?) AND (t.hidden = 0 OR a.owner_id = ?) ORDER BY t.date DESC, t.id DESC`).all(who.userId, who.userId).map((row) => row.id)
}

async function walk(who, filters, options) {
  const ids = []
  const cursors = []
  let cursor
  do {
    const page = await searchTransactions(who, { ...filters, cursor }, options)
    ids.push(...page.items.map((item) => item.id))
    cursor = page.nextCursor ?? undefined
    if (cursor) cursors.push(cursor)
  } while (cursor)
  return { ids, cursors }
}

test("walking the pages returns every visible row once, in order, for each member", async () => {
  for (const who of [u1, u2]) {
    const expected = expectedIds(who)
    for (const limit of [1, 7, 13, 50]) {
      const { ids } = await walk(who, { limit })
      assert.deepEqual(ids, expected, `${who.userId} limit ${limit}`)
    }
  }
  assert.notDeepEqual(expectedIds(u1), expectedIds(u2))
})

test("pages without totals have the same rows and cursors as pages with them", async () => {
  const withTotals = await walk(u1, { limit: 7 })
  const without = await walk(u1, { limit: 7 }, { totals: false })
  assert.deepEqual(without, withTotals)
  const page = await searchTransactions(u1, { limit: 7 }, { totals: false })
  assert.deepEqual(page.totals, { inMinor: 0, outMinor: 0, count: 0, excluded: 0 })
  assert.ok((await searchTransactions(u1, { limit: 7 })).totals.count > 0)
})

test("a cursor page lets the database seek to the cursor's date", async () => {
  const { nextCursor } = await searchTransactions(u1, { limit: 7 }, { totals: false })
  queries.length = 0
  await searchTransactions(u1, { limit: 7, cursor: nextCursor }, { totals: false })
  const rows = queries.find((query) => query.sql.includes('order by "transaction"."date" desc'))
  const plan = sqlite.prepare(`EXPLAIN QUERY PLAN ${rows.sql}`).all(...rows.bound).map((row) => row.detail).join("\n")
  assert.match(plan, /SEARCH transaction USING INDEX [^\n]*date<\?/)
})

const callSearch = async (who, args) => {
  queries.length = 0
  const { content, structuredContent } = await searchTool.handler(args, { event: { who: { ...who, via: "agent" } } })
  const sums = queries.filter(({ sql }) => sql.includes("in_minor")).length
  return { page: structuredContent, text: content[0].text, sums }
}

test("an agent can page without totals, which are left out and never summed", async () => {
  for (const who of [u1, u2]) {
    const ids = []
    let cursor
    do {
      const args = { scope: "household", limit: 7, cursor }
      const full = await callSearch(who, args)
      const fast = await callSearch(who, { ...args, totals: false })
      assert.deepEqual([full.sums, fast.sums], [1, 0])
      const { totals, ...rest } = full.page
      assert.deepEqual(totals, (await searchTransactions(who, { scope: "household" })).totals)
      assert.deepEqual(fast.page, rest)
      assert.equal(fast.text, full.text.replace(/^.*/, `${rest.items.length} on this page.`))
      // A page asked for again after a dropped answer is the same page.
      assert.deepEqual(await callSearch(who, { ...args, totals: false }), fast)
      ids.push(...rest.items.map((item) => item.id))
      cursor = rest.nextCursor
    } while (cursor)
    assert.deepEqual(ids, expectedIds(who))
  }
})

test("an agent's later pages sum again after an edit, a hidden row, another currency or an unshared account", async () => {
  sqlite.exec("SAVEPOINT edits")
  try {
    const args = { scope: "household", limit: 1 }
    const { page: { nextCursor: cursor, totals: before } } = await callSearch(u2, args)
    const totals = async () => (await callSearch(u2, { ...args, cursor })).page.totals
    const amount = sqlite.prepare(`UPDATE "transaction" SET amount_minor = -100, currency = 'EUR', excluded = 0, hidden = 0 WHERE id = 't007'`)
    amount.run()
    const start = await totals()
    assert.equal(start.count, before.count)
    sqlite.exec(`UPDATE "transaction" SET currency = 'CAD' WHERE id = 't007'`)
    assert.deepEqual(await totals(), { ...start, outMinor: start.outMinor - 50 })
    sqlite.exec(`UPDATE "transaction" SET excluded = 1 WHERE id = 't007'`)
    assert.deepEqual(await totals(), { ...start, outMinor: start.outMinor - 100, excluded: 0 })
    sqlite.exec(`UPDATE "transaction" SET hidden = 1 WHERE id = 't007'`)
    assert.deepEqual(await totals(), { ...start, outMinor: start.outMinor - 100, count: start.count - 1 })
    sqlite.exec(`UPDATE financial_account SET visibility = 'private' WHERE id = 'shared'`)
    const left = await callSearch(u2, { ...args, cursor })
    assert.deepEqual(left.page.totals, (await searchTransactions(u2, { scope: "me" })).totals)
    assert.ok(left.page.items.every((item) => item.accountId === "private-u2"))
  } finally {
    sqlite.exec("ROLLBACK TO edits; RELEASE edits")
  }
})

test("a cursor from #183 keeps its place, never its totals, and other malformed cursors still start the list again", async () => {
  // As #183 made it for u2's first page of seven.
  const legacy = "MjAyNi0wMy0wNHx0MDQ2.55000.46341.56.1798520147093.34783ee708031aee"
  const args = { scope: "household", limit: 7 }
  for (const totals of [true, false]) {
    const read = async (cursor) => (await callSearch(u2, { ...args, totals, cursor })).page
    const first = await read()
    const second = await read(first.nextCursor)
    assert.equal(legacy.split(".")[0], first.nextCursor)
    assert.deepEqual(await read(legacy), second)
    assert.deepEqual(await read(legacy.replace("55000.46341.56", "1.2.999999")), second)
    assert.doesNotMatch(second.nextCursor, /\./)
    const [position] = legacy.split(".")
    for (const bad of ["", "nonsense", "a.b", `${position}.`, `${position}.1.2.3`, `${position}.x.2.3.4.34783ee708031aee`, `nonsense${legacy.slice(position.length)}`, legacy.slice(position.length)])
      assert.deepEqual(await read(bad), first, bad)
  }
  // Someone else's cursor only gives a place in the reader's own list.
  assert.deepEqual((await callSearch(u1, { ...args, cursor: legacy })).page, (await callSearch(u1, { ...args, cursor: legacy.split(".")[0] })).page)
})

test("assigned pages and totals look up open assignments by id and respect visibility", async () => {
  const assign = sqlite.prepare("INSERT INTO transaction_review (transaction_id, assigned_to, reviewed_at, revision) VALUES (?, ?, ?, 'rev')")
  assign.run("t000", "u2", null) // hidden by u1
  assign.run("t007", "u2", null)
  assign.run("t014", "u2", now)
  assign.run("t021", "u2", null) // private to u2
  assign.run("t028", "u1", null)
  assign.run("t035", "u2", null)
  const filters = { review: "assigned-to-me", limit: 1 }
  queries.length = 0
  const page = await searchTransactions(u2, filters)
  assert.deepEqual(page.totals, { count: 3, excluded: 0, inMinor: 5000, outMinor: 2004 })
  const reads = queries.filter(({ sql }) => sql.includes("assigned_to"))
  assert.equal(reads.length, 2)
  for (const { sql, bound } of reads) {
    const plan = sqlite.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...bound).map((row) => row.detail).join("\n")
    assert.match(plan, /transaction_review_assigned_idx/)
    assert.match(plan, /SEARCH transaction USING INDEX .*\(id=\?\)/)
  }
  assert.deepEqual((await walk(u2, filters, { totals: false })).ids, ["t035", "t021", "t007"])
  assert.deepEqual((await walk(u2, { ...filters, scope: "me" })).ids, ["t021"])
  assert.deepEqual((await walk(u2, { ...filters, account: "shared" })).ids, ["t035", "t007"])
  assert.deepEqual((await walk(u1, filters)).ids, ["t028"])
  assert.deepEqual((await walk(u2, { ...filters, q: "Shop 3" })).ids, ["t021"])
})

test("text pages seek visible accounts and merge matches in date and ID order", async () => {
  sqlite.exec("SAVEPOINT search")
  try {
    insAccount.run("other", "u1", "Other", "private", now)
    for (const [id, account, description, hidden] of [
      ["x1", "shared", "Paid 50%_off", 0],
      ["x2", "other", "Card", 0],
      ["x3", "shared", "Card", 1],
      ["x4", "private-u2", "50%_off", 0],
      ["x5", "shared", "50A_off", 0],
      ["x6", "shared", "50%Xoff", 0],
    ]) insTx.run(id, account, id, "2026-03-05", -100, description, hidden, now)
    sqlite.exec(`UPDATE "transaction" SET counterparty = '50%_OFF' WHERE id = 'x2';
                 UPDATE "transaction" SET note = '50%_off', excluded = 1 WHERE id = 'x3'`)
    const filters = { q: " 50%_Off ", limit: 1 }
    queries.length = 0
    assert.deepEqual((await walk(u1, filters, { totals: false })).ids, ["x3", "x2", "x1"])
    const { sql, bound } = queries.find(({ sql }) => sql.includes('order by "transaction"."date" desc'))
    const plan = sqlite.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...bound).map(row => row.detail).join("\n")
    assert.match(plan, /transaction_account_date_idx/)
    assert.match(plan, /transaction_household_date_idx/)
    assert.deepEqual((await walk(u2, filters)).ids, ["x4", "x1"])
    const page = await searchTransactions(u1, { ...filters, hideExcluded: true })
    assert.deepEqual(page.items.map(row => row.id), ["x2"])
    assert.deepEqual(page.totals, { count: 2, excluded: 1, inMinor: 0, outMinor: 200 })
  } finally {
    sqlite.exec("ROLLBACK TO search; RELEASE search")
  }
})

test("text search keeps household order across fully visible accounts and scopes", async () => {
  sqlite.exec("SAVEPOINT common")
  try {
    const own = expectedIds(u1)
    sqlite.exec("UPDATE financial_account SET visibility = 'household'")
    for (let i = 0; i < 100; i++) {
      const id = `extra-${i}`
      insAccount.run(id, "u2", "Extra", "household", now)
      insTx.run(id, id, id, "2026-03-04", -100, "Shop", 0, now)
    }
    const filters = { q: "Shop" }
    const expected = expectedIds(u1)
    assert.deepEqual((await walk(u1, filters)).ids, expected)
    assert.deepEqual((await walk(u1, filters, { totals: false })).ids, expected)
    const mine = await searchTransactions(u1, { ...filters, scope: "me" })
    assert.deepEqual(mine.items.map(row => row.id), own)
  } finally {
    sqlite.exec("ROLLBACK TO common; RELEASE common")
  }
})

test("empty text pages read each description once and keep excluded totals", async () => {
  sqlite.exec("SAVEPOINT empty_text")
  try {
    sqlite.exec("UPDATE financial_account SET visibility = 'household'")
    let reads = 0
    sqlite.function("track_description", value => { reads++; return value })
    for (const [q, excluded] of [["missing", 0], ["Shop", 60]]) {
      if (excluded) sqlite.exec('UPDATE "transaction" SET excluded = 1')
      queries.length = 0
      const page = await searchTransactions(u1, { q, hideExcluded: true })
      assert.deepEqual(page, { items: [], nextCursor: null, totals: { count: 0, excluded, inMinor: 0, outMinor: 0 } })
      reads = 0
      for (const { sql, bound } of queries.filter(query => query.sql.includes('lower("transaction"."description")'))) {
        sqlite.prepare(sql.replaceAll('lower("transaction"."description")', 'lower(track_description("transaction"."description"))')).all(...bound)
      }
      assert.equal(reads, 60)
    }
    queries.length = 0
    await searchTransactions(u1, { q: "café", category: "none", from: "2026-03-01", to: "2026-03-04", direction: "out", hideExcluded: true })
    assert.ok(queries.every(query => query.bound.length <= 100))
  } finally {
    sqlite.exec("ROLLBACK TO empty_text; RELEASE empty_text")
  }
})

test("the first text page checks history size once and only for mixed households with multiple visible accounts", async () => {
  sqlite.exec("SAVEPOINT size")
  try {
    queries.length = 0
    await searchTransactions(u1, { q: "shop" })
    const { sql, bound } = queries.find(({ sql }) => sql.includes("union all"))
    let probes = 0
    sqlite.function("text_offset", (offset) => {
      if (offset === 2048) probes++
      return offset
    })
    const tracked = sqlite.prepare(sql.replaceAll("offset ?", "offset text_offset(?)"))
    tracked.all(...bound)
    assert.equal(probes, 0)
    insAccount.run("other", "u1", "Other", "household", now)
    tracked.all(...bound)
    assert.equal(probes, 1)
    sqlite.exec("UPDATE financial_account SET visibility = 'household' WHERE id = 'private-u2'")
    probes = 0
    tracked.all(...bound)
    assert.equal(probes, 0)
  } finally {
    sqlite.exec("ROLLBACK TO size; RELEASE size")
  }
})

test("large text searches skip the size check on later pages and recheck access", async () => {
  sqlite.exec("SAVEPOINT paging")
  try {
    insAccount.run("other", "u2", "Other", "household", now)
    sqlite.exec(`WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n < 2100)
      INSERT INTO "transaction" (id, household_id, account_id, dedupe_key, date, amount_minor, currency, description, status, excluded, hidden, created_at)
      SELECT 'match-'||n, 'hh', 'other', 'match-'||n, '2026-03-05', 100, 'EUR', 'Shop', 'booked', 0, 0, 1 FROM seq`)
    const filters = { q: "shop", limit: 5 }
    const first = await searchTransactions(u1, filters)
    const legacy = await searchTransactions(u1, filters, { totals: false })
    const expected = await searchTransactions(u1, { ...filters, cursor: legacy.nextCursor }, { totals: false })
    queries.length = 0
    const second = await searchTransactions(u1, { ...filters, cursor: first.nextCursor }, { totals: false })
    assert.deepEqual(second.items, expected.items)
    sqlite.exec("UPDATE financial_account SET visibility = 'private' WHERE id = 'other'")
    const third = await searchTransactions(u1, { ...filters, cursor: second.nextCursor })
    assert.deepEqual(third.items.map(row => row.id), expectedIds(u1).slice(0, 5))
    assert.equal(third.totals.count, expectedIds(u1).length)
    const pages = queries.filter(({ sql }) => sql.includes('order by "transaction"."date"'))
    assert.equal(pages.length, 2)
    for (const { bound } of pages) assert.ok(!bound.includes(2048))
  } finally {
    sqlite.exec("ROLLBACK TO paging; RELEASE paging")
  }
})

test("text searches size only the visible history in the requested date range", async () => {
  sqlite.exec("SAVEPOINT dates")
  try {
    insAccount.run("other", "u1", "Other", "household", now)
    sqlite.exec(`WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n < 2100)
      INSERT INTO "transaction" (id, household_id, account_id, dedupe_key, date, amount_minor, currency, description, status, excluded, hidden, created_at)
      SELECT 'old-'||n, 'hh', 'other', 'old-'||n, '2025-01-01', 100, 'EUR', 'Shop', 'booked', 0, 0, 1 FROM seq`)
    const filters = { q: "shop", from: "2026-03-01", to: "2026-03-02", limit: 3 }
    const expected = sqlite.prepare('SELECT id FROM "transaction" WHERE account_id = ? AND date BETWEEN ? AND ? ORDER BY date DESC, id DESC').all("shared", filters.from, filters.to).map(row => row.id)
    queries.length = 0
    const page = await searchTransactions(u1, filters)
    assert.equal(page.totals.count, expected.length)
    const { sql, bound } = queries.find(({ sql }) => sql.includes('order by "transaction"."date"'))
    const plan = sqlite.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...bound).map(row => row.detail)
    const scans = plan.filter(detail => detail.includes("transaction_account_date_idx"))
    assert.ok(scans.length > 0)
    assert.ok(scans.every(detail => detail.includes("date>? AND date<?")))
    assert.deepEqual((await walk(u1, filters, { totals: false })).ids, expected)
    assert.deepEqual((await walk(u1, { ...filters, to: undefined })).ids, expectedIds(u1).filter(id => id.startsWith("t")))
  } finally {
    sqlite.exec("ROLLBACK TO dates; RELEASE dates")
  }
})

test("totals seek by visible account without binding each account or counting private and hidden rows", async () => {
  sqlite.exec("SAVEPOINT totals")
  try {
    for (let i = 0; i < 110; i++) insAccount.run(`extra-${i}`, "u2", "Extra", "private", now)
    insTx.run("last", "extra-109", "last", "2026-03-04", 123, "Needle", 0, now)
    insTx.run("hidden", "shared", "hidden", "2026-03-04", 456, "Needle", 1, now)
    insTx.run("public", "shared", "public", "2026-03-04", -789, "Needle", 0, now)
    for (const [who, scope, count, inMinor, outMinor] of [
      [u2, "me", 1, 123, 0],
      [u2, "household", 2, 123, 789],
      [u1, "household", 2, 456, 789],
    ]) {
      queries.length = 0
      const page = await searchTransactions(who, { scope, q: "needle", limit: 1 })
      assert.deepEqual(page.totals, { count, inMinor, outMinor, excluded: 0 })
      const { sql, bound } = queries.find(({ sql }) => sql.includes('group by "transaction"."currency"'))
      assert.ok(bound.length <= 100)
      const plan = sqlite.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...bound).map((row) => row.detail).join("\n")
      assert.match(plan, /SEARCH transaction USING INDEX .*\(account_id=\?\)/)
    }
  } finally {
    sqlite.exec("ROLLBACK TO totals; RELEASE totals")
  }
})

test("transfer labels seek by transfer ID across batches and hide inaccessible partners", async () => {
  sqlite.exec("SAVEPOINT transfers")
  try {
    insAccount.run("partner", "u2", "Partner", "household", now)
    const pair = sqlite.prepare('UPDATE "transaction" SET transfer_id = ? WHERE id IN (?, ?)')
    for (let i = 0; i < 200; i++) {
      const from = `from-${i}`
      const to = `to-${i}`
      insTx.run(from, "shared", from, "2026-04-02", -100, "Transfer", 0, now)
      insTx.run(to, i === 0 ? "private-u2" : "partner", to, "2026-04-01", 100, "Transfer", i === 1 ? 1 : 0, now)
      pair.run(`pair-${i}`, from, to)
    }
    queries.length = 0
    const page = await searchTransactions(u1, { limit: 200, scope: "me" }, { totals: false })
    assert.equal(page.items.length, 200)
    for (const item of page.items) {
      assert.equal(item.transferWith, ["from-0", "from-1"].includes(item.id) ? null : "Partner")
    }
    const lookups = queries.filter(({ sql }) => sql.includes('"transaction"."transfer_id" in ('))
    assert.equal(lookups.length, 3)
    for (const { sql, bound } of lookups) {
      assert.ok(bound.length <= 100)
      const plan = sqlite.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...bound).map((row) => row.detail).join("\n")
      assert.match(plan, /SEARCH transaction USING INDEX transaction_transfer_idx/)
    }
  } finally {
    sqlite.exec("ROLLBACK TO transfers; RELEASE transfers")
  }
})

test("only visible matching amounts need rates, even beyond the first page", async () => {
  sqlite.exec("SAVEPOINT fx")
  try {
    sqlite.exec("UPDATE household_settings SET currency = 'GBP'")
    insTx.run("local", "shared", "local", "2026-04-04", 100, "Travel", 0, now)
    insAccount.run("private-u1", "u1", "Private", "private", now)
    insTx.run("private", "private-u1", "private", "2026-04-03", -800, "Travel", 0, now)
    insTx.run("hidden", "shared", "hidden", "2026-04-02", -600, "Travel", 1, now)
    insTx.run("foreign", "shared", "foreign", "2026-04-01", -400, "Travel", 0, now)
    sqlite.exec(`UPDATE "transaction" SET currency = 'GBP' WHERE id = 'local';
                 UPDATE "transaction" SET excluded = 1 WHERE id = 'foreign'`)
    const filters = { q: "Travel", limit: 1 }
    const local = await searchTransactions(u2, filters)
    assert.deepEqual(local.totals, { count: 2, excluded: 0, inMinor: 100, outMinor: 0 })
    assert.equal(rateReads.includes("GBP"), false)

    sqlite.exec(`UPDATE "transaction" SET excluded = 0 WHERE id = 'foreign'`)
    const mixed = await searchTransactions(u2, filters)
    assert.equal(mixed.items[0].id, "local")
    assert.deepEqual(mixed.totals, { count: 2, excluded: 0, inMinor: 100, outMinor: 200 })
    assert.equal(rateReads.filter((base) => base === "GBP").length, 1)

    sqlite.exec(`INSERT OR REPLACE INTO transaction_review (transaction_id, reviewed_at, revision)
      SELECT id, 1, 'r' FROM "transaction" WHERE description <> 'Travel'`)
    for (let i = 0; i < 9; i++) insAccount.run(`fx-${i}`, "u2", "Bank", "household", now)
    assert.deepEqual((await searchTransactions(u2, { review: "needs-review", limit: 1 })).totals, mixed.totals)
  } finally {
    sqlite.exec("ROLLBACK TO fx; RELEASE fx")
  }
})

test("Needs review uses account or household date order and preserves privacy across tied dates", async () => {
  sqlite.exec("SAVEPOINT inbox")
  try {
    sqlite.exec(`INSERT INTO organization (id, name, slug, created_at) VALUES ('away', 'Away', 'away', 1)`)
    insAccount.run("second", "u1", "Second", "household", now)
    for (const [id, account] of [["a", "shared"], ["b", "second"], ["c", "second"], ["d", "shared"], ["e", "shared"], ["f", "private-u2"]]) {
      insTx.run(id, account, id, "2026-06-01", 100, "Inbox", id === "e" ? 1 : 0, now)
    }
    sqlite.exec(`UPDATE "transaction" SET household_id = 'away' WHERE id = 'd';
      INSERT INTO transaction_review (transaction_id, reviewed_at, revision) VALUES ('c', 1, 'r'), ('b', NULL, 'r')`)
    const filters = { review: "needs-review", from: "2026-06-01", limit: 1 }
    queries.length = 0
    const page = await searchTransactions(u2, filters)
    assert.deepEqual(page.totals, { count: 3, inMinor: 300, outMinor: 0, excluded: 0 })
    assert.equal(page.items[0].ownerName, "Bo")
    const { sql, bound } = queries.find(({ sql }) => sql.includes('order by "transaction"."date"'))
    const plan = sqlite.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...bound).map(row => row.detail).join("\n")
    assert.match(plan, /transaction_account_date_idx/)
    assert.match(plan, /transaction_household_date_idx/)
    const sums = queries.find(({ sql }) => sql.includes('group by "transaction"."currency"'))
    const sumPlan = sqlite.prepare(`EXPLAIN QUERY PLAN ${sums.sql}`).all(...sums.bound).map(row => row.detail).join("\n")
    assert.match(sumPlan, /SEARCH transaction_review .*LEFT-JOIN/)
    assert.doesNotMatch(sumPlan, /CORRELATED SCALAR SUBQUERY/)
    assert.equal(queries.filter(({ sql }) => sql.includes('order by "transaction"."date"')).length, 1)
    assert.deepEqual((await walk(u2, filters)).ids, ["f", "b", "a"])
    assert.deepEqual((await walk(u2, filters, { totals: false })).ids, ["f", "b", "a"])
    const mine = { ...filters, scope: "me" }
    assert.deepEqual((await walk(u2, mine)).ids, ["f"])
    assert.deepEqual((await walk(u2, { ...mine, q: "Inbox", category: "none", direction: "in" })).ids, ["f"])
    assert.deepEqual((await walk(u2, { ...filters, account: "shared" })).ids, ["a"])
    assert.deepEqual((await walk(u1, filters)).ids, ["e", "b", "a"])
    sqlite.exec("UPDATE transaction_review SET reviewed_at = 1 WHERE transaction_id = 'b'")
    assert.deepEqual((await walk(u1, filters)).ids, ["e", "a"])
    assert.deepEqual((await searchTransactions(u1, filters)).totals, { count: 2, inMinor: 200, outMinor: 0, excluded: 0 })
  } finally {
    sqlite.exec("ROLLBACK TO inbox; RELEASE inbox")
  }
})

test("Needs review preserves pages and totals past 2048 rows with two and nine visible accounts", async () => {
  sqlite.exec("SAVEPOINT history")
  try {
    insAccount.run("other", "u1", "Other", "household", now)
    insTx.run("first", "shared", "first", "2026-07-01", 100, "First", 0, now)
    insTx.run("second", "other", "second", "2026-07-01", 200, "Second", 0, now)
    sqlite.exec(`INSERT OR REPLACE INTO transaction_review (transaction_id, reviewed_at, revision)
      SELECT id, 1, 'r' FROM "transaction" WHERE date < '2026-07-01'`)
    const filters = { review: "needs-review", limit: 1 }
    const before = await searchTransactions(u1, filters)
    assert.equal(before.totals.count, 2)
    assert.equal(before.items[0].id, "second")
    sqlite.exec(`WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n < 2100)
      INSERT INTO "transaction" (id, household_id, account_id, dedupe_key, date, amount_minor, currency, description, status, excluded, hidden, created_at)
      SELECT 'old-'||n, 'hh', 'other', 'old-'||n, '2025-01-01', 100, 'EUR', 'Old', 'booked', 0, 0, 1 FROM seq;
      INSERT INTO transaction_review (transaction_id, reviewed_at, revision)
      SELECT id, 1, 'r' FROM "transaction" WHERE id LIKE 'old-%'`)
    insAccount.run("partner", "u2", "Partner", "private", now)
    insTx.run("private-new", "partner", "private-new", "2026-07-02", 500, "Private", 0, now)
    queries.length = 0
    assert.deepEqual(await searchTransactions(u1, filters), before)
    assert.deepEqual((await walk(u1, filters)).ids, ["second", "first"])

    // Observe the size probe at execution time. Both branches appear in EXPLAIN.
    const { sql, bound } = queries.find(({ sql }) => sql.includes("union all"))
    let probes = 0
    sqlite.function("track_offset", (offset) => {
      if (offset === 2048) probes++
      return offset
    })
    const tracked = sqlite.prepare(sql.replaceAll("offset ?", "offset track_offset(?)"))
    tracked.all(...bound)
    assert.equal(probes, 0)
    for (let i = 3; i <= 9; i++) insAccount.run(`bank-${i}`, "u1", "Bank", "household", now)
    tracked.all(...bound)
    assert.ok(probes > 0)
    assert.deepEqual(await searchTransactions(u1, filters), before)
    assert.deepEqual((await walk(u1, filters)).ids, ["second", "first"])
  } finally {
    sqlite.exec("ROLLBACK TO history; RELEASE history")
  }
})

test("a fully reviewed history only needs the totals scan until a transaction reopens", async () => {
  sqlite.exec("SAVEPOINT empty_queue")
  try {
    sqlite.exec(`INSERT OR REPLACE INTO transaction_review (transaction_id, reviewed_at, revision)
      SELECT id, 1, 'r' FROM "transaction" WHERE account_id = 'shared'`)
    const filters = { review: "needs-review", hideExcluded: true }
    queries.length = 0
    const empty = await searchTransactions(u1, filters)
    assert.deepEqual(empty.items, [])
    assert.equal(empty.totals.count, 0)
    const { sql, bound } = queries.find(({ sql }) => sql.includes("newest_days"))
    let reads = 0
    sqlite.function("count_visible", (hidden) => {
      reads++
      return hidden
    })
    sqlite.prepare(sql.replaceAll('"transaction"."hidden" =', 'count_visible("transaction"."hidden") =')).all(...bound)
    assert.equal(reads, expectedIds(u1).length)

    await updateTransaction(u1, "t000", { reviewed: false })
    const reopened = await searchTransactions(u1, filters)
    assert.deepEqual(reopened.items.map(row => row.id), ["t000"])
    assert.equal(reopened.totals.count, 1)
  } finally {
    sqlite.exec("ROLLBACK TO empty_queue; RELEASE empty_queue")
  }
})

test("the first Needs review page shares its matches with the totals without reading a private history", async () => {
  sqlite.exec("SAVEPOINT queue")
  try {
    sqlite.exec(`DELETE FROM "transaction"`)
    for (let i = 0; i < 9; i++) insAccount.run(`wide-${i}`, i % 2 ? "u1" : "u2", "Wide", "household", now)
    const fill = (prefix, account, rows, date, { hidden = 0, excluded = 0, currency = "EUR" } = {}) => sqlite.exec(`WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n < ${rows})
      INSERT INTO "transaction" (id, household_id, account_id, dedupe_key, date, amount_minor, currency, description, status, excluded, hidden, created_at)
      SELECT '${prefix}-'||n, 'hh', ${account}, '${prefix}-'||n, ${date}, CASE n % 3 WHEN 0 THEN 100 ELSE -10 END, '${currency}', 'Row', 'booked', ${excluded}, ${hidden}, 1 FROM seq`)
    const review = (where) => sqlite.exec(`INSERT OR IGNORE INTO transaction_review (transaction_id, reviewed_at, revision) SELECT id, 1, 'r' FROM "transaction" WHERE ${where}`)
    const expected = (who, hideExcluded) => sqlite.prepare(`SELECT t.id, t.amount_minor amount, t.excluded FROM "transaction" t JOIN financial_account a ON a.id = t.account_id
      WHERE (a.visibility = 'household' OR a.owner_id = ?1) AND (t.hidden = 0 OR a.owner_id = ?1)
      AND NOT EXISTS (SELECT 1 FROM transaction_review r WHERE r.transaction_id = t.id AND r.reviewed_at IS NOT NULL) ORDER BY t.date DESC, t.id DESC`).all(who.userId)
      .reduce((all, row) => {
        if (!row.excluded || !hideExcluded) all.ids.push(row.id)
        if (row.excluded) all.excluded++
        else if (row.amount > 0) all.inMinor += row.amount
        else all.outMinor -= row.amount
        return all
      }, { ids: [], inMinor: 0, outMinor: 0, excluded: 0 })
    const check = async (label) => {
      for (const who of [u1, u2]) for (const hideExcluded of [false, true]) {
        const { ids, excluded, ...sums } = expected(who, hideExcluded)
        const page = await searchTransactions(who, { review: "needs-review", hideExcluded, limit: 7 })
        assert.deepEqual(page.items.map((row) => row.id), ids.slice(0, 7), `${label} ${who.userId}`)
        assert.deepEqual(page.totals, { ...sums, count: ids.length, excluded: hideExcluded ? excluded : 0 }, `${label} ${who.userId}`)
        assert.equal(!!page.nextCursor, ids.length > 7)
      }
    }
    await check("no transactions")
    fill("seen", "'wide-'||(n % 9)", 3000, "'2025-01-01'")
    fill("secret", "'private-u2'", 9000, "'2026-01-01'")
    review("id LIKE 'seen-%'")
    await check("reviewed")
    fill("skipped", "'wide-1'", 2, "'2024-01-01'", { excluded: 1 })
    await check("only excluded rows open")
    fill("old", "'wide-'||(n % 9)", 12, "'2024-0'||(1 + n % 3)||'-01'")
    fill("gift", "'wide-1'", 4, "'2024-05-01'", { hidden: 1 })
    fill("open-secret", "'private-u2'", 4, "'2024-06-01'")

    queries.length = 0
    await check("short queue")
    const { sql, bound } = queries.find(({ sql }) => sql.includes("newest_days"))
    assert.ok(bound.length <= 100)
    let reads = 0
    sqlite.function("track", (visibility) => {
      reads++
      return visibility
    })
    sqlite.prepare(sql.replaceAll('"financial_account"."visibility" =', 'track("financial_account"."visibility") =')).all(...bound)
    assert.ok(reads < 3000, `${reads} access checks for 9000 private rows`)

    fill("backlog", "'wide-'||(n % 9)", 6000, "date('2023-01-01', '-'||(n % 500)||' days')")
    fill("dollars", "'wide-'||(n % 9)", 300, "date('2023-01-01', '-'||(n % 500)||' days')", { excluded: 1, currency: "USD" })
    queries.length = 0
    await check("long backlog")
    const backlog = queries.find(({ sql }) => sql.includes("newest_days"))
    let rowChecks = 0
    sqlite.function("track_row", (hidden) => {
      rowChecks++
      return hidden
    })
    sqlite.prepare(backlog.sql.replaceAll('"transaction"."hidden" =', 'track_row("transaction"."hidden") =')).all(...backlog.bound)
    const { visible } = sqlite.prepare(`SELECT count(*) visible FROM "transaction" WHERE account_id LIKE 'wide-%'`).get()
    assert.ok(rowChecks < visible * 1.5, `${rowChecks} row checks for ${visible} visible rows`)
    fill("new", "'wide-'||(n % 9)", 20, "'2026-02-01'")
    await check("newest rows fill the page")
    assert.deepEqual((await walk(u1, { review: "needs-review", limit: 200 })).ids, expected(u1).ids)
  } finally {
    sqlite.exec("ROLLBACK TO queue; RELEASE queue")
  }
})

test("later Needs review pages skip a private history without reading far ahead when the next rows fill the page", async () => {
  sqlite.exec("SAVEPOINT later")
  try {
    sqlite.exec(`DELETE FROM "transaction"`)
    for (let i = 0; i < 9; i++) insAccount.run(`wide-${i}`, i % 2 ? "u1" : "u2", "Wide", "household", now)
    const fill = (prefix, account, rows, date, { hidden = 0, excluded = 0 } = {}) => sqlite.exec(`WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n < ${rows})
      INSERT INTO "transaction" (id, household_id, account_id, dedupe_key, date, amount_minor, currency, description, status, excluded, hidden, created_at)
      SELECT '${prefix}-'||n, 'hh', ${account}, '${prefix}-'||n, ${date}, -10, 'EUR', 'Row', 'booked', ${excluded}, ${hidden}, 1 FROM seq`)
    const expected = (who, hideExcluded) => sqlite.prepare(`SELECT t.id FROM "transaction" t JOIN financial_account a ON a.id = t.account_id
      WHERE (a.visibility = 'household' OR a.owner_id = ?1) AND (t.hidden = 0 OR a.owner_id = ?1) AND (t.excluded = 0 OR ?2 = 0)
      AND NOT EXISTS (SELECT 1 FROM transaction_review r WHERE r.transaction_id = t.id AND r.reviewed_at IS NOT NULL)
      ORDER BY t.date DESC, t.id DESC`).all(who.userId, Number(hideExcluded)).map((row) => row.id)
    const check = async (label, limit) => {
      for (const who of [u1, u2]) for (const hideExcluded of [false, true]) {
        const { ids } = await walk(who, { review: "needs-review", hideExcluded, limit }, { totals: false })
        assert.deepEqual(ids, expected(who, hideExcluded), `${label} ${who.userId}`)
      }
    }
    let reads = 0
    sqlite.function("track_later", (visibility) => {
      reads++
      return visibility
    })
    const readsOf = async (cursor) => {
      queries.length = 0
      await searchTransactions(u1, { review: "needs-review", hideExcluded: true, limit: 7, cursor }, { totals: false })
      const { sql, bound } = queries.find(({ sql }) => sql.includes("near"))
      assert.ok(bound.length <= 100)
      reads = 0
      sqlite.prepare(sql.replaceAll('"transaction"."hidden" =', 'track_later("transaction"."hidden") =')).all(...bound)
      return reads
    }

    fill("secret", "'private-u2'", 9000, "'2026-01-01'")
    fill("seen", "'wide-'||(n % 9)", 1500, "'2025-01-01'")
    sqlite.exec(`INSERT INTO transaction_review (transaction_id, reviewed_at, revision) SELECT id, 1, 'r' FROM "transaction"`)
    fill("new", "'wide-'||(n % 9)", 10, "'2026-02-01'")
    fill("old", "'wide-'||(n % 9)", 30, "'2024-0'||(1 + n % 3)||'-01'")
    fill("gift", "'wide-1'", 5, "'2024-02-01'", { hidden: 1 })
    fill("skipped", "'wide-2'", 5, "'2024-02-01'", { excluded: 1 })
    fill("open-secret", "'private-u2'", 5, "'2024-02-01'")
    await check("short queue", 7)
    const { nextCursor } = await searchTransactions(u1, { review: "needs-review", hideExcluded: true, limit: 7 })
    const short = await readsOf(nextCursor)
    assert.ok(short < 4000, `${short} rows checked next to 9000 private ones`)

    fill("backlog", "'wide-'||(n % 9)", 3000, "date('2025-12-31', '-'||(n % 90)||' days')")
    await check("backlog", 200)
    const long = await readsOf(nextCursor)
    assert.ok(long < 1000, `${long} rows checked for a page of 7 with a long queue behind the private rows`)
    const { cursors } = await walk(u1, { review: "needs-review", hideExcluded: true, limit: 200 }, { totals: false })
    const busy = await readsOf(cursors[2])
    assert.ok(busy < 200, `${busy} rows checked for a page of 7`)

    sqlite.exec("UPDATE financial_account SET visibility = 'private' WHERE owner_id = 'u2'")
    const after = await searchTransactions(u1, { review: "needs-review", limit: 200, cursor: cursors[2] }, { totals: false })
    const mine = expected(u1, false)
    assert.ok(after.items.length > 0 && after.items.every((row) => mine.includes(row.id)))
  } finally {
    sqlite.exec("ROLLBACK TO later; RELEASE later")
  }
})

test("a bulk edit and its undo keep a transaction's split, and clearing the split gives its own category back", async () => {
  sqlite.exec("SAVEPOINT bulk_split")
  try {
    sqlite.exec("DELETE FROM transaction_review")
    const { amount_minor } = sqlite.prepare(`SELECT amount_minor FROM "transaction" WHERE id = 't000'`).get()
    const half = Math.trunc(amount_minor / 2)
    const splits = [half, amount_minor - half].map(amountMinor => ({ categoryId: null, amountMinor }))
    const saved = async () => (await searchTransactions(u1, { category: "none", limit: 200 })).items.find(row => row.id === "t000").review.splits
    await updateTransaction(u1, "t000", { splits })
    await updateTransaction(u1, "t000", { splits: [{ ...splits[0], categoryId: "" }, splits[1]] })
    assert.deepEqual(await saved(), splits)
    const { undoToken } = await bulkUpdateTransactions(u1, { ids: ["t000"], change: { reviewed: true } })
    assert.deepEqual(await saved(), splits)
    await undoTransactionBulk(u1, undoToken)
    assert.deepEqual(await saved(), splits)
    await updateTransaction(u1, "t000", { splits: null })
    assert.deepEqual(await saved(), [])
    assert.equal(sqlite.prepare("SELECT count(*) n FROM transaction_split").get().n, 0)
  } finally {
    sqlite.exec("ROLLBACK TO bulk_split; RELEASE bulk_split")
  }
})

test("deleting a category leaves its split parts uncategorized, and deleting an account takes its splits", async () => {
  sqlite.exec("SAVEPOINT deleted")
  try {
    sqlite.exec("INSERT INTO category (id, household_id, name, created_at) VALUES ('food', 'hh', 'Food', 1), ('rent', 'hh', 'Rent', 1)")
    const split = async (who, id, ...categories) => {
      const { amount_minor } = sqlite.prepare('SELECT amount_minor FROM "transaction" WHERE id = ?').get(id)
      const half = Math.trunc(amount_minor / 2)
      await updateTransaction(who, id, { splits: [half, amount_minor - half].map((amountMinor, i) => ({ categoryId: categories[i], amountMinor })) })
      return [half, amount_minor - half]
    }
    const amounts = await split(u1, "t000", "food", "rent")
    await split(u1, "t007", "rent", "rent")
    const saved = () => sqlite.prepare("SELECT transaction_id, category_id, amount_minor FROM transaction_split ORDER BY transaction_id, position").all().map(row => Object.values(row))
    const revision = id => sqlite.prepare("SELECT revision FROM transaction_review WHERE transaction_id = ?").get(id).revision
    const [touched, untouched] = [revision("t000"), revision("t007")]
    const others = saved().slice(2)

    await deleteCategory({ who: u1, context: { params: { id: "food" } } })
    assert.deepEqual(saved(), [["t000", null, amounts[0]], ["t000", "rent", amounts[1]], ...others])
    assert.notEqual(revision("t000"), touched)
    assert.equal(revision("t007"), untouched)
    assert.equal(sqlite.prepare(`SELECT category_locked FROM "transaction" WHERE id = 't000'`).get().category_locked, 1)
    const ids = async category => (await searchTransactions(u1, { category, limit: 200 })).items.map(row => row.id)
    assert.ok((await ids("none")).includes("t000"))
    assert.deepEqual((await ids("rent")).sort(), ["t000", "t007"])

    await eraseAccounts(["shared"])
    assert.deepEqual(saved(), [])
  } finally {
    sqlite.exec("ROLLBACK TO deleted; RELEASE deleted")
  }
})

test("category filters match splits, privacy, totals and pages through the index and through the household scan", async () => {
  sqlite.exec("SAVEPOINT categories")
  try {
    sqlite.exec("INSERT INTO organization (id, name, slug, created_at) VALUES ('away', 'Away', 'away', 1)")
    for (const id of ["food", "rent", "unused", "bulk"]) sqlite.prepare("INSERT INTO category (id, household_id, name, created_at) VALUES (?, 'hh', ?, 1)").run(id, id)
    sqlite.exec(`DELETE FROM transaction_review;
      UPDATE "transaction" SET category_id = 'rent';
      UPDATE "transaction" SET category_id = 'food' WHERE id IN ('t000', 't007', 't014', 't021', 't028');
      UPDATE "transaction" SET category_id = NULL WHERE id IN ('t001', 't002', 't003', 't004', 't005', 't006');
      UPDATE "transaction" SET excluded = 1 WHERE id IN ('t006', 't028')`)
    const insReview = sqlite.prepare("INSERT INTO transaction_review (transaction_id, revision) VALUES (?, 'r')")
    const insSplit = sqlite.prepare("INSERT INTO transaction_split (transaction_id, position, category_id, amount_minor) VALUES (?, ?, ?, -1)")
    const split = (id, ...categories) => { insReview.run(id); categories.forEach((category, position) => insSplit.run(id, position, category)) }
    split("t007", "rent", "rent") // its own category no longer counts
    split("t008", "food", "food") // listed once
    split("t009", "rent", null)
    split("t010", "food", null)
    split("t001", "food", "rent")
    split("t014")
    insTx.run("elsewhere", "shared", "elsewhere", "2026-03-04", -100, "Shop", 0, now)
    split("elsewhere", "food", null)
    sqlite.exec(`UPDATE "transaction" SET household_id = 'away' WHERE id = 'elsewhere'`)

    const check = async () => {
      const parts = Map.groupBy(sqlite.prepare("SELECT transaction_id, category_id FROM transaction_split").all(), part => part.transaction_id)
      const all = sqlite.prepare('SELECT t.id, t.account_id, t.amount_minor, t.excluded, t.category_id FROM "transaction" t WHERE t.household_id = \'hh\' ORDER BY t.date DESC, t.id DESC').all()
        .map(row => ({ ...row, categories: parts.get(row.id)?.map(part => part.category_id) ?? [row.category_id] }))
      const visible = new Map([u1, u2].map(who => [who, new Set(expectedIds(who))]))
      for (const who of [u1, u2]) for (const category of ["food", "rent", "unused", "none"]) {
        const rows = all.filter(row => visible.get(who).has(row.id) && row.categories.includes(category === "none" ? null : category))
        const kept = rows.filter(row => !row.excluded)
        const label = `${who.userId} ${category}`
        const limit = rows.length > 100 ? 200 : 2
        const page = await searchTransactions(who, { category, limit })
        assert.deepEqual(page.totals, {
          count: rows.length,
          excluded: 0,
          inMinor: kept.reduce((sum, row) => sum + Math.max(0, row.amount_minor), 0),
          outMinor: kept.reduce((sum, row) => sum + Math.max(0, -row.amount_minor), 0),
        }, label)
        assert.deepEqual((await walk(who, { category, limit })).ids, rows.map(row => row.id), label)
        assert.deepEqual((await walk(who, { category, limit, hideExcluded: true }, { totals: false })).ids, kept.map(row => row.id), label)
        const mine = (await walk(who, { category, limit, scope: "me" })).ids
        assert.deepEqual(mine, rows.filter(row => (who === u1 ? ["shared"] : ["private-u2", "far"]).includes(row.account_id)).map(row => row.id), label)
      }
    }
    // Counts the split parts the category lookup reads: none when it leaves the work to the household scan.
    let lookups = 0
    sqlite.function("track", (id) => { lookups++; return id })
    const splitIds = 'select "transaction_split"."transaction_id" from small'
    const lookedUp = async (category, count = n => n > 0) => {
      queries.length = 0
      await searchTransactions(u1, { category })
      return queries.filter(({ sql }) => sql.includes(splitIds)).map(({ sql, bound }) => {
        assert.ok(bound.length <= 100)
        lookups = 0
        sqlite.prepare(sql.replace(splitIds, splitIds.replace('"transaction_split"."transaction_id"', "track($&)"))).all(...bound)
        return count(lookups)
      })
    }
    const fill = (from, to, category, date) => sqlite.exec(`WITH RECURSIVE seq(n) AS (VALUES(${from}) UNION ALL SELECT n+1 FROM seq WHERE n < ${to})
      INSERT INTO "transaction" (id, household_id, account_id, dedupe_key, date, amount_minor, currency, description, category_id, status, excluded, hidden, created_at)
      SELECT 'many-'||n, 'hh', 'shared', 'many-'||n, '${date}', -100, 'EUR', 'Shop', ${category}, 'booked', 0, 0, 1 FROM seq`)

    // A short history is cheap to scan.
    await check()
    assert.deepEqual(await lookedUp("food"), [false, false])
    fill(1, 2100, "'bulk'", "2025-01-01")
    await check()
    assert.deepEqual(await lookedUp("food"), [true, true])
    assert.deepEqual(await lookedUp("none"), [true, true])
    for (const [category, index] of [["food", "transaction_category_idx"], ["none", "transaction_uncategorized_idx"]]) {
      queries.length = 0
      await searchTransactions(u1, { category })
      for (const { sql, bound } of queries.filter(({ sql }) => sql.includes(splitIds))) {
        const plan = sqlite.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...bound).map(row => row.detail).join("\n")
        assert.match(plan, new RegExp(`SEARCH transaction USING (COVERING )?INDEX ${index}`))
        assert.match(plan, /SEARCH transaction_split USING (COVERING )?INDEX transaction_split_category_idx/)
        assert.match(plan, /SEARCH transaction USING INDEX sqlite_autoindex_transaction_1 \(id=\?\)/)
      }
    }

    // Past 256 matches pages scan by date, and past 2048 totals scan too.
    const either = "CASE n % 2 WHEN 0 THEN 'food' END"
    fill(8201, 8800, either, "2026-02-01")
    await check()
    assert.deepEqual((await lookedUp("food")).sort(), [false, true])
    fill(8801, 12900, either, "2026-02-01")
    await check()
    assert.deepEqual(await lookedUp("food"), [false, false])
    assert.deepEqual(await lookedUp("none"), [false, false])

    // Another household's splits in other categories never slow this one down.
    sqlite.exec(`DELETE FROM "transaction" WHERE date = '2026-02-01'`)
    assert.deepEqual(await lookedUp("food"), [true, true])
    insAccount.run("far", "u2", "Far", "private", now)
    fill(8201, 12400, "NULL", "2026-02-01")
    sqlite.exec(`UPDATE "transaction" SET household_id = 'away', account_id = 'far' WHERE date = '2026-02-01';
      UPDATE financial_account SET household_id = 'away' WHERE id = 'far';
      INSERT INTO transaction_review (transaction_id, revision) SELECT id, 'r' FROM "transaction" WHERE date = '2026-02-01';
      INSERT INTO transaction_split (transaction_id, position, category_id, amount_minor)
        SELECT "transaction".id, part.key, part.value, -1 FROM "transaction", json_each('["bulk",null]') part WHERE date = '2026-02-01'`)
    await check()
    assert.deepEqual(await lookedUp("food", n => n > 0 && n < 10), [true, true])

    // The account moves in with its splits: a rare category still reads only its own, and a common one scans.
    sqlite.exec(`UPDATE financial_account SET household_id = 'hh', visibility = 'household' WHERE id = 'far'`)
    await check()
    sqlite.exec(`UPDATE "transaction" SET household_id = 'hh', category_id = 'bulk' WHERE account_id = 'far'`)
    await check()
    assert.deepEqual(await lookedUp("food", n => n > 0 && n < 10), [true, true])
    assert.deepEqual(await lookedUp("none"), [false, false])
    sqlite.exec(`UPDATE financial_account SET visibility = 'private' WHERE id = 'far'`)
    await check()
    assert.deepEqual(await lookedUp("food", n => n > 0 && n < 10), [true, true])
  } finally {
    sqlite.exec("ROLLBACK TO categories; RELEASE categories")
  }
})
