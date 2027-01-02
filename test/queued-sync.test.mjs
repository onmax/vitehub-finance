import assert from "node:assert/strict"
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs"
import { registerHooks } from "node:module"
import { DatabaseSync } from "node:sqlite"
import test, { beforeEach } from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"
import { createQueueClient, defineQueue } from "vite-hub/queue"
import { createSqlLeaseStore } from "vite-hub/runtime"

const root = fileURLToPath(new URL("..", import.meta.url))
const { drizzle } = await import(pathToFileURL(realpathSync(`${root}/node_modules/drizzle-orm/d1.js`)).href)

const sqlite = new DatabaseSync(":memory:")
for (const entry of readdirSync(`${root}/server/databases/default/migrations`).sort()) {
  const path = `${root}/server/databases/default/migrations/${entry}/migration.sql`
  if (existsSync(path)) sqlite.exec(readFileSync(path, "utf8").replaceAll("--> statement-breakpoint", ""))
}
const statement = (sql, bound = []) => ({
  sql,
  bind: (...params) => {
    assert.ok(params.length <= 100, `D1 cannot bind ${params.length} parameters`)
    return statement(sql, params)
  },
  raw: async () => {
    if (sql.startsWith('insert into "financial_account"')) await world.beforeAccountInsert?.()
    const readsTransfers = sql.includes('"user"."name"') && sql.includes('"transaction"."transfer_id" is null')
    if (readsTransfers && world.dropTransferReads-- > 0) throw new Error("Database dropped")
    const prepared = sqlite.prepare(sql)
    prepared.setReturnArrays(true)
    const rows = prepared.all(...bound)
    if (readsTransfers) world.transferRows += rows.length
    return rows
  },
  all: async () => ({ results: sqlite.prepare(sql).all(...bound), success: true, meta: {} }),
  run: async () => {
    sqlite.prepare(sql).run(...bound)
    if (sql.startsWith('insert into "balance_snapshot"')) await world.afterSnapshot?.()
    return { results: [], success: true, meta: {} }
  },
})

/** What the Queue holds, and how the bank and the lease answer. */
const world = (globalThis.__QUEUED_SYNC__ = {
  db: drizzle({
    prepare: (sql) => statement(sql),
    async batch(statements) {
      await world.beforeBatch?.(statements[0].sql.trimStart())
      let results
      sqlite.exec("BEGIN")
      try {
        results = await Promise.all(statements.map(statement => statement.all()))
        sqlite.exec("COMMIT")
      } catch (error) {
        sqlite.exec("ROLLBACK")
        throw error
      }
      await world.afterBatch?.()
      return results
    },
  }),
  messages: [],
  sendError: undefined,
  bank: undefined,
  defineQueue,
  leases: createSqlLeaseStore({
    dialect: "sqlite",
    query: async (sql, params) => {
      if (world.offline) throw new Error("Lease database unavailable")
      return sqlite.prepare(sql).all(...params)
    },
  }),
})

