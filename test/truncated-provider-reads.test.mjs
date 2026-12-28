import assert from "node:assert/strict"
import { generateKeyPairSync } from "node:crypto"
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs"
import { registerHooks, stripTypeScriptTypes } from "node:module"
import { DatabaseSync } from "node:sqlite"
import test, { after } from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"
import { createSqlLeaseStore } from "vite-hub/runtime"

// The real Queue handler, sync, provider adapters, and packages. Only fetch, the platform, and the sealing are stand-ins.
const root = fileURLToPath(new URL("..", import.meta.url))
const { drizzle } = await import(pathToFileURL(realpathSync(`${root}/node_modules/drizzle-orm/d1.js`)).href)
const sqlite = new DatabaseSync(":memory:")
for (const entry of readdirSync(`${root}/server/databases/default/migrations`).sort()) {
  const path = `${root}/server/databases/default/migrations/${entry}/migration.sql`
  if (existsSync(path)) sqlite.exec(readFileSync(path, "utf8").replaceAll("--> statement-breakpoint", ""))
}
const all = (sql, bound) => ({ results: sqlite.prepare(sql).all(...bound), success: true, meta: {} })
const statement = (sql, bound = []) => ({
  bind: (...params) => statement(sql, params),
  raw: async () => {
    const prepared = sqlite.prepare(sql)
    prepared.setReturnArrays(true)
    return prepared.all(...bound)
  },
  all: async () => all(sql, bound),
  run: async () => all(sql, bound),
})
const pem = (type, options) => generateKeyPairSync(type, { ...options, privateKeyEncoding: { type: "pkcs8", format: "pem" } }).privateKey
const world = (globalThis.__TRUNCATED_READS__ = {
  db: drizzle({ prepare: (sql) => statement(sql), batch: (statements) => Promise.all(statements.map((entry) => entry.all())) }),
  leases: createSqlLeaseStore({ dialect: "sqlite", query: async (sql, params) => sqlite.prepare(sql).all(...params) }),
  bankKey: pem("rsa", { modulusLength: 2048 }),
})
const mocks = {
  "nitro/runtime-config": "export const useRuntimeConfig = () => ({ public: { demo: false } })",
  "./ai-gateway": "export const routeFor = async () => null",
  "./translate": "export const translator = async () => code => code",
  "vite-hub/database": "const w = globalThis.__TRUNCATED_READS__; export const db = w.db; export const defineDatabase = x => x; export const useLeases = () => w.leases",
  "vite-hub/queue": "export const defineQueue = x => x",
  "vite-hub/kv": "export const kv = { get: async () => [null, undefined], set: async () => [null] }",
  "vite-hub/cache": "export const defineCachedFunction = () => async base => ({ at: Date.now(), rates: { [base]: 1 } })",
  "vite-hub/env": "export const useServerEnv = () => ({ finance: {}, coingecko: {}, enableBanking: { appId: 'app', privateKey: { unseal: () => globalThis.__TRUNCATED_READS__.bankKey } } })",
  "evlog": "export const log = { set() {}, emit() {}, warn() {}, info() {}, error() {} }; export const createLogger = () => log",
}
const sealing = "export const unseal = async () => globalThis.__TRUNCATED_READS__.credentials; export const seal = async () => 'sealed'"
const hooks = registerHooks({
  resolve(specifier, context, next) {
    const mock = specifier === "./crypto" && context.parentURL.includes("/server/utils/") ? sealing : mocks[specifier]
    if (mock) return { url: `data:text/javascript;base64,${Buffer.from(mock).toString("base64")}`, shortCircuit: true }
    if (specifier.startsWith("#shared/")) return next(new URL(`../shared/${specifier.slice(8)}.ts`, import.meta.url).href, context)
    if (specifier.startsWith(".") && !/\.\w+$/.test(specifier))
      for (const path of [`${specifier}.ts`, `${specifier}/index.ts`]) {
        const file = new URL(path, context.parentURL)
        if (existsSync(file)) return next(file.href, context)
      }
    return next(specifier, context)
  },
  // Node can't strip this file's parameter properties.
  load(url, context, next) {
    if (!url.endsWith("/server/providers/types.ts")) return next(url, context)
    return { format: "module", shortCircuit: true, source: stripTypeScriptTypes(readFileSync(fileURLToPath(url), "utf8"), { mode: "transform" }) }
  },
})
const { default: queue } = await import("../server/queues/sync.ts")
hooks.deregister()

