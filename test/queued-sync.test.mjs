import assert from "node:assert/strict"
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs"
import { registerHooks } from "node:module"
import { DatabaseSync } from "node:sqlite"
import test, { beforeEach } from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"

const root = fileURLToPath(new URL("..", import.meta.url))
const { drizzle } = await import(pathToFileURL(realpathSync(`${root}/node_modules/drizzle-orm/d1.js`)).href)

const sqlite = new DatabaseSync(":memory:")
for (const entry of readdirSync(`${root}/server/databases/default/migrations`).sort()) {
  const path = `${root}/server/databases/default/migrations/${entry}/migration.sql`
  if (existsSync(path)) sqlite.exec(readFileSync(path, "utf8").replaceAll("--> statement-breakpoint", ""))
}
const statement = (sql, bound = []) => ({
  bind: (...params) => statement(sql, params),
  raw: async () => {
    const prepared = sqlite.prepare(sql)
    prepared.setReturnArrays(true)
    return prepared.all(...bound)
  },
  all: async () => ({ results: sqlite.prepare(sql).all(...bound), success: true, meta: {} }),
  run: async () => (sqlite.prepare(sql).run(...bound), { results: [], success: true, meta: {} }),
})

/** What the Queue holds, and how the bank and the lease answer. */
const world = (globalThis.__QUEUED_SYNC__ = {
  db: drizzle({ prepare: (sql) => statement(sql) }),
  messages: [],
  sendError: undefined,
  bank: undefined,
  leased: false,
})

const mocks = {
  "../../utils/identity": "export const requireMember = () => ({userId:'u1',householdId:'hh'})",

  "vite-hub/database": `
    const w = globalThis.__QUEUED_SYNC__
    export const db = w.db
    export const defineDatabase = (x) => x
    export const useLeases = () => ({
      acquire: async (_, { owner }) => {
        if (w.leased) return [null, null]
        w.leased = { owner }
        return [null, { release: async () => { w.leased = false } }]
      },
      get: async () => [null, w.leased || null],
    })
  `,
  "vite-hub/queue": "const w = globalThis.__QUEUED_SYNC__; export const sendQueue = async (_, message) => w.sendError ? [w.sendError] : (w.messages.push(message), [null])",
  "vite-hub/kv": "export const kv = {}",
  "vite-hub/cache": "export const defineCachedFunction = () => async (base) => ({ at: Date.now(), rates: { [base]: 1 } })",
  "vite-hub/env": "export const useServerEnv = () => ({ enableBanking: {}, finance: {}, coingecko: {} })",
  "evlog": "export const log = { set() {}, emit() {}, warn() {}, info() {}, error() {} }; export const createLogger = () => log",
  "../providers/index": "export const WALLET_PROVIDERS = []; export const providerFor = () => () => globalThis.__QUEUED_SYNC__.bank()",
  // Node can't strip these files' parameter properties.
  "../providers/types": "export class ProviderError extends Error { constructor(code, message) { super(message); this.code = code } } export const providerMessageCode = () => 'providerUnavailable'; export const USER_AGENT = 'test'",
  "../providers/enable-banking": "export const sessionDigest = async () => ''; export const listBanks = async () => []; export const startAuth = async () => ({}); export const bankApplication = async () => ({}); export const createSession = async () => ({}); export const deleteSession = async () => {}",
  "./crypto": "export const unseal = async () => ({}); export const seal = async () => 'sealed'",
}
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier in mocks) return { url: `data:text/javascript;base64,${Buffer.from(mocks[specifier]).toString("base64")}`, shortCircuit: true }
    if (specifier.startsWith("#shared/")) return next(new URL(`../shared/${specifier.slice(8)}.ts`, import.meta.url).href, context)
    if (specifier.startsWith(".") && !/\.\w+$/.test(specifier))
      for (const path of [`${specifier}.ts`, `${specifier}/index.ts`]) {
        const file = new URL(path, context.parentURL)
        if (existsSync(file)) return next(file.href, context)
      }
    return next(specifier, context)
  },
})
const { dispatchSync } = await import("../server/dispatch/queue.ts")
const { syncConnection } = await import("../server/utils/sync.ts")
const { default: status } = await import("../server/api/sync/status.get.ts")
hooks.deregister()

sqlite.exec(`
  INSERT INTO organization (id, name, slug, created_at) VALUES ('hh', 'Home', 'home', 0);
  INSERT INTO user (id, name, email, email_verified, created_at, updated_at) VALUES ('u1', 'Ada', 'ada@example.com', 1, 0, 0);
  INSERT INTO household_settings (household_id, currency) VALUES ('hh', 'EUR');
`)
const runs = () => sqlite.prepare("SELECT id, status FROM sync_run ORDER BY rowid").all().map((row) => ({ ...row }))
/** Delivers the next message, as server/queues/sync.ts does. */
const deliver = (message = world.messages.shift()) => syncConnection(message.connectionId, message.trigger, message.runId)

beforeEach(() => {
  Object.assign(world, { messages: [], sendError: undefined, bank: async () => ({ accounts: [] }), leased: false })
  sqlite.exec("DELETE FROM connection; INSERT INTO connection (id, household_id, owner_id, provider, name, status, credentials) VALUES ('c1', 'hh', 'u1', 'kraken', 'Kraken', 'active', 'sealed')")
})