const mocks = {
  "nitro/runtime-config": "export const useRuntimeConfig = () => ({ public: { demo: false } })",
  "./ai-gateway": "export const routeFor = async () => globalThis.__QUEUED_SYNC__.route",
  // Node does not load the translation JSON without import attributes.
  "./translate": "export const translator = async () => code => code",
  "../../utils/identity": "export const requireMember = () => ({userId:'u1',householdId:'hh'})",

  "vite-hub/database": `
    const w = globalThis.__QUEUED_SYNC__
    export const db = w.db
    export const defineDatabase = (x) => x
    export const useLeases = () => w.leases
  `,
  "vite-hub/queue": "const w = globalThis.__QUEUED_SYNC__; export const defineQueue = w.defineQueue; export const sendQueue = async (_, message) => w.sendError ? [w.sendError] : (w.messages.push(message), [null])",
  "vite-hub/kv": "export const kv = {}",
  "vite-hub/cache": "export const defineCachedFunction = () => async (base) => ({ at: Date.now(), rates: { [base]: 1 } })",
  "vite-hub/env": "export const useServerEnv = () => ({ enableBanking: {}, finance: {}, coingecko: {} })",
  "evlog": "export const log = { set() {}, emit() {}, warn() {}, info() {}, error() {} }; export const createLogger = () => log",
  "../providers/index": "export const WALLET_PROVIDERS = []; export const providerFor = () => () => globalThis.__QUEUED_SYNC__.bank()",
  // Node can't strip these files' parameter properties.
  "../providers/types": "export class ProviderError extends Error { constructor(code, message) { super(message); this.code = code } } export const providerMessageCode = () => 'providerUnavailable'; export const USER_AGENT = 'test'",
  "../providers/enable-banking": "export const sessionDigest = async () => 'sha256:digest'; export const listBanks = async () => []; export const startAuth = async () => ({}); export const bankApplication = async () => ({}); export const createSession = async () => ({}); export const deleteSession = async () => {}",
  "./crypto": "export const unseal = async () => ({ sessionId: 'legacy', funds: [{ id: 'F', units: 1 }] }); export const seal = async () => 'sealed'",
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
const { dispatchSync: inlineSync } = await import("../server/dispatch/inline.ts")
const { updateTransaction } = await import("../server/utils/transactions.ts")
const { detectTransfers } = await import("../server/utils/transfers.ts")
const { setMyInvestorUnits } = await import("../server/utils/myinvestor.ts")
const { dispatchSync } = await import("../server/dispatch/queue.ts")
const { default: queue } = await import("../server/queues/sync.ts")
const { default: status } = await import("../server/api/sync/status.get.ts")
Object.assign(mocks, {
  "vite-hub/schedule": "export const defineSchedule = x => x",
  "#dispatch": "export const dispatchSync = async (id, _, swept) => { globalThis.__QUEUED_SYNC__.dispatched?.push([id, swept]) }",
  "../demo/seed": "export const seedDemo = async () => {}",
  "../utils/translate": mocks["./translate"],
  "../utils/connections": "export const errorMessage = String; export const knownOrigin = async () => { globalThis.__QUEUED_SYNC__.origins++; return 'https://example.invalid' }",
  "../utils/mail": "export const sendEmail = message => globalThis.__QUEUED_SYNC__.send(message)",
  "../utils/holdings": "export const revalueManualHoldings = async () => {}",
  "../utils/transfers": "export const transferHouseholds = async () => globalThis.__QUEUED_SYNC__.sweep?.() ?? []; export const detectTransfers = async id => { if (id === 'broken') throw new Error('Database dropped') }",
})
const { default: daily } = await import("../server/schedules/daily.ts")
hooks.deregister()

sqlite.exec(`
  INSERT INTO organization (id, name, slug, created_at) VALUES ('hh', 'Home', 'home', 0);
  INSERT INTO user (id, name, email, email_verified, created_at, updated_at) VALUES ('u1', 'Ada', 'ada@example.com', 1, 0, 0);
  INSERT INTO household_settings (household_id, currency) VALUES ('hh', 'EUR');
`)
const runs = () => sqlite.prepare("SELECT id, status FROM sync_run ORDER BY rowid").all().map((row) => ({ ...row }))
const deliver = (payload = world.messages.shift()) => queue.handler({ payload, id: "message", attempts: 1 })

// Use ViteHub's Cloudflare consumer to distinguish a retry from an acknowledged delivery.
const client = await createQueueClient({ driver: "cloudflare", binding: { send() {}, sendBatch() {} } })
const consume = client.createBatchHandler({
  onError: queue.onError,
  onMessage: ({ body, id, attempts }) => queue.handler({ payload: body, id, attempts }),
})
async function deliveryAction(body, attempts) {
  const actions = []
  await consume({ queue: "sync", messages: [{
    body, attempts, id: "message",
    ack: () => actions.push("ack"),
    retry: ({ delaySeconds } = {}) => actions.push(delaySeconds),
  }] })
  return actions
}

beforeEach(() => {
  Object.assign(world, { route: null, messages: [], sendError: undefined, dropTransferReads: 0, transferRows: 0, bank: async () => ({ accounts: [] }) })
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

for (const first of ["manual", "schedule"]) {
  test(`a ${first} sync and an overlapping ${first === "manual" ? "schedule" : "manual"} sync share one fetch`, async () => {
    const started = Promise.withResolvers()
    const release = Promise.withResolvers()
    let calls = 0
    world.bank = async () => {
      if (++calls === 1) {
        started.resolve()
        await release.promise
      }
      return { accounts: [] }
    }
    await dispatchSync("c1", first)
    await dispatchSync("c1", first === "manual" ? "schedule" : "manual")
    const [active, waiting] = world.messages
    const pending = deliveryAction(active, 1)
    await started.promise
    const overlap = await deliveryAction(waiting, 1)
    const during = runs()
    release.resolve()
    assert.deepEqual(await pending, ["ack"])
    assert.deepEqual(overlap, ["ack"])
    assert.deepEqual({ calls, during }, { calls: 1, during: [{ id: active.runId, status: "running" }] })
    assert.deepEqual(runs(), [{ id: active.runId, status: "succeeded" }])
  })
}

for (const mode of ["queued", "inline"]) {
  test(`editing fund units refreshes the new holdings while a scheduled sync runs ${mode}`, async () => {
    sqlite.exec("UPDATE connection SET provider = 'myinvestor', credentials = 'original'")
    const account = { externalId: "funds", name: "Funds", kind: "investment", currency: "EUR" }
    let calls = 0
    world.bank = async () => {
      const balanceMinor = ++calls * 100
      if (calls === 1) await setMyInvestorUnits({ userId: "u1" }, "c1", [{ symbol: "F", quantity: 2 }])
      return { accounts: [{ ...account, balanceMinor }] }
    }
    if (mode === "queued") {
      await dispatchSync("c1", "schedule")
      assert.deepEqual(await deliveryAction(world.messages[0], 1), ["ack"])
    } else await inlineSync("c1", "schedule")
    const balance = sqlite.prepare("SELECT balance_minor FROM financial_account WHERE connection_id = 'c1'").get()?.balance_minor
    assert.deepEqual({ calls, balance }, { calls: 2, balance: 200 })
  })
}

test("a scheduled delivery retries an outage once and ignores redelivery after success", async () => {
  let calls = 0
  world.bank = async () => {
    if (++calls === 1) throw new Error("Temporary outage")
    return { accounts: [] }
  }
  await dispatchSync("c1", "schedule")
  const [message] = world.messages
  assert.deepEqual(await deliveryAction(message, 1), [300])
  assert.deepEqual(await deliveryAction(message, 2), ["ack"])
  assert.deepEqual(await deliveryAction(message, 3), ["ack"])
  assert.deepEqual({ calls, history: runs().map(run => run.status) }, { calls: 2, history: ["failed", "succeeded"] })
})

for (const trigger of ["schedule", "link"]) {
  for (const failure of [false, true]) {
    test(`a ${trigger} ${failure ? "failure" : "success"} after disconnect needs no retry`, async () => {
      world.bank = async () => {
        sqlite.exec("DELETE FROM connection WHERE id = 'c1'")
        if (failure) throw new Error("Temporary outage")
        return { accounts: [{ externalId: "old", name: "Old", kind: "checking", currency: "EUR", balanceMinor: 900 }] }
      }
      await dispatchSync("c1", trigger)
      const action = await deliveryAction(world.messages[0], 1)
      const accounts = sqlite.prepare("SELECT count(*) n FROM financial_account WHERE connection_id = 'c1'").get().n
      assert.deepEqual({ action, accounts, history: runs() }, { action: ["ack"], accounts: 0, history: [] })
    })
  }

  test(`a delayed ${trigger} balance cannot change an account kept after disconnect`, async () => {
    const account = { externalId: "old", name: "Old", kind: "checking", currency: "EUR", balanceMinor: 100 }
    world.bank = async () => ({ accounts: [account] })
    await dispatchSync("c1", "manual")
    await deliver()
    const { id } = sqlite.prepare("SELECT id FROM financial_account WHERE connection_id = 'c1'").get()
    world.bank = async () => ({ accounts: [{ ...account, balanceMinor: 900 }] })
    world.beforeBatch = () => {
      world.beforeBatch = undefined
      sqlite.exec("UPDATE financial_account SET connection_id = NULL, external_id = NULL WHERE connection_id = 'c1'; DELETE FROM connection WHERE id = 'c1'")
    }
    await dispatchSync("c1", trigger)
    const action = await deliveryAction(world.messages[0], 1)
    const balance = sqlite.prepare("SELECT balance_minor FROM financial_account WHERE id = ?").get(id).balance_minor
    const snapshot = sqlite.prepare("SELECT balance_minor FROM balance_snapshot WHERE account_id = ?").get(id).balance_minor
    assert.deepEqual({ action, balance, snapshot }, { action: ["ack"], balance: 100, snapshot: 100 })
  })
}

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
  const duplicate = await deliveryAction(message, 2)
  await dispatchSync("c1", "manual")
  await deliver()
  const active = runs()
  bank.resolve({ accounts: [] })
  await first
  assert.deepEqual(duplicate, [900])
  assert.deepEqual({ active, finished: runs() }, {
    active: [{ id: message.runId, status: "running" }],
    finished: [{ id: message.runId, status: "succeeded" }],
  })
})

// Move SQL lease deadlines back without waiting on the wall clock or changing the app's dates.
function advanceLeaseClock(seconds) {
  sqlite.prepare("UPDATE vitehub_leases SET expires_at = expires_at - ?").run(seconds * 1000)
}

for (const [first, next] of [["schedule", "manual"], ["manual", "schedule"]]) {
  for (const outcome of ["success", "failure"]) {
    test(`an expired inline ${first} ${outcome} leaves the newer ${next} sync intact`, async () => {
      const account = { externalId: "a", name: "Cash", kind: "checking", currency: "EUR", balanceMinor: 100 }
      const started = Promise.withResolvers()
      const bank = Promise.withResolvers()
      world.bank = () => {
        started.resolve()
        return bank.promise
      }
      const late = inlineSync("c1", first)
      await started.promise
      advanceLeaseClock(601)
      world.bank = async () => ({ accounts: [{ ...account, balanceMinor: 200 }] })
      await inlineSync("c1", next)
      if (outcome === "failure") bank.reject(new Error("Late failure"))
      else bank.resolve({ accounts: [account] })
      const [result] = await Promise.allSettled([late])
      const { id, balance_minor: balance } = sqlite.prepare("SELECT id, balance_minor FROM financial_account WHERE connection_id = 'c1'").get()
      const snapshot = sqlite.prepare("SELECT balance_minor FROM balance_snapshot WHERE account_id = ? ORDER BY date DESC").get(id).balance_minor
      const status = sqlite.prepare("SELECT status FROM connection").get().status
      assert.deepEqual({ balance, snapshot, status, result: result.status, history: runs().map(run => run.status) },
        { balance: 200, snapshot: 200, status: "active", result: "fulfilled", history: ["succeeded"] })
    })
  }
}

test("an inline takeover stops a balance write already on its way to SQLite", async () => {
  const account = { externalId: "a", name: "Cash", kind: "checking", currency: "EUR", balanceMinor: 100 }
  world.bank = async () => ({ accounts: [account] })
  await inlineSync("c1", "manual")
  world.beforeBatch = async (sql) => {
    if (!sql.startsWith('update "financial_account"')) return
    world.beforeBatch = undefined
    advanceLeaseClock(601)
    world.bank = async () => ({ accounts: [{ ...account, balanceMinor: 200 }] })
    await inlineSync("c1", "manual")
  }
  await inlineSync("c1", "schedule")
  const balance = sqlite.prepare("SELECT balance_minor FROM financial_account WHERE connection_id = 'c1'").get().balance_minor
  assert.deepEqual({ balance, history: runs().map(run => run.status) }, { balance: 200, history: ["succeeded", "succeeded"] })
})

test("a slow inline sync can finish without a successor and leaves queued requests alone", async (t) => {
  const lookup = t.mock.method(world.leases, "get")
  await dispatchSync("c1", "manual")
  const [waiting] = runs()
  world.bank = async () => {
    advanceLeaseClock(601)
    return { accounts: [] }
  }
  await inlineSync("c1", "schedule")
  assert.equal(lookup.mock.callCount(), 0)
  assert.deepEqual(runs().map(run => run.status), ["running", "succeeded"])
  assert.deepEqual(runs()[0], waiting)
})

for (const [first, next] of [["manual", "schedule"], ["schedule", "manual"]]) {
  for (const stage of ["balance", "failure", "reconnect"]) {
    test(`an expired queued ${first} ${stage} cannot overwrite a separate ${next} request`, async (t) => {
      const account = { externalId: "a", name: "Cash", kind: "checking", currency: "EUR", balanceMinor: 100 }
      world.bank = async () => ({ accounts: [account] })
      await dispatchSync("c1", "link")
      await deliver()
      await dispatchSync("c1", first)
      const [old] = world.messages
      if (stage === "failure") world.bank = async () => { throw new Error("Old failure") }
      let successor
      world.beforeBatch = async (sql) => {
        if (!sql.startsWith(stage === "failure" ? 'delete from "sync_run"' : 'update "financial_account"')) return
        world.beforeBatch = undefined
        // Advance the database clock for both the lease store and statements already in flight.
        const prepare = sqlite.prepare.bind(sqlite)
        t.mock.method(sqlite, "prepare", sql => prepare(sql.replaceAll("julianday('now')", "julianday('now', '+901 seconds')")))
        if (stage === "reconnect") sqlite.exec("UPDATE connection SET credentials = 'replacement'")
        world.bank = async () => ({ accounts: [{ ...account, balanceMinor: 200 }] })
        await dispatchSync("c1", next)
        successor = await deliveryAction(world.messages.at(-1), 1)
      }
      const late = await deliveryAction(old, 1)
      const row = sqlite.prepare(`SELECT a.balance_minor AS balance, s.balance_minor AS snapshot, c.status
        FROM financial_account a JOIN balance_snapshot s ON s.account_id = a.id
        JOIN connection c ON c.id = a.connection_id WHERE c.id = 'c1' ORDER BY s.date DESC`).get()
      assert.deepEqual({ ...row, successor, late }, {
        balance: 200, snapshot: 200, status: "active", successor: ["ack"], late: stage === "reconnect" ? ["ack"] : [900],
      })
      if (stage !== "reconnect") assert.deepEqual(await deliveryAction(old, 2), ["ack"])
      assert.ok(runs().every(run => run.status === "succeeded"))
    })
  }
}

test("a slow Queue consumer still owns its sync just before the 15 minute limit", async () => {
  const started = Promise.withResolvers()
  const bank = Promise.withResolvers()
  let calls = 0
  world.bank = async () => {
    if (++calls > 1) return { accounts: [] }
    started.resolve()
    return bank.promise
  }
  await dispatchSync("c1", "manual")
  const [message] = world.messages
  const first = deliver()
  await started.promise
  advanceLeaseClock(899)
  const duplicate = await deliveryAction(message, 2)
  await dispatchSync("c1", "manual")
  await deliver()
  const active = runs()
  bank.resolve({ accounts: [] })
  await first
  assert.deepEqual({ calls, active, duplicate }, { calls: 1, active: [{ id: message.runId, status: "running" }], duplicate: [900] })
  assert.deepEqual(runs(), [{ id: message.runId, status: "succeeded" }])
})

test("a lost lease table cannot let the old provider failure overwrite the new delivery", async () => {
  const started = Promise.withResolvers()
  const bank = Promise.withResolvers()
  world.bank = () => {
    started.resolve()
    return bank.promise
  }
  await dispatchSync("c1", "manual")
  const [message] = world.messages
  const first = deliveryAction(message, 1)
  await started.promise
  sqlite.exec("DROP TABLE vitehub_leases")
  world.bank = async () => ({ accounts: [] })
  assert.deepEqual(await deliveryAction(message, 2), ["ack"])
  bank.reject(new Error("Late failure"))
  const late = await first
  const status = sqlite.prepare("SELECT status FROM connection").get().status
  assert.deepEqual({ status, runs: runs(), late }, { status: "active", runs: [{ id: message.runId, status: "succeeded" }], late: [900] })
})

for (const outcome of ["success", "failure"]) {
  test(`a late snapshot ${outcome} after lease loss leaves the newer delivery intact`, async () => {
    const account = { externalId: "a", name: "Cash", kind: "checking", currency: "EUR", balanceMinor: 100 }
    world.bank = async () => ({ accounts: [account] })
    await dispatchSync("c1", "manual")
    const [message] = world.messages
    let retry
    world.afterSnapshot = async () => {
      world.afterSnapshot = undefined
      sqlite.exec("DROP TABLE vitehub_leases")
      world.bank = async () => ({ accounts: [{ ...account, balanceMinor: 200 }] })
      retry = await deliveryAction(message, 2)
      if (outcome === "failure") throw new Error("Lost snapshot write response")
    }
    const late = await deliveryAction(message, 1)
    const status = sqlite.prepare("SELECT status FROM connection").get().status
    assert.deepEqual(retry, ["ack"])
    assert.equal(sqlite.prepare("SELECT balance_minor FROM financial_account WHERE connection_id = 'c1'").get().balance_minor, 200)
    assert.deepEqual({ status, runs: runs(), late }, { status: "active", runs: [{ id: message.runId, status: "succeeded" }], late: [900] })
  })
}

for (const table of [null, "financial_account", "balance_snapshot"]) {
  test(`lease loss ${table ? `after updating ${table}` : "before the batch reaches D1"} preserves both accounts and their latest snapshots`, async () => {
    const accounts = (amount) => ["a", "b"].map((externalId, index) => ({
      externalId, name: externalId, kind: "checking", currency: "EUR", balanceMinor: amount + index,
    }))
    world.bank = async () => ({ accounts: accounts(10) })
    await dispatchSync("c1", "manual")
    await deliver()
    world.bank = async () => ({ accounts: accounts(100) })
    await dispatchSync("c1", "manual")
    const [message] = world.messages
    let retry
    // A retry can take over in transit or just after D1 commits the two statements.
    if (table) sqlite.exec(`CREATE TEMP TRIGGER lose_lease AFTER UPDATE ON ${table} BEGIN DELETE FROM vitehub_leases; END`)
    const hook = table ? "afterBatch" : "beforeBatch"
    world[hook] = async () => {
      world[hook] = undefined
      if (table) sqlite.exec("DROP TRIGGER lose_lease")
      else sqlite.exec("DELETE FROM vitehub_leases")
      assert.equal(sqlite.prepare("SELECT count(*) AS n FROM vitehub_leases").get().n, 0)
      world.bank = async () => ({ accounts: accounts(200) })
      retry = await deliveryAction(message, 2)
    }
    const late = await deliveryAction(message, 1)
    assert.deepEqual(retry, ["ack"])
    assert.deepEqual(late, [900])
    const balances = sqlite.prepare(`
      SELECT a.balance_minor, s.balance_minor FROM financial_account a
      JOIN balance_snapshot s ON s.account_id = a.id WHERE a.connection_id = 'c1' ORDER BY a.external_id
    `)
    balances.setReturnArrays(true)
    assert.deepEqual(balances.all(), [[200, 200], [201, 201]])
  })
}

test("a queued account keeps payment details, timestamps and sharing defaults", async () => {
  const paymentBalance = { availableMinor: 125, pendingMinor: 50 }
  world.bank = async () => ({ accounts: [{ externalId: "eur", name: "EUR", kind: "checking", currency: "EUR", balanceMinor: 175, paymentBalance }] })
  await dispatchSync("c1", "manual")
  await deliver()
  const row = sqlite.prepare("SELECT * FROM financial_account WHERE connection_id = 'c1'").get()
  assert.deepEqual(JSON.parse(row.payment_balance), paymentBalance)
  assert.ok(row.balance_updated_at > 0 && row.created_at > 0)
  assert.equal(row.household_permission, "edit")
  assert.equal(row.include_in_net_worth, 1)
})

for (const stage of ["account creation", "holdings replacement"]) {
  test(`delayed ${stage} cannot restore an account or assets omitted by the retry`, async () => {
    const asset = (symbol) => ({ symbol, quantity: 1, quote: { currency: "EUR", price: 2, value: 2 } })
    const account = { externalId: "wallet", name: "Wallet", kind: "crypto", currency: "EUR" }
    const staking = (validator) => ({
      asset: { chain: "nimiq", symbol: "NIM", decimals: 5 }, validatorListed: true, notes: [],
      from: "2026-01-01", to: "2026-02-01",
      position: { validator, liquid: 0n, active: 10n, inactive: 0n, retired: 0n, observedAt: "2026-02-01" },
      events: Array.from({ length: 14 }, (_, i) => ({
        id: `${validator}-${i}`, at: "2026-01-02", kind: "reward_paid", atoms: 1n, counterparty: validator, evidence: "tx",
      })),
    })
    world.bank = async () => ({ accounts: [{ ...account, staking: staking("old"), holdings: Array.from({ length: 13 }, (_, i) => asset(`OLD${i}`)) }] })
    await dispatchSync("c1", "manual")
    const [message] = world.messages
    const creating = stage === "account creation"
    const hook = creating ? "beforeAccountInsert" : "beforeBatch"
    let retry
    world[hook] = async () => {
      world[hook] = undefined
      sqlite.exec("DELETE FROM vitehub_leases")
      world.bank = async () => ({ accounts: creating ? [] : [{ ...account, staking: staking("new"), holdings: [asset("NEW")] }] })
      retry = await deliveryAction(message, 2)
    }
    const late = await deliveryAction(message, 1)
    assert.deepEqual(retry, ["ack"])
    assert.deepEqual(late, [900])
    const rows = sqlite.prepare(`
      SELECT a.external_id, h.symbol FROM financial_account a LEFT JOIN holding h ON h.account_id = a.id
      WHERE a.connection_id = 'c1' ORDER BY h.symbol
    `)
    rows.setReturnArrays(true)
    assert.deepEqual(rows.all(), creating ? [] : [["wallet", "NEW"]])
    if (!creating) {
      assert.equal(sqlite.prepare("SELECT validator FROM staking_position").get().validator, "new")
      assert.equal(sqlite.prepare("SELECT count(*) AS n FROM staking_event WHERE counterparty = 'new'").get().n, 14)
    }
  })
}

function startBankBookingTest(t) {
  sqlite.exec("DELETE FROM financial_account; UPDATE connection SET provider = 'enable_banking'")
  t.after(() => sqlite.exec("DELETE FROM financial_account WHERE connection_id = 'c1'"))
}

test("bank sync applies a revised booking to the same transaction", async (t) => {
  startBankBookingTest(t)
  const account = { externalId: "card", name: "Card", kind: "credit", currency: "EUR" }
  const movement = { externalId: "shop-1", description: "Shop" }
  let booking = { date: "2026-06-02", amountMinor: -693, currency: "EUR" }
  world.bank = async () => ({ accounts: [{ ...account, transactions: [{ ...movement, ...booking }] }] })
  const sync = () => inlineSync("c1", "manual")
  const read = () => sqlite.prepare(`SELECT id, date, amount_minor, currency, note, hidden FROM "transaction"`).all().map(row => ({ ...row }))

  await sync()
  const [{ id }] = read()
  sqlite.prepare(`UPDATE "transaction" SET note = 'keep this', hidden = 1 WHERE id = ?`).run(id)
  booking = { date: "2026-06-03", amountMinor: -719, currency: "JPY" }
  await sync()
  await sync()
  const corrected = { id, date: booking.date, amount_minor: booking.amountMinor, currency: booking.currency, note: "keep this", hidden: 1 }
  assert.deepEqual(read(), [corrected])

  sqlite.prepare("INSERT INTO transaction_split (transaction_id, position, amount_minor) VALUES (?, 0, -500), (?, 1, -219)").run(id, id)
  booking = { ...booking, amountMinor: -750 }
  await sync()
  assert.deepEqual(read(), [corrected])
})

test("a split validated before a bank revision cannot use the old amount", async (t) => {
  startBankBookingTest(t)
  const account = { externalId: "card", name: "Card", kind: "credit", currency: "EUR" }
  let amountMinor = -693
  world.bank = async () => ({ accounts: [{ ...account, transactions: [{
    externalId: "shop-1", date: "2026-06-02", amountMinor, currency: "EUR", description: "Shop",
  }] }] })
  await inlineSync("c1", "manual")
  const { id } = sqlite.prepare(`SELECT id FROM "transaction"`).get()

  world.beforeBatch = async () => {
    world.beforeBatch = undefined
    amountMinor = -719
    await inlineSync("c1", "manual")
  }
  try {
    await assert.rejects(updateTransaction({ userId: "u1", householdId: "hh", via: "browser" }, id, {
      splits: [{ categoryId: null, amountMinor: -500 }, { categoryId: null, amountMinor: -193 }],
    }), { status: 409, data: { code: "transactionUndoConflict" } })
    assert.equal(sqlite.prepare(`SELECT amount_minor FROM "transaction" WHERE id = ?`).get(id).amount_minor, -719)
    assert.equal(sqlite.prepare("SELECT 1 FROM transaction_review WHERE transaction_id = ?").get(id), undefined)
    assert.equal(sqlite.prepare("SELECT 1 FROM transaction_split WHERE transaction_id = ?").get(id), undefined)
  } finally {
    world.beforeBatch = undefined
  }
})

const bookingMember = { userId: "u1", householdId: "hh", via: "browser" }

async function bankRefundFixture(t) {
  startBankBookingTest(t)
  sqlite.exec("INSERT OR IGNORE INTO category (id, household_id, name, kind) VALUES ('shopping', 'hh', 'Shopping', 'expense')")
  const account = { externalId: "card", name: "Card", kind: "credit", currency: "EUR" }
  const expense = { externalId: "expense", date: "2026-06-02", amountMinor: -300, currency: "EUR", description: "Shop" }
  const refund = { externalId: "refund", date: "2026-06-03", amountMinor: 250, currency: "EUR", description: "Refund from Shop" }
  world.bank = async () => ({ accounts: [{ ...account, transactions: [expense, refund] }] })
  const sync = () => inlineSync("c1", "manual")
  await sync()
  sqlite.exec(`UPDATE "transaction" SET category_id = 'shopping' WHERE external_id = 'expense'`)
  const bookings = () => sqlite.prepare(`SELECT external_id, id, amount_minor FROM "transaction" ORDER BY external_id`).all()
  const [original, repayment] = bookings()
  return { expense, refund, original, repayment, bookings, sync }
}

test("bank revisions leave both sides of a linked refund consistent", async (t) => {
  const { expense, refund, original, repayment, bookings, sync } = await bankRefundFixture(t)
  await updateTransaction(bookingMember, repayment.id, { reimbursementOf: original.id })

  expense.amountMinor = -200
  refund.amountMinor = 350
  await sync()
  assert.deepEqual(bookings().map(row => row.amount_minor), [-300, 250])
})

for (const side of ["expense", "refund"]) {
  test(`linking a refund checks whether the ${side} changed before save`, async (t) => {
    const { expense, refund, original, repayment, sync } = await bankRefundFixture(t)
    world.beforeBatch = async () => {
      world.beforeBatch = undefined
      if (side === "expense") expense.amountMinor = -200
      else refund.amountMinor = 350
      await sync()
    }
    try {
      await assert.rejects(updateTransaction(bookingMember, repayment.id, {
        reimbursementOf: original.id, note: "Keep it together",
      }), { status: 409, data: { code: "transactionUndoConflict" } })
      assert.equal(sqlite.prepare("SELECT count(*) n FROM transaction_review").get().n, 0)
      assert.equal(sqlite.prepare(`SELECT note FROM "transaction" WHERE id = ?`).get(repayment.id).note, null)
      assert.equal(sqlite.prepare("SELECT count(*) n FROM transaction_activity").get().n, 0)
    } finally {
      world.beforeBatch = undefined
    }
  })
}

async function bankTransferFixture(t) {
  startBankBookingTest(t)
  const date = new Date().toISOString().slice(0, 10)
  const out = { externalId: "out", date, amountMinor: -300, currency: "EUR", description: "Transfer to my savings" }
  const into = { externalId: "in", date, amountMinor: 300, currency: "EUR", description: "Deposit" }
  world.bank = async () => ({ accounts: [out, into].map((row, i) => ({
    externalId: `account-${i}`, name: `Account ${i}`, kind: "checking", currency: "EUR", transactions: [row],
  })) })
  await inlineSync("c1", "manual")
  const read = () => sqlite.prepare(`SELECT external_id, amount_minor, transfer_id FROM "transaction" ORDER BY external_id`).all()
  return { out, read }
}

test("a bank revision keeps an already paired transfer balanced", async (t) => {
  const { out, read } = await bankTransferFixture(t)
  const original = read()
  assert.ok(original[0].transfer_id)
  assert.equal(original[0].transfer_id, original[1].transfer_id)

  out.amountMinor = -450
  await inlineSync("c1", "manual")
  assert.deepEqual(read(), original)
})

test("both transfer bookings must still match when the pair is saved", async (t) => {
  const { read } = await bankTransferFixture(t)
  sqlite.exec(`UPDATE "transaction" SET transfer_id = NULL`)
  world.beforeBatch = () => {
    world.beforeBatch = undefined
    sqlite.exec(`UPDATE "transaction" SET amount_minor = -450 WHERE external_id = 'out'`)
  }
  try {
    await detectTransfers("hh")
    assert.deepEqual(read().map(row => [row.amount_minor, row.transfer_id]), [[300, null], [-450, null]])
  } finally {
    world.beforeBatch = undefined
  }
})

for (const stage of ["insert", "update"]) {
  test(`delayed transaction ${stage} cannot change the retry's settled payments`, async () => {
    sqlite.exec("UPDATE connection SET provider = 'stripe'")
    const account = { externalId: "eur", name: "Stripe", kind: "checking", currency: "EUR", balanceMinor: 970 }
    const response = (sourceId) => async () => {
      // Cross the 80-row batch boundary. Only the delayed insert has unrelated keys.
      const transactions = Array.from({ length: 81 }, (_, i) => ({
        externalId: `txn_${i}`, dedupeKey: `${stage === "insert" && sourceId === "old" ? "obsolete" : "stripe"}:${i}`,
        date: "2026-02-01", amountMinor: 970, description: "Stripe charge", currency: "EUR",
        payment: {
          grossMinor: 1000, feeMinor: 30, netMinor: 970, status: sourceId === "new" ? "available" : "pending",
          availableOn: "2026-02-03T00:00:00.000Z", type: "charge", reportingCategory: "charge", sourceId,
        },
      }))
      return { accounts: [{ ...account, transactions }] }
    }
    if (stage === "update") {
      world.bank = response(null)
      await dispatchSync("c1", "manual")
      await deliver()
      sqlite.exec(`UPDATE "transaction" SET hidden = 1, excluded = 1, note = 'mine'
        WHERE account_id IN (SELECT id FROM financial_account WHERE connection_id = 'c1')`)
    }
    world.bank = response("old")
    await dispatchSync("c1", "manual")
    const [message] = world.messages
    let retry
    world.beforeBatch = async (sql) => {
      if (!sql.startsWith(stage === "insert" ? 'insert into "transaction"' : 'update "transaction"')) return
      world.beforeBatch = undefined
      sqlite.exec("DELETE FROM vitehub_leases")
      world.bank = response("new")
      retry = await deliveryAction(message, 2)
    }
    const late = await deliveryAction(message, 1)
    assert.deepEqual(retry, ["ack"])
    assert.deepEqual(late, [900])
    const rows = sqlite.prepare(`
      SELECT t.status, t.payment, t.hidden, t.excluded, t.note FROM "transaction" t
      JOIN financial_account a ON a.id = t.account_id WHERE a.connection_id = 'c1'
    `).all()
    assert.equal(rows.length, 81)
    for (const row of rows) {
      assert.equal(row.status, "booked")
      assert.equal(JSON.parse(row.payment).sourceId, "new")
      if (stage === "update") assert.deepEqual([row.hidden, row.excluded, row.note], [1, 1, "mine"])
    }
  })
}

const categoryAccount = (count, description = "Lunch") => ({
  externalId: "cash", name: "Cash", kind: "checking", currency: "EUR", balanceMinor: 100,
  transactions: Array.from({ length: count }, (_, i) => ({
    date: new Date().toISOString().slice(0, 10), amountMinor: -100, description, currency: "EUR", dedupeKey: `meal-${i}`,
  })),
})
const categoryRows = `FROM "transaction" WHERE account_id IN (SELECT id FROM financial_account WHERE connection_id = 'c1')`
const answers = (state, choice, confidence) => [null, Object.fromEntries(state.transactions.flatMap((_, i) => [
  [`category_${i}`, { choice, confidence }], [`fits_${i}`, { chance: 1 }],
]))]

test("delayed transfer detection cannot overwrite a category chosen during the retry", async () => {
  sqlite.exec("INSERT INTO category (id, household_id, name) VALUES ('manual', 'hh', 'Manual')")
  const deposit = categoryAccount(1)
  deposit.externalId = "savings"
  deposit.transactions[0].amountMinor = 100
  world.bank = async () => ({ accounts: [categoryAccount(91, "Top-up from card"), deposit] })
  await dispatchSync("c1", "manual")
  const [message] = world.messages
  let retry
  world.beforeBatch = async (sql) => {
    if (!sql.startsWith('update "transaction"')) return
    world.beforeBatch = undefined
    sqlite.exec("DELETE FROM vitehub_leases")
    world.bank = async () => ({ accounts: [] })
    retry = await deliveryAction(message, 2)
    sqlite.exec(`UPDATE "transaction" SET category_id = 'manual', category_source = 'manual', category_locked = 1
      WHERE id IN (SELECT id ${categoryRows})`)
  }
  const late = await deliveryAction(message, 1)
  assert.deepEqual(retry, ["ack"])
  assert.deepEqual(late, [900])
  assert.equal(sqlite.prepare(`SELECT count(*) n ${categoryRows} AND category_id = 'manual' AND transfer_id IS NULL`).get().n, 92)
})

test("a sync after the daily check looks for transfers only near the days it fetched, and a retry pairs what a crashed attempt saved", async () => {
  const dayAgo = (days) => new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10)
  const row = (dedupeKey, days, amountMinor, description) => ({ dedupeKey, date: dayAgo(days), amountMinor, currency: "EUR", description })
  const account = (externalId, transactions) => ({ externalId, name: externalId, kind: "checking", currency: "EUR", balanceMinor: 0, transactions })
  const paired = () => sqlite.prepare(`SELECT t.dedupe_key k FROM "transaction" t JOIN financial_account a ON a.id = t.account_id
    WHERE a.connection_id = 'c1' AND t.transfer_id IS NOT NULL ORDER BY 1`).all().map(({ k }) => k)
  const history = Array.from({ length: 200 }, (_, i) => row(`old-${i}`, 60 + i, -100 - i, "Shop"))
  const deposit = row("in", 9, 5000, "Deposit")
  world.bank = async () => ({ accounts: [account("savings", [...history, deposit])] })
  await inlineSync("c1", "schedule")

  // The worker dies right after saving the payment, before it looks for transfers.
  world.bank = async () => ({ accounts: [account("current", [row("out", 6, -5000, "Transfer to my savings")])] })
  await dispatchSync("c1", "schedule", true)
  const [message] = world.messages
  world.afterBatch = async () => {
    if (!sqlite.prepare(`SELECT 1 FROM "transaction" WHERE dedupe_key = 'out'`).get()) return
    world.afterBatch = undefined
    sqlite.exec("UPDATE vitehub_leases SET expires_at = 0")
    throw new Error("Worker crashed")
  }
  await deliveryAction(message, 1)
  assert.equal(sqlite.prepare(`SELECT count(*) n FROM "transaction" WHERE dedupe_key = 'out'`).get().n, 1)
  assert.deepEqual(paired(), [])

  world.transferRows = 0
  sqlite.exec("DELETE FROM vitehub_leases")
  assert.deepEqual(await deliveryAction(message, 2), ["ack"])
  assert.deepEqual(paired(), ["in", "out"])
  // Two rows, read again with more days because the deposit is older than anything this sync fetched.
  assert.ok(world.transferRows <= 4, `older months stay unread, got ${world.transferRows} rows`)
})