sqlite.exec(`
  INSERT INTO organization (id, name, slug, created_at) VALUES ('hh', 'Home', 'home', 0);
  INSERT INTO user (id, name, email, email_verified, created_at, updated_at) VALUES ('u1', 'Ada', 'ada@example.com', 1, 0, 0);
  INSERT INTO household_settings (household_id, currency) VALUES ('hh', 'EUR');
`)

/** Headers and the first half of a body, then the connection drops. */
function truncated(text) {
  let sent = false
  return new Response(new ReadableStream({
    pull(controller) {
      if (sent) return controller.error(new TypeError("terminated"))
      sent = true
      controller.enqueue(new TextEncoder().encode(text.slice(0, text.length >> 1)))
    },
  }))
}

const { fetch: realFetch } = globalThis
const { warn } = console
let answer, requests, cut
globalThis.fetch = async (input, init) => {
  const url = new URL(input)
  // Every coin costs 1 EUR, today and in the past.
  if (url.host === "api.coingecko.com")
    return Response.json(url.pathname.endsWith("/market_chart") ? { prices: [[Date.now(), 1]] } : Object.fromEntries(url.searchParams.get("symbols").split(",").map((symbol) => [symbol, { eur: 1 }])))
  const body = answer(url, init.body)
  const text = typeof body === "string" ? body : JSON.stringify(body)
  return requests++ === cut ? truncated(text) : new Response(text, { status: body.status ?? 200 })
}
console.warn = () => {}
after(() => {
  globalThis.fetch = realFetch
  console.warn = warn
})

const DAY = 86_400_000
const now = Date.now()
const date = (daysAgo) => new Date(now - daysAgo * DAY).toISOString().slice(0, 10)
const nimiq = "NQ07 0000 0000 0000 0000 0000 0000 0000 0000"
const validator = "NQ81 C01N BASE 0000 0000 0000 0000 0000 0000"
const btc = "1" + "a".repeat(30)
const nimiqHistory = Array.from({ length: 250 }, (_, i) => ({ hash: `n${i}`, blockNumber: 9_000_000, timestamp: now - (i + 1) * DAY, from: validator, to: nimiq, value: 1000, fee: 0, executionResult: true }))
const btcHistory = Array.from({ length: 30 }, (_, i) => ({
  txid: `b${i}`, status: { confirmed: true, block_time: Math.floor((now - (i + 1) * 5 * DAY) / 1000) }, fee: 0,
  vin: [], vout: [{ scriptpubkey_address: btc, value: 100_000_000 }],
}))
const page = (list, key, last, size) => {
  const start = last ? list.findIndex((entry) => entry[key] === last) + 1 : 0
  return list.slice(start, start + size)
}
const nimiqAnswers = (account, staker) => (url, body) => {
  if (!body) return url.pathname.includes("restake") ? { from: url.searchParams.get("from"), to: url.searchParams.get("to"), groups: [] } : [{ address: validator }]
  const { method, params } = JSON.parse(body)
  if (method === "getAccountByAddress") return { result: { data: account } }
  if (method === "getStakerByAddress") return staker
  if (method === "getValidatorByAddress") return { result: { data: { rewardAddress: validator } } }
  return { result: { data: page(nimiqHistory, "hash", params[2], params[1]) } }
}
const bitcoinAnswers = (funded) => (url) =>
  url.pathname.includes("/txs/") ? page(btcHistory, "txid", url.pathname.split("/chain/")[1], 25) : { chain_stats: { funded_txo_sum: funded, spent_txo_sum: 0 }, mempool_stats: { funded_txo_sum: 0, spent_txo_sum: 0 } }