test("a sync shows as running while it waits in the Queue, and finishes that same run", async () => {
  await dispatchSync("c1", "manual")
  const [queued] = runs()
  assert.equal(queued.status, "running")
  sqlite.exec("UPDATE sync_run SET created_at = 0")
  await deliver()
  assert.deepEqual(runs(), [{ id: queued.id, status: "succeeded" }])
  assert.ok(sqlite.prepare("SELECT created_at FROM sync_run").get().created_at > 0, "the run starts when the sync does")
})

test("ten deliveries of one manual sync call the bank once, and another click syncs again", async () => {
  let calls = 0
  world.bank = async () => { calls++; return { accounts: [] } }
  await dispatchSync("c1", "manual")
  const [message] = world.messages
  for (let i = 0; i < 10; i++) await deliver(message)
  assert.deepEqual({ calls, runs: runs().length }, { calls: 1, runs: 1 })
  await dispatchSync("c1", "manual")
  await deliver(world.messages[1])
  assert.equal(calls, 2)
})

test("a duplicate leaves the active manual run visible while another click is discarded", async () => {
  const started = Promise.withResolvers()
  const bank = Promise.withResolvers()
  world.bank = () => {
    started.resolve()
    return bank.promise
  }
  await dispatchSync("c1", "manual")
  const [message] = world.messages
  const first = deliver()
  await started.promise
  await deliver(message)
  await dispatchSync("c1", "manual")
  await deliver()
  const active = runs()
  bank.resolve({ accounts: [] })
  await first
  assert.deepEqual({ active, finished: runs() }, {
    active: [{ id: message.runId, status: "running" }],
    finished: [{ id: message.runId, status: "succeeded" }],
  })
})

test("a manual delivery resumes a stalled run once its lease expires", async () => {
  await dispatchSync("c1", "manual")
  const [message] = world.messages
  sqlite.exec("UPDATE sync_run SET created_at = 0")
  await deliver()
  assert.deepEqual(runs(), [{ id: message.runId, status: "succeeded" }])
})

test("a message the Queue refuses leaves nothing syncing", async () => {
  world.sendError = new Error("Queue unavailable")
  await assert.rejects(dispatchSync("c1", "manual"), /Queue unavailable/)
  assert.deepEqual(runs(), [])
})

test("a queued sync with nothing to do leaves nothing syncing", async () => {
  await dispatchSync("c1", "manual")
  world.leased = { owner: "another-click" }
  await deliver()
  assert.deepEqual(runs(), [])

  world.leased = false
  await dispatchSync("c1", "manual")
  await dispatchSync("c1", "link")
  sqlite.exec("UPDATE connection SET status = 'revoked'")
  await deliver()
  await deliver()
  assert.deepEqual(runs(), [])
})

test("a retry after a failure is a new run; a message sent before this version still syncs", async () => {
  await dispatchSync("c1", "manual")
  const message = world.messages[0]
  world.bank = async () => { throw new Error("The bank is down.") }
  await assert.rejects(deliver(message))
  world.bank = async () => ({ accounts: [] })
  await deliver(message)
  await deliver(message)
  await deliver({ connectionId: "c1", trigger: "manual" })
  await deliver({ connectionId: "c1", trigger: "schedule" })
  assert.deepEqual(runs().map((run) => run.status), ["failed", "succeeded", "succeeded", "succeeded"])
})

const poll = (scope = "household") => status({ url: new URL(`https://example.test/api/sync/status?scope=${scope}`) })

test("sync status follows an older connection beyond the first 90 and ignores stale runs", async () => {
  sqlite.exec("UPDATE connection SET created_at = 0")
  const add = sqlite.prepare("INSERT INTO connection (id, household_id, owner_id, provider, name, status) VALUES (?, 'hh', 'u1', 'kraken', 'Kraken', 'active')")
  for (let i = 0; i < 100; i++) add.run(`other${i}`)
  await dispatchSync("c1", "manual")
  await dispatchSync("c1", "schedule")
  const result = await poll()
  assert.equal(result.connections, 101)
  assert.deepEqual(result.syncing.map(row => row.id), ["c1"])
  sqlite.exec("UPDATE sync_run SET created_at = 0")
  assert.deepEqual((await poll()).syncing, [])
})

test("status and warnings respect account visibility and personal scope", async () => {
  sqlite.exec(`
    INSERT INTO user (id, name, email, email_verified, created_at, updated_at) VALUES ('u2', 'Max', 'max@example.com', 1, 0, 0);
    INSERT INTO connection (id, household_id, owner_id, provider, name, status)
      VALUES ('shared', 'hh', 'u2', 'kraken', 'Shared', 'error'), ('private', 'hh', 'u2', 'kraken', 'Private', 'expired');
    INSERT INTO financial_account (id, household_id, owner_id, connection_id, name, visibility)
      VALUES ('a1', 'hh', 'u2', 'shared', 'Joint', 'household'), ('a2', 'hh', 'u2', 'shared', 'Hidden', 'private'),
             ('a3', 'hh', 'u2', 'private', 'Hidden', 'private'), ('a4', 'hh', 'u1', 'c1', 'Mine', 'private');
    UPDATE connection SET consent_expires_at = 1 WHERE id = 'c1';
  `)
  await dispatchSync("shared", "schedule")
  await dispatchSync("private", "schedule")
  const household = await poll()
  assert.equal(household.connections, 2)
  assert.deepEqual(household.syncing.map(row => row.id), ["shared"])
  assert.deepEqual(household.attention.flatMap(row => row.accounts.map(account => account.name)).sort(), ["Joint", "Mine"])
  const mine = await poll("me")
  assert.equal(mine.connections, 1)
  assert.deepEqual(mine.syncing, [])
  assert.deepEqual(mine.attention.map(row => row.id), ["c1"])
})