for (const [trigger, swept, dropped, pairs] of [
  ["manual", false, 0, true],
  ["schedule", false, 0, true],
  ["schedule", true, 0, false],
  ["schedule", true, 1, true],
]) {
  test(`a ${trigger} sync ${swept ? "after" : "without"} the daily check${dropped ? " whose first look is dropped" : ""} ${pairs ? "pairs" : "leaves"} an older transfer`, async () => {
    const date = (days) => new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10)
    const account = (transactions) => ({ externalId: "a", name: "A", kind: "checking", currency: "EUR", balanceMinor: 0, transactions })
    world.bank = async () => ({ accounts: [account([])] })
    await inlineSync("c1", "schedule")
    // What a failed check or an edit leaves behind: two older rows that could pair and don't.
    sqlite.exec(`INSERT INTO financial_account (id, household_id, owner_id, name, kind, currency) VALUES ('other-${trigger}', 'hh', 'u1', 'Other', 'savings', 'EUR') ON CONFLICT DO NOTHING;
      DELETE FROM "transaction" WHERE id IN ('older-out', 'older-in');
      INSERT INTO "transaction" (id, household_id, account_id, dedupe_key, date, amount_minor, currency, description)
      SELECT 'older-out', 'hh', id, 'older-out', '${date(90)}', -7000, 'EUR', 'Transfer to my savings' FROM financial_account WHERE connection_id = 'c1'
      UNION ALL SELECT 'older-in', 'hh', 'other-${trigger}', 'older-in', '${date(89)}', 7000, 'EUR', 'Deposit'`)
    // The bank brings nothing at all, except where the short look has to happen to be dropped.
    if (dropped) world.bank = async () => ({ accounts: [account([{ dedupeKey: "coffee", date: date(1), amountMinor: -300, currency: "EUR", description: "Coffee" }])] })
    world.dropTransferReads = dropped
    await inlineSync("c1", trigger, swept)
    const paired = sqlite.prepare(`SELECT count(DISTINCT transfer_id) n FROM "transaction" WHERE id IN ('older-out', 'older-in')`).get().n
    assert.equal(paired, pairs ? 1 : 0)
  })
}