const providers = {
  nimiq: [{ address: nimiq }, nimiqAnswers({ balance: 500_000 }, { result: { data: { balance: 900_000, inactiveBalance: 0, retiredBalance: 0, delegation: validator } } })],
  bitcoin: [{ address: btc }, bitcoinAnswers(700_000_000)],
  solana: [{ address: "1".repeat(32) }, () => ({ result: { value: 4e9 } })],
  binance: [{ key: "k", secret: "s" }, () => ({ balances: [{ asset: "BTC", free: "2", locked: "0" }] })],
  coinbase: [{ key: "k", secret: pem("ec", { namedCurve: "P-256" }) }, (url) =>
    url.searchParams.has("page")
      ? { data: [{ currency: "ETH", balance: { amount: "3", currency: "ETH" } }], pagination: {} }
      : { data: [{ currency: "BTC", balance: { amount: "2", currency: "BTC" } }], pagination: { next_uri: "/v2/accounts?page=2" } }],
  enable_banking: [{ sessionId: "s", accounts: ["acc"] }, (url) => {
    if (url.pathname.endsWith("/balances")) return { balances: [{ balance_type: "CLBD", balance_amount: { amount: "12.50", currency: "EUR" } }] }
    const next = url.searchParams.get("continuation_key")
    return {
      transactions: [{ transaction_id: next ?? "a", booking_date: date(next ? 200 : 2), transaction_amount: { amount: "1.00", currency: "EUR" }, credit_debit_indicator: "CRDT" }],
      // The older page is only there for a sync that asks that far back.
      continuation_key: next || url.searchParams.get("date_from") > date(200) ? null : "b",
    }
  }],
  ibkr: [{ token: "t", queryId: "1" }, (url) =>
    url.pathname.endsWith("/SendRequest")
      ? "<FlexStatementResponse><Status>Success</Status><ReferenceCode>1</ReferenceCode></FlexStatementResponse>"
      : `<FlexQueryResponse><FlexStatements><FlexStatement accountId="U1"><CashReport><CashReportCurrency currency="EUR" endingCash="5"/></CashReport></FlexStatement></FlexStatements></FlexQueryResponse>`],
}

function connect(provider, credentials) {
  world.credentials = credentials
  sqlite.exec(`DELETE FROM financial_account; DELETE FROM connection;
    INSERT INTO connection (id, household_id, owner_id, provider, name, status, credentials) VALUES ('c1', 'hh', 'u1', '${provider}', 'Mine', 'active', 'sealed')`)
}
/** One delivery, with the response at `truncate` cut off. False when the Queue would try again. `runId` is a run its dispatch saved. */
async function sync(truncate = -1, runId) {
  requests = 0
  cut = truncate
  if (runId) sqlite.prepare("INSERT INTO sync_run (id, connection_id, trigger, status) VALUES (?, 'c1', 'schedule', 'running')").run(runId)
  return queue.handler({ payload: { connectionId: "c1", trigger: "schedule", runId } }).then(() => true, () => false)
}
const rows = (sql) => sqlite.prepare(sql).all().map((row) => ({ ...row }))
const saved = () => ({
  accounts: rows("SELECT balance_minor FROM financial_account"),
  holdings: rows("SELECT symbol, quantity FROM holding ORDER BY symbol"),
  staking: rows("SELECT liquid, active, validator FROM staking_position"),
  today: rows(`SELECT balance_minor FROM balance_snapshot WHERE date = '${date(0)}'`),
  transactions: rows('SELECT count(*) n FROM "transaction"'),
})

for (const [provider, [credentials, answers]] of Object.entries(providers)) {
  test(`${provider}: a response cut off midway changes nothing saved, and a retry completes a first sync`, async () => {
    answer = answers
    connect(provider, credentials)
    assert.equal(await sync(), true)
    const complete = saved()
    const firstReads = requests
    assert.ok(complete.accounts[0].balance_minor > 0)

    assert.equal(await sync(), true)
    const laterReads = requests
    for (let index = 0; index < laterReads; index++) {
      await sync(index)
      assert.deepEqual(saved(), complete, `request ${index} of a later sync`)
    }

    for (let index = 0; index < firstReads; index++) {
      connect(provider, credentials)
      await sync(index)
      const partial = saved()
      // Nothing yet, or the true balance: never a smaller one.
      if (partial.accounts.length) assert.deepEqual(partial.accounts, complete.accounts, `request ${index} of a first sync`)
      assert.equal(await sync(), true)
      assert.deepEqual(saved(), complete, `the sync after request ${index} of a first sync`)
    }
  })
}