for (const [sure, count] of [[true, 101], [false, 101], [true, 60], [false, 60]]) {
  test(`a delayed AI ${sure ? "category" : "guess"} preserves the retry's ${count} answers and stops asking`, async () => {
    sqlite.exec("INSERT OR IGNORE INTO category (id, household_id, name) VALUES ('food', 'hh', 'Food'), ('travel', 'hh', 'Travel')")
    world.bank = async () => ({ accounts: [categoryAccount(count)] })
    const started = Promise.withResolvers()
    const resume = Promise.withResolvers()
    let calls = 0
    world.route = { source: "server", gateway: { async ask(state) {
      if (++calls === 3) started.resolve()
      await resume.promise
      return answers(state, "Travel", sure ? 1 : 0)
    } } }
    await dispatchSync("c1", "manual")
    const [message] = world.messages
    const late = deliveryAction(message, 1)
    await Promise.race([started.promise, late])
    assert.equal(calls, 3)
    sqlite.exec("DELETE FROM vitehub_leases")
    world.route = { source: "server", gateway: { ask: async state => answers(state, "Food", sure ? 0 : 1) } }
    const retry = await deliveryAction(message, 2)
    resume.resolve()
    assert.deepEqual(await late, [900])
    assert.deepEqual(retry, ["ack"])
    const match = sure ? "category_id IS NULL AND ai_guess_id = 'food'" : "category_id = 'food' AND ai_guess_id IS NULL"
    const kept = sqlite.prepare(`SELECT count(*) n ${categoryRows} AND ${match}`).get().n
    assert.deepEqual({ calls, kept }, { calls: 3, kept: count })
  })
}

const dayAgo = (days) => new Date(Date.now() - days * 86400000).toISOString().slice(0, 10)

async function retryBeforeWrite(matches, takeover) {
  await dispatchSync("c1", "manual")
  const [message] = world.messages
  let retry
  world.beforeBatch = async (sql) => {
    if (!matches(sql)) return
    world.beforeBatch = undefined
    sqlite.exec("DELETE FROM vitehub_leases")
    takeover()
    retry = await deliveryAction(message, 2)
  }
  const late = await deliveryAction(message, 1)
  assert.deepEqual(retry, ["ack"])
  assert.deepEqual(late, [900])
}

test("delayed recurring detection cannot restore hidden series or undo the retry's changes", async () => {
  const account = categoryAccount(0)
  for (const name of ["alpha", "bravo", "charlie", "delta", "echo", "foxtrot", "golf", "hotel", "india", "juliet"])
    for (let i = 0; i < 4; i++) account.transactions.push({
      description: name, amountMinor: -100, currency: "EUR", date: dayAgo(2 + 30 * i), dedupeKey: `${name}-${i}`,
    })
  world.bank = async () => ({ accounts: [account] })
  await dispatchSync("c1", "manual")
  await deliver()
  const scope = "account_id IN (SELECT id FROM financial_account WHERE connection_id = 'c1')"
  const series = sqlite.prepare(`SELECT key, amount_minor, next_date, status FROM recurring WHERE ${scope} ORDER BY key`)
  assert.equal(series.all().length, 10)
  // Queue an update, a removal, a confirmed date advance and seven inserts in the same batch.
  sqlite.exec(`
    DELETE FROM recurring WHERE ${scope} AND key > 'out:charlie';
    UPDATE recurring SET status = 'confirmed', next_date = '2020-01-01' WHERE ${scope} AND key = 'out:charlie';
    UPDATE "transaction" SET excluded = 1 WHERE ${scope} AND description IN ('bravo', 'charlie')
  `)
  await retryBeforeWrite(sql => sql.startsWith('update "recurring"'), () => {
    sqlite.exec(`UPDATE "transaction" SET excluded = 0, hidden = description > 'charlie', amount_minor = -200,
      date = date(date, '-1 day') WHERE ${scope}`)
  })
  const rows = series.all()
  assert.deepEqual(rows.map(row => row.key), ["out:alpha", "out:bravo", "out:charlie"])
  assert.deepEqual(rows.map(row => row.amount_minor), [-200, -200, -200])
  assert.equal(rows[2].status, "confirmed")
  assert.equal(rows[2].next_date, rows[0].next_date)
})