test("a cut-off balance is retried, and the stored staking position waits for a complete read", async () => {
  const [credentials, answers] = providers.nimiq
  answer = answers
  connect("nimiq", credentials)
  await sync()
  for (const [index, retried] of [[0, true], [1, true], [3, false], [4, false]]) assert.equal(await sync(index), !retried, `request ${index}`)
})

for (const [name, provider, answers, holdings] of [
  ["an emptied Nimiq wallet that no longer stakes", "nimiq", nimiqAnswers({ balance: 0 }, { error: { code: -32603, message: "Internal error", data: `No staker with address: ${nimiq}` } }), [{ symbol: "NIM", quantity: 0 }]],
  ["an emptied Bitcoin wallet", "bitcoin", bitcoinAnswers(0), [{ symbol: "BTC", quantity: 0 }]],
  ["an emptied Solana wallet", "solana", () => ({ result: { value: 0 } }), [{ symbol: "SOL", quantity: 0 }]],
  ["an empty Binance account", "binance", () => ({ balances: [] }), []],
  ["an empty Coinbase account", "coinbase", () => ({ data: [], pagination: {} }), []],
]) {
  test(`${name} still syncs to zero`, async () => {
    const [credentials, before] = providers[provider]
    answer = before
    connect(provider, credentials)
    await sync()
    answer = answers
    assert.equal(await sync(), true)
    const { accounts, staking, ...rest } = saved()
    assert.deepEqual({ accounts, holdings: rest.holdings }, { accounts: [{ balance_minor: 0 }], holdings })
    if (provider === "nimiq") assert.deepEqual(staking, [{ liquid: "0", active: "0", validator: null }])
  })
}

/** Two accounts with a recent and an older transaction each, one account's response at `failing` cut off when asked. */
function twoAccounts(mode, failing) {
  const bank = { windows: [] }
  answer = (url) => {
    const older = url.searchParams.has("continuation_key")
    if (cut === "failing" && failing === `${url.pathname}${older ? "?older" : ""}`) cut = requests
    const [, , account, read] = url.pathname.split("/")
    if (read === "balances") return { balances: [{ balance_type: "CLBD", balance_amount: { amount: "12.50", currency: "EUR" } }] }
    const from = url.searchParams.get("date_from")
    bank.windows.push([account, from])
    return {
      transactions: [{ transaction_id: `${account}-${older ? "old" : "new"}`, booking_date: date(older ? 200 : 2), transaction_amount: { amount: "1.00", currency: "EUR" }, credit_debit_indicator: "CRDT" }],
      continuation_key: older || from > date(200) ? null : "older",
    }
  }
  bank.run = async (truncate) => {
    bank.windows = []
    assert.equal(await sync(truncate, mode === "queued" ? crypto.randomUUID() : undefined), true)
    return rows(`SELECT external_id account, (SELECT count(*) FROM "transaction" t WHERE t.account_id = a.id) transactions,
      (SELECT min(date) FROM "transaction" t WHERE t.account_id = a.id) oldest, (SELECT min(date) FROM balance_snapshot s WHERE s.account_id = a.id) chart
      FROM financial_account a ORDER BY external_id`)
  }
  connect("enable_banking", { sessionId: "s", accounts: ["a", "b"] })
  return bank
}