for (const kind of ["bank", "broker", "wallet"]) {
  test(`delayed ${kind} backfill cannot fill missing days after a retry takes over`, async () => {
    const account = categoryAccount(0)
    if (kind === "bank") {
      account.transactions.push({ date: dayAgo(30), amountMinor: -100, description: "Lunch", currency: "EUR", dedupeKey: "meal" })
    } else {
      account.holdings = []
      if (kind === "broker") account.dailyValues = Array.from({ length: 31 }, (_, i) => ({ date: dayAgo(i + 1), value: 10, currency: "EUR" }))
      else account.coinHistory = { since: dayAgo(31), changes: [] }
    }
    world.bank = async () => ({ accounts: [account] })
    await retryBeforeWrite(sql => sql.startsWith('insert into "balance_snapshot"'), () => {
      world.bank = async () => ({ accounts: [] })
    })
    const history = sqlite.prepare(`SELECT count(*) n FROM balance_snapshot s JOIN financial_account a ON a.id = s.account_id
      WHERE a.connection_id = 'c1' AND s.date < ?`)
    assert.equal(history.get(dayAgo(0)).n, 0)
    // A fresh initial sync can still fill both chunks.
    sqlite.exec("UPDATE connection SET last_synced_at = NULL WHERE id = 'c1'")
    world.bank = async () => ({ accounts: [account] })
    await dispatchSync("c1", "manual")
    await deliver(world.messages.at(-1))
    assert.equal(history.get(dayAgo(0)).n, 31)
  })
}

test("a failed snapshot rolls back the balance in the same request", async () => {
  const account = { externalId: "a", name: "Cash", kind: "checking", currency: "EUR", balanceMinor: 100 }
  world.bank = async () => ({ accounts: [account] })
  await dispatchSync("c1", "manual")
  await deliver()
  world.bank = async () => ({ accounts: [{ ...account, balanceMinor: 200 }] })
  await dispatchSync("c1", "manual")
  sqlite.exec("CREATE TEMP TRIGGER fail_snapshot BEFORE INSERT ON balance_snapshot BEGIN SELECT RAISE(ABORT, 'snapshot failed'); END")
  const action = await deliveryAction(world.messages[0], 1)
  sqlite.exec("DROP TRIGGER fail_snapshot")
  assert.deepEqual(action, [300])
  assert.equal(sqlite.prepare("SELECT balance_minor FROM financial_account WHERE connection_id = 'c1'").get().balance_minor, 100)
})

for (const state of ["running", "succeeded"]) {
  test(`a failure delayed after its last lease lookup cannot overwrite a ${state} redelivery`, async (t) => {
    await dispatchSync("c1", "manual")
    const [message] = world.messages
    world.bank = async () => { throw new Error("Old failure") }
    const get = world.leases.get.bind(world.leases)
    const started = Promise.withResolvers()
    const bank = Promise.withResolvers()
    let retry
    const lookup = t.mock.method(world.leases, "get", async (key) => {
      const result = await get(key)
      lookup.mock.restore()
      sqlite.exec("DROP TABLE vitehub_leases")
      world.bank = () => {
        started.resolve()
        return bank.promise
      }
      retry = deliveryAction(message, 2)
      await started.promise
      if (state === "succeeded") {
        bank.resolve({ accounts: [] })
        await retry
      }
      return result
    })
    await deliveryAction(message, 1)
    const during = runs()
    bank.resolve({ accounts: [] })
    assert.deepEqual(await retry, ["ack"])
    assert.deepEqual(during, [{ id: message.runId, status: state }])
    assert.deepEqual(runs(), [{ id: message.runId, status: "succeeded" }])
    assert.equal(sqlite.prepare("SELECT status FROM connection").get().status, "active")
  })
}

test("losing the success write response does not repeat the bank call", async () => {
  let calls = 0
  world.bank = async () => { calls++; return { accounts: [] } }
  await dispatchSync("c1", "manual")
  const [message] = world.messages
  world.afterBatch = () => {
    world.afterBatch = undefined
    throw new Error("Lost commit response")
  }
  assert.deepEqual(await deliveryAction(message, 1), [300])
  assert.deepEqual(await deliveryAction(message, 2), ["ack"])
  assert.equal(calls, 1)
  assert.deepEqual(runs(), [{ id: message.runId, status: "succeeded" }])
  assert.equal(sqlite.prepare("SELECT status FROM connection").get().status, "active")
})

test("a lease database outage during the bank call leaves the run available for retry", async () => {
  await dispatchSync("c1", "manual")
  const [message] = world.messages
  world.bank = async () => {
    world.offline = true
    return { accounts: [] }
  }
  const action = await deliveryAction(message, 1)
  world.offline = false
  const pending = runs()
  advanceLeaseClock(901)
  world.bank = async () => ({ accounts: [] })
  assert.deepEqual(await deliveryAction(message, 2), ["ack"])
  assert.deepEqual({ action, pending }, { action: [900], pending: [{ id: message.runId, status: "running" }] })
  assert.deepEqual(runs(), [{ id: message.runId, status: "succeeded" }])
})

test("a crashed worker's delivery retries while its lease lives and resumes after expiry", async () => {
  await dispatchSync("c1", "manual")
  const [message] = world.messages
  const [error] = await world.leases.acquire("sync:c1", { owner: message.runId, ttl: 900 })
  assert.ifError(error)
  const early = await deliveryAction(message, 2)
  advanceLeaseClock(901)
  assert.deepEqual(await deliveryAction(message, 3), ["ack"])
  assert.deepEqual(runs(), [{ id: message.runId, status: "succeeded" }])
  assert.deepEqual(early, [900])
})

test("the holder can release between a refused acquisition and the owner lookup", async (t) => {
  await dispatchSync("c1", "manual")
  const [message] = world.messages
  const [, lease] = await world.leases.acquire("sync:c1", { owner: message.runId, ttl: 900 })
  const get = world.leases.get.bind(world.leases)
  t.mock.method(world.leases, "get", async (key) => {
    await lease.release()
    return get(key)
  })
  assert.deepEqual(await deliveryAction(message, 2), [900])
  assert.deepEqual(await deliveryAction(message, 3), ["ack"])
  assert.deepEqual(runs(), [{ id: message.runId, status: "succeeded" }])
})

test("a stalled retry resumes its own row after two failures and never repeats success", async () => {
  await dispatchSync("c1", "manual")
  const [message] = world.messages
  world.bank = async () => { throw new Error("The bank is down.") }
  assert.deepEqual(await deliveryAction(message, 1), [300])
  assert.deepEqual(await deliveryAction(message, 2), [300])
  const id = message.runId + ":retry:retry"
  sqlite.prepare("INSERT INTO sync_run (id, connection_id, trigger, status) VALUES (?, 'c1', 'manual', 'running')").run(id)
  let calls = 0
  world.bank = async () => { calls++; return { accounts: [] } }
  assert.deepEqual(await deliveryAction(message, 3), ["ack"])
  assert.deepEqual(await deliveryAction(message, 4), ["ack"])
  assert.equal(calls, 1)
  assert.deepEqual(runs().map(row => row.status), ["failed", "failed", "succeeded"])
  assert.equal(runs().at(-1).id, id)
})

for (const trigger of ["manual", "schedule"]) {
  test(`late cleanup cannot erase a redelivered ${trigger} sync between account writes`, async (t) => {
    await dispatchSync("c1", trigger)
    const [message] = world.messages
    const [, other] = await world.leases.acquire("sync:c1", { owner: "other", ttl: 900 })
    const account = { externalId: "a", name: "Cash", kind: "checking", currency: "EUR", balanceMinor: 100 }
    let calls = 0
    world.bank = async () => {
      calls++
      return { accounts: [account, { ...account, externalId: "b", name: "Private", error: "Bank detail" },
        { ...account, externalId: "c", balanceMinor: 300 }] }
    }
    const written = Promise.withResolvers()
    const resume = Promise.withResolvers()
    world.afterSnapshot = () => {
      world.afterSnapshot = undefined
      written.resolve()
      return resume.promise
    }
    // The lookup observed another request, but its response arrives after that holder
    // released and a second copy of this message started saving the accounts.
    let active
    const get = world.leases.get.bind(world.leases)
    const lookup = t.mock.method(world.leases, "get", async (key) => {
      const holder = await get(key)
      lookup.mock.restore()
      await other.release()
      active = deliveryAction(message, 2)
      await written.promise
      return holder
    })
    const cleanup = await deliveryAction(message, 1)
    const during = runs()
    resume.resolve()
    const finished = await active
    const repeat = await deliveryAction(message, 3)
    const balances = sqlite.prepare("SELECT balance_minor FROM financial_account WHERE connection_id = 'c1' ORDER BY external_id").all()
    const warning = sqlite.prepare("SELECT last_error FROM connection").get().last_error
    assert.deepEqual({ calls, cleanup, finished, repeat, balances: balances.map(row => row.balance_minor), warning },
      { calls: 1, cleanup: ["ack"], finished: ["ack"], repeat: ["ack"], balances: [100, 300], warning: "providerPartial" })
    assert.deepEqual(during, [{ id: message.runId, status: "running" }])
    assert.deepEqual(runs(), [{ id: message.runId, status: "succeeded" }])
    assert.match(sqlite.prepare("SELECT error FROM sync_run").get().error, /Private: Bank detail/)
  })
}

test("a click discarded during another sync stays discarded on redelivery", async () => {
  await dispatchSync("c1", "manual")
  const [message] = world.messages
  const [, lease] = await world.leases.acquire("sync:c1", { owner: "other", ttl: 900 })
  await deliver()
  await lease.release()
  await deliver(message)
  assert.deepEqual(runs(), [])
})

test("a revoked connection drops a stalled retry and keeps its failure history", async () => {
  await dispatchSync("c1", "manual")
  const [message] = world.messages
  world.bank = async () => { throw new Error("The bank is down.") }
  assert.deepEqual(await deliveryAction(message, 1), [300])
  sqlite.prepare("INSERT INTO sync_run (id, connection_id, trigger, status) VALUES (?, 'c1', 'manual', 'running')").run(message.runId + ":retry")
  sqlite.exec("UPDATE connection SET status = 'revoked'")
  assert.deepEqual(await deliveryAction(message, 3), ["ack"])
  assert.deepEqual(runs(), [{ id: message.runId, status: "failed" }])
})

async function stalledRetry(change, result) {
  world.bank = async () => { throw new Error("Temporary outage") }
  await dispatchSync("c1", "manual")
  const [message] = world.messages
  assert.deepEqual(await deliveryAction(message, 1), [300])
  const started = Promise.withResolvers()
  const provider = Promise.withResolvers()
  world.bank = () => {
    started.resolve()
    return provider.promise
  }
  const retry = deliveryAction(message, 2)
  await started.promise
  await change()
  if (result instanceof Error) provider.reject(result)
  else provider.resolve(result)
  return retry
}

for (const change of ["disconnect", "relink", "relink with late failure", "revoke"]) {
  test(`stalled retry ignores a provider response after ${change}`, async () => {
    const disconnected = change === "disconnect"
    const revoked = change === "revoke"
    const account = { externalId: "old", name: "Old", kind: "checking", currency: "EUR", balanceMinor: 500 }
    const action = await stalledRetry(() => {
      if (disconnected) sqlite.exec("DELETE FROM connection WHERE id = 'c1'")
      else if (revoked) sqlite.exec("UPDATE connection SET status = 'revoked' WHERE id = 'c1'")
      else sqlite.exec("UPDATE connection SET credentials = 'replacement', status = 'active', last_error = NULL WHERE id = 'c1'")
    }, change.endsWith("failure") ? new Error("Old provider failed") : { accounts: [account] })
    const row = sqlite.prepare("SELECT status, last_synced_at FROM connection WHERE id = 'c1'").get()
    const accounts = sqlite.prepare("SELECT count(*) n FROM financial_account WHERE connection_id = 'c1'").get().n
    assert.deepEqual({ action, accounts, status: row?.status, synced: row?.last_synced_at, history: runs().map(run => run.status) }, {
      action: ["ack"], accounts: 0, status: disconnected ? undefined : revoked ? "revoked" : "active",
      synced: disconnected ? undefined : null, history: disconnected ? [] : ["failed"],
    })
  })
}

for (const stage of ["relink before insert", "relink before update", "disconnect before insert"]) {
  test(`a stalled retry cannot write after a ${stage}`, async () => {
    const account = { externalId: "cash", name: "Cash", kind: "checking", currency: "EUR", balanceMinor: 100 }
    const existing = stage.endsWith("update")
    const disconnected = stage.startsWith("disconnect")
    if (existing) {
      world.bank = async () => ({ accounts: [account] })
      await dispatchSync("c1", "manual")
      await deliver()
    }
    const action = await stalledRetry(() => {
      const hook = existing ? "beforeBatch" : "beforeAccountInsert"
      world[hook] = () => {
        world[hook] = undefined
        sqlite.exec(disconnected ? "DELETE FROM connection WHERE id = 'c1'" : "UPDATE connection SET credentials = 'replacement', status = 'active'")
      }
    }, { accounts: [{ ...account, balanceMinor: 900 }] })
    const balances = sqlite.prepare("SELECT balance_minor FROM financial_account WHERE connection_id = 'c1'").all().map(row => row.balance_minor)
    const snapshots = sqlite.prepare("SELECT balance_minor FROM balance_snapshot WHERE account_id IN (SELECT id FROM financial_account WHERE connection_id = 'c1')").all().map(row => row.balance_minor)
    const expected = existing ? [100] : []
    assert.deepEqual({ action, balances, snapshots, runs: runs().map(run => run.status) }, {
      action: ["ack"], balances: expected, snapshots: expected,
      runs: disconnected ? [] : existing ? ["succeeded", "failed"] : ["failed"],
    })
  })
}