for (const mode of ["inline", "queued"]) {
  for (const [name, failing] of [["balance", "/accounts/b/balances"], ["first page", "/accounts/b/transactions"], ["older page", "/accounts/b/transactions?older"]]) {
    test(`a bank account whose ${name} is cut off on the first ${mode} sync gets its whole history later, and the other isn't read again`, async () => {
      const complete = await twoAccounts(mode).run()
      assert.deepEqual(complete.map(({ transactions, oldest }) => [transactions, oldest]), [[2, date(200)], [2, date(200)]])

      const bank = twoAccounts(mode, failing)
      assert.deepEqual(await bank.run("failing"), [complete[0]])
      assert.deepEqual(await bank.run(), complete)
      assert.deepEqual(bank.windows, [["a", date(10)], ["b", date(365)], ["b", date(365)]])
      await bank.run()
      assert.deepEqual(bank.windows, [["a", date(10)], ["b", date(10)]])
    })
  }

  test(`a bank outage after a cut-off first ${mode} sync still leaves the missing account its whole history`, async () => {
    const bank = twoAccounts(mode, "/accounts/b/balances")
    await bank.run("failing")
    const working = answer
    answer = () => { throw new TypeError("fetch failed") }
    assert.equal(await sync(-1, mode === "queued" ? crypto.randomUUID() : undefined), false)
    answer = working
    assert.deepEqual((await bank.run()).map(({ transactions }) => transactions), [2, 2])
  })

  test(`a deleted bank account the bank sends again on a later ${mode} sync isn't read back a year`, async () => {
    const bank = twoAccounts(mode)
    await bank.run()
    sqlite.exec("DELETE FROM financial_account WHERE external_id = 'b'")
    const [, returned] = await bank.run()
    assert.deepEqual(bank.windows, [["a", date(10)], ["b", date(10)]])
    assert.deepEqual([returned.transactions, returned.chart], [1, date(0)])
  })

  for (const days of [5, 30, 400])
    for (const failure of ["cut-off", "rate-limited"])
      for (const balances of [true, false])
        test(`a saved bank account ${failure} for ${days} days gets what it missed by ${mode} sync${balances ? "" : ", without a balance from the bank"}`, async () => {
          let windows, failing, elapsed = 0
          answer = (url) => {
            const [, , account, read] = url.pathname.split("/")
            if (failing && account === "b") {
              if (failure === "rate-limited") return { status: 429 }
              cut = requests
            }
            if (read === "balances") return { balances: balances ? [{ balance_type: "CLBD", balance_amount: { amount: "12.50", currency: "EUR" } }] : [] }
            const from = url.searchParams.get("date_from")
            windows[account] = from
            // One transaction every five days, as far back as asked and up to the day of this sync.
            const made = Array.from({ length: 90 }, (_, i) => i * 5 + 1).filter((ago) => ago >= days - elapsed && date(ago) >= from)
            return { transactions: made.map((ago) => ({ transaction_id: `${account}-${ago}`, booking_date: date(ago), transaction_amount: { amount: "1.00", currency: "EUR" }, credit_debit_indicator: "CRDT" })), continuation_key: null }
          }
          const next = async () => {
            windows = {}
            assert.equal(await sync(-1, mode === "queued" ? crypto.randomUUID() : undefined), true)
            return windows
          }
          connect("enable_banking", { sessionId: "s", accounts: ["a", "b"] })
          await next()
          // The first sync was `days` ago. Every one since then failed for b.
          sqlite.exec(`UPDATE connection SET last_synced_at = last_synced_at - ${days * DAY};
            UPDATE financial_account SET balance_updated_at = balance_updated_at - ${days * DAY};
            UPDATE balance_snapshot SET date = 'moved ' || date(date, '-${days} days');
            UPDATE balance_snapshot SET date = substr(date, 7)`)
          elapsed = days
          failing = true
          await next()
          failing = false
          const recovery = await next()
          const reach = Math.min(days, 365)
          const [{ missed }] = rows(`SELECT count(*) missed FROM "transaction" WHERE external_id LIKE 'b-%' AND date > '${date(reach)}'`)
          assert.deepEqual({ missed, ...recovery }, { missed: Math.ceil((reach - 1) / 5), a: date(10), b: date(Math.min(days + 10, 365)) })
          assert.deepEqual(await next(), { a: date(10), b: date(10) })
        })
}