test("a relink just before completion keeps the new credentials and drops the stale run", async () => {
  const action = await stalledRetry(() => {
    world.beforeBatch = () => {
      world.beforeBatch = undefined
      sqlite.exec("UPDATE connection SET credentials = 'replacement', status = 'active'")
    }
  }, { accounts: [], credentials: { sessionId: "old" } })
  assert.deepEqual(action, ["ack"])
  assert.equal(sqlite.prepare("SELECT credentials FROM connection").get().credentials, "replacement")
  assert.deepEqual(runs().map(run => run.status), ["failed"])
})

test("a manual delivery can migrate a raw bank session and rotate credentials", async () => {
  sqlite.exec("UPDATE connection SET provider = 'enable_banking', external_id = 'legacy', credentials = 'original'")
  world.bank = async () => ({ credentials: { sessionId: "fresh" }, accounts: [
    { externalId: "cash", name: "Cash", kind: "checking", currency: "EUR", balanceMinor: 100 },
  ] })
  await dispatchSync("c1", "manual")
  await deliver()
  const row = sqlite.prepare("SELECT external_id, credentials FROM connection").get()
  assert.deepEqual({ ...row }, { external_id: "sha256:digest", credentials: "sealed" })
  assert.equal(sqlite.prepare("SELECT balance_minor FROM financial_account WHERE connection_id = 'c1'").get().balance_minor, 100)
  assert.deepEqual(runs().map(run => run.status), ["succeeded"])
})

test("stalled retry skips a removed account and refreshes the surviving account", async () => {
  const account = { externalId: "removed", name: "Cash", kind: "checking", currency: "EUR", balanceMinor: 100 }
  const other = { ...account, externalId: "other" }
  world.bank = async () => ({ accounts: [account, other] })
  await dispatchSync("c1", "manual")
  await deliver()
  const action = await stalledRetry(() => {
    sqlite.exec("DELETE FROM financial_account WHERE connection_id = 'c1' AND external_id = 'removed'")
  }, { accounts: [account, { ...other, balanceMinor: 200 }] })
  assert.deepEqual(action, ["ack"])
  const balances = sqlite.prepare("SELECT external_id, balance_minor FROM financial_account WHERE connection_id = 'c1' ORDER BY external_id")
  balances.setReturnArrays(true)
  assert.deepEqual(balances.all(), [["other", 200]])
  world.bank = async () => ({ accounts: [account, other] })
  await dispatchSync("c1", "manual")
  await deliver(world.messages.at(-1))
  assert.deepEqual(balances.all(), [["other", 100], ["removed", 100]])
})

test("stalled retry cleanup leaves a new delivery using the replacement credentials running", async () => {
  const started = Promise.withResolvers()
  const provider = Promise.withResolvers()
  let next
  const late = await stalledRetry(async () => {
    sqlite.exec("UPDATE connection SET credentials = 'replacement', status = 'active'; DELETE FROM vitehub_leases")
    world.bank = () => {
      started.resolve()
      return provider.promise
    }
    next = deliveryAction(world.messages[0], 3)
    await started.promise
  }, { accounts: [] })
  const during = runs().map(run => run.status)
  provider.resolve({ accounts: [] })
  assert.deepEqual(await next, ["ack"])
  assert.deepEqual(late, ["ack"])
  assert.deepEqual(during, ["failed", "running"])
  assert.deepEqual(runs().map(run => run.status), ["failed", "succeeded"])
})

test("deleting a connection before a retry acknowledges it without fetching again", async () => {
  await dispatchSync("c1", "manual")
  const [message] = world.messages
  world.bank = async () => { throw new Error("The bank is down.") }
  assert.deepEqual(await deliveryAction(message, 1), [300])
  sqlite.exec("DELETE FROM connection")
  assert.deepEqual(await deliveryAction(message, 2), ["ack"])
  assert.deepEqual(runs(), [])
})

test("a message the Queue refuses leaves nothing syncing", async () => {
  world.sendError = new Error("Queue unavailable")
  await assert.rejects(dispatchSync("c1", "manual"), /Queue unavailable/)
  assert.deepEqual(runs(), [])
})

test("a queued sync with nothing to do leaves nothing syncing", async () => {
  await dispatchSync("c1", "manual")
  const [, lease] = await world.leases.acquire("sync:c1", { owner: "another-click", ttl: 900 })
  await deliver()
  assert.deepEqual(runs(), [])

  await lease.release()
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
  await assert.rejects(deliver(message), /The bank is down/)
  assert.equal(sqlite.prepare("SELECT status FROM connection").get().status, "error")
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

test("daily reminds only due owners, retries failed sends and skips the origin lookup when done", async () => {
  const scheduledAt = new Date("2026-12-27T05:00:00Z")
  const now = scheduledAt.getTime()
  const day = 86400000
  sqlite.exec(`
    DELETE FROM connection;
    INSERT INTO user (id, name, email, email_verified, created_at, updated_at) VALUES ('other', 'Other', 'other@example.com', 1, 0, 0);
    INSERT INTO connection (id, household_id, owner_id, provider, name, status, consent_expires_at, reminded_at) VALUES
      ('first', 'hh', 'u1', 'enable_banking', 'A', 'active', ${now + day}, NULL),
      ('due', 'hh', 'other', 'enable_banking', 'B', 'active', ${now + 7 * day}, ${now - 6 * day}),
      ('recent', 'hh', 'other', 'enable_banking', 'C', 'active', ${now + day}, ${now - 6 * day + 1});
  `)
  const recipients = []
  world.origins = 0
  world.send = async ({ to }) => {
    recipients.push(to)
    if (to === "ada@example.com" && world.origins === 1) throw new Error("offline")
  }
  assert.equal((await daily.handler({ scheduledAt })).failures, 1)
  assert.deepEqual(recipients.sort(), ["ada@example.com", "other@example.com"])
  recipients.length = 0
  assert.equal((await daily.handler({ scheduledAt })).failures, 0)
  assert.deepEqual(recipients, ["ada@example.com"])
  assert.equal((await daily.handler({ scheduledAt })).failures, 0)
  assert.equal(world.origins, 2)
  assert.equal(recipients.length, 1)
})

test("only a household whose daily transfer check worked gets short checks from its syncs", async () => {
  sqlite.exec(`
    INSERT INTO organization (id, name, slug, created_at) VALUES ('broken', 'Broken', 'broken', 0);
    INSERT INTO connection (id, household_id, owner_id, provider, name, status) VALUES ('c2', 'broken', 'u1', 'kraken', 'B', 'active');
  `)
  const run = async (sweep) => {
    Object.assign(world, { sweep, dispatched: [] })
    const { failures } = await daily.handler({ scheduledAt: new Date() })
    return { failures, dispatched: world.dispatched.sort() }
  }
  assert.deepEqual(await run(() => [{ householdId: "broken" }, { householdId: "hh" }]), { failures: 1, dispatched: [["c1", true], ["c2", false]] })
  // Households that can't be listed used to stop every sync of the day.
  assert.deepEqual(await run(() => { throw new Error("Database dropped") }), { failures: 1, dispatched: [["c1", false], ["c2", false]] })
  world.sweep = undefined
})

test("a concurrent note edit cannot restore a removed split after a correction", async (t) => {
  startBankBookingTest(t)
  const account = { externalId: "card", name: "Card", kind: "credit", currency: "EUR" }
  const movement = { externalId: "shop", date: "2026-06-02", amountMinor: -500, currency: "EUR", description: "Shop" }
  world.bank = async () => ({ accounts: [{ ...account, transactions: [movement] }] })
  await inlineSync("c1", "manual")
  const { id } = sqlite.prepare('SELECT id FROM "transaction"').get()
  await updateTransaction(bookingMember, id, { splits: [{ categoryId: null, amountMinor: -300 }, { categoryId: null, amountMinor: -200 }] })
  world.beforeBatch = async () => {
    world.beforeBatch = undefined
    await updateTransaction(bookingMember, id, { splits: null })
    movement.amountMinor = -600
    await inlineSync("c1", "manual")
  }
  try {
    await updateTransaction(bookingMember, id, { note: "Keep" })
    assert.equal(sqlite.prepare('SELECT amount_minor FROM "transaction" WHERE id = ?').get(id).amount_minor, -600)
    assert.equal(sqlite.prepare("SELECT 1 FROM transaction_split WHERE transaction_id = ?").get(id), undefined)
  } finally {
    world.beforeBatch = undefined
  }
})
