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
const { insertTransactions } = await import("../server/utils/sync.ts")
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
  return requests++ === cut ? truncated(text) : new Response(text, { status: body.httpStatus ?? 200 })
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

/** Stripe's ledger, newest first: a second page on the first sync, a busy day of pending payments, and a lone one. */
const stripePayment = (daysAgo, index, status) => {
  const created = Math.floor((now - daysAgo * DAY) / 1000)
  return { id: `txn_${daysAgo}x${index}`, amount: 1100, fee: 100, net: 1000, created, available_on: created, currency: "eur", status, type: "charge", reporting_category: "charge", source: null }
}
const stripeAnswers = (older) => {
  const ledger = [
    ...Array.from({ length: 29 }, (_, i) => stripePayment(i + 1, 0, "available")),
    stripePayment(30, 0, older),
    ...Array.from({ length: 21 }, (_, i) => stripePayment(40, i, older)),
    ...Array.from({ length: 60 }, (_, i) => stripePayment(i + 50, 0, "available")),
  ]
  return (url) => {
    if (url.pathname === "/v1/balance") return { livemode: true, available: [{ amount: 90_000, currency: "eur" }], pending: [{ amount: 21_000, currency: "eur" }] }
    const id = url.pathname.split("/")[3]
    if (id) return ledger.find((row) => row.id === id)
    const { searchParams } = url
    const matching = ledger.filter(({ created }) => created >= Number(searchParams.get("created[gte]") ?? 0) && created < Number(searchParams.get("created[lt]") ?? Infinity))
    const data = page(matching, "id", searchParams.get("starting_after"), 100)
    return { data, has_more: data.length > 0 && data.at(-1) !== matching.at(-1) }
  }
}
const fund = (id, units) => ({ id, isin: null, name: `Fund ${id}`, currency: "EUR", units })
const polygonAnswers = (_url, body) => {
  const { method, params } = JSON.parse(body)
  if (method === "eth_getBalance") return { result: `0x${(4n * 10n ** 18n).toString(16)}` }
  return { result: params[0].to.startsWith("0x3c49") ? `0x${(7_000_000).toString(16)}` : "0x0" }
}

const providers = {
  stripe: [{ key: "rk_live_a", accountId: "acct_1" }, stripeAnswers("pending")],
  myinvestor: [{ funds: [fund("F1", 2), fund("F2", 3)] }, (url) => [[now - 2 * DAY, 9], [now - DAY, url.searchParams.get("id").startsWith("F1") ? 10 : 20]]],
  polygon: [{ address: `0x${"1".repeat(40)}` }, polygonAnswers],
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
async function sync(truncate = -1, runId, trigger = "schedule") {
  requests = 0
  cut = truncate
  if (runId) sqlite.prepare("INSERT INTO sync_run (id, connection_id, trigger, status) VALUES (?, 'c1', ?, 'running')").run(runId, trigger)
  return queue.handler({ payload: { connectionId: "c1", trigger, runId } }).then(() => true, () => false)
}
const rows = (sql) => sqlite.prepare(sql).all().map((row) => ({ ...row }))
const saved = () => ({
  accounts: rows("SELECT balance_minor FROM financial_account"),
  holdings: rows("SELECT symbol, quantity FROM holding ORDER BY symbol"),
  staking: rows("SELECT liquid, active, validator FROM staking_position"),
  today: rows(`SELECT balance_minor FROM balance_snapshot WHERE date = '${date(0)}'`),
  transactions: rows('SELECT status, count(*) n FROM "transaction" GROUP BY status ORDER BY status'),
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

test("a Stripe sync cut off while pending payments settle leaves them pending, and a retry settles them all", async () => {
  const [credentials, pending] = providers.stripe
  const settled = stripeAnswers("available")
  let reads = 1
  for (let index = 0; index < reads; index++) {
    answer = pending
    connect("stripe", credentials)
    await sync()
    const before = saved()
    answer = settled
    assert.equal(await sync(index), false, `request ${index}`)
    assert.deepEqual(saved(), before, `request ${index}`)
    assert.equal(await sync(), true)
    assert.deepEqual(saved().transactions, [{ status: "booked", n: 111 }], `the sync after request ${index}`)
    reads = requests
  }
  assert.equal(reads, 4)
})

test("a Polygon read cut off by both servers changes nothing saved", async () => {
  const [credentials] = providers.polygon
  answer = polygonAnswers
  connect("polygon", credentials)
  await sync()
  const complete = saved()
  for (let failing = 0; failing < 6; failing++) {
    let servers = 0
    answer = (url, body) => {
      const { method, params } = JSON.parse(body)
      const read = method === "eth_getBalance" ? 0 : 1 + ["0x3c49", "0x2791", "0xc213", "0x8f3c", "0x7ceb"].indexOf(params[0].to.slice(0, 6).toLowerCase())
      if (read === failing) {
        cut = requests
        servers++
      }
      return polygonAnswers(url, body)
    }
    assert.equal(await sync(), false, `read ${failing}`)
    assert.equal(servers, 2)
    assert.deepEqual(saved(), complete, `read ${failing}`)
  }
})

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

/** Moves what's saved `days` into the past, as if the last sync had been then. */
function age(days) {
  sqlite.exec(`UPDATE connection SET last_synced_at = last_synced_at - ${days * DAY};
    UPDATE sync_run SET created_at = created_at - ${days * DAY};
    UPDATE financial_account SET balance_updated_at = balance_updated_at - ${days * DAY};
    UPDATE balance_snapshot SET date = 'moved ' || date(date, '-${days} days');
    UPDATE balance_snapshot SET date = substr(date, 7)`)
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
  bank.run = async (truncate, trigger) => {
    bank.windows = []
    assert.equal(await sync(truncate, mode === "queued" ? crypto.randomUUID() : undefined, trigger), true)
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

  test(`a bank account added by a reconnect whose first ${mode} read is cut off gets its whole history later`, async () => {
    const bank = twoAccounts(mode, "/accounts/c/balances")
    await bank.run()
    world.credentials = { sessionId: "s", accounts: ["a", "b", "c"] }
    await bank.run("failing", "link")
    const [, , added] = await bank.run()
    assert.deepEqual([added.transactions, added.oldest], [2, date(200)])
  })

  for (const [name, error] of [["another account fails", null], ["a reconnect was refused", "bankAccessDenied"]])
    test(`a deleted bank account the bank sends again on the next ${mode} sync while ${name} isn't read back a year`, async () => {
      const bank = twoAccounts(mode, "/accounts/a/balances")
      await bank.run()
      if (error) sqlite.exec(`UPDATE connection SET last_error = '${error}', last_error_code = '${error}'`)
      else await bank.run("failing")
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
              if (failure === "rate-limited") return { httpStatus: 429 }
              cut = requests
            }
            if (read === "balances") return { balances: balances ? [{ balance_type: "CLBD", balance_amount: { amount: "12.50", currency: "EUR" } }] : [] }
            const from = url.searchParams.get("date_from")
            windows[account] = from
            // One transaction every five days, as far back as asked and up to the day of this sync.
            const made = Array.from({ length: 90 }, (_, i) => i * 5 + 1).filter((ago) => ago >= days - elapsed && date(ago) >= from)
            return { transactions: made.map((ago) => ({ entry_reference: `${account}-${ago}`, booking_date: date(ago), transaction_amount: { amount: "1.00", currency: "EUR" }, credit_debit_indicator: "CRDT" })), continuation_key: null }
          }
          const next = async () => {
            windows = {}
            assert.equal(await sync(-1, mode === "queued" ? crypto.randomUUID() : undefined), true)
            return windows
          }
          connect("enable_banking", { sessionId: "s", accounts: ["a", "b"] })
          await next()
          // The first sync was `days` ago. Every one since then failed for b.
          age(days)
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

const walletHistory = {
  bitcoin: [btc, (days) => ({ txid: `b${days}`, status: { confirmed: true, block_time: Math.floor((now - days * DAY) / 1000) }, fee: 0, vin: [], vout: [{ scriptpubkey_address: btc, value: 100_000_000 }] }),
    (list) => (url) => url.pathname.includes("/txs/") ? page(list(), "txid", url.pathname.split("/chain/")[1], 25) : bitcoinAnswers(700_000_000)(url)],
  nimiq: [nimiq, (days) => ({ hash: `n${days}`, blockNumber: 9_000_000, timestamp: now - days * DAY, from: btc, to: nimiq, value: 1000, fee: 0, executionResult: true }),
    (list) => (url, body) => {
      const call = body && JSON.parse(body)
      return call?.method === "getTransactionsByAddress" ? { result: { data: page(list(), "hash", call.params[2], call.params[1]) } } : providers.nimiq[1](url, body)
    }],
  xrpl: ["rrrrrrrrrrrrrrrrrrrrrhoLvTp", (days) => ({ close_time_iso: new Date(now - days * DAY).toISOString(), validated: true, hash: `x${days}`, tx_json: { TransactionType: "Payment", Account: "rrrrrrrrrrrrrrrrrrrrBZbvji", Destination: "rrrrrrrrrrrrrrrrrrrrrhoLvTp", Fee: "10" }, meta: { TransactionResult: "tesSUCCESS", delivered_amount: "1000000", AffectedNodes: [{ ModifiedNode: { LedgerEntryType: "AccountRoot", FinalFields: { Account: "rrrrrrrrrrrrrrrrrrrrrhoLvTp", Balance: "2000000" }, PreviousFields: { Balance: "1000000" } } }] } }),
    (list) => (_url, body) => {
      const { method, params } = JSON.parse(body)
      if (method === "account_info") return { result: { account_data: { Balance: "9000000" } } }
      const start = params[0].marker ?? 0
      return { result: { transactions: list().slice(start, start + 200), ...(list().length > start + 200 && { marker: start + 200 }) } }
    }],
}
for (const [provider, [address, make, answers]] of Object.entries(walletHistory))
  for (const mode of ["inline", "queued"])
    for (const days of [5, 30, 400])
      for (const failure of ["cut-off", "rate-limited"])
        test(`a ${provider} wallet whose history is ${failure} for ${days} days while its balance arrives gets what it missed by ${mode} sync`, async () => {
          let failing = false, offline = false, elapsed = days
          const list = () => Array.from({ length: 160 }, (_, i) => i * 5 + 1).filter((ago) => ago >= days - elapsed).map(make)
          const respond = answers(list)
          answer = (url, body) => {
            if (offline) throw new TypeError("fetch failed")
            if (failing && (url.pathname.includes("/txs/") || /getTransactionsByAddress|account_tx/.test(body))) {
              if (failure === "rate-limited") return { httpStatus: 429 }
              cut = requests
            }
            return respond(url, body)
          }
          const next = async () => {
            assert.equal(await sync(-1, mode === "queued" ? crypto.randomUUID() : undefined), !offline)
            return requests
          }
          connect(provider, { address })
          await next()
          const healthy = await next()
          elapsed = 0
          connect(provider, { address })
          await next()
          // The history last answered `days` ago. The balance has arrived every day since.
          age(days)
          elapsed = days
          failing = true
          await next()
          offline = true
          await next()
          failing = offline = false
          await next()
          const [{ missed }] = rows(`SELECT count(*) missed FROM "transaction" WHERE date > '${date(days)}'`)
          assert.equal(missed, Math.ceil((days - 1) / 5))
          assert.equal(await next(), healthy)
        })

const bankCharge = (transactionId, reference, amount = "3.25", currency = "EUR") => ({
  transaction_id: transactionId,
  entry_reference: reference,
  booking_date: date(0),
  transaction_amount: { amount, currency },
  credit_debit_indicator: "DBIT",
  remittance_information: ["Coffee"],
})

function bankStatement(accounts) {
  connect("enable_banking", { sessionId: "s", accounts: Object.keys(accounts) })
  answer = url => url.pathname.endsWith("/balances")
    ? { balances: [{ balance_type: "CLBD", balance_amount: { amount: "12.50", currency: "EUR" } }] }
    : { transactions: accounts[url.pathname.split("/")[2]] }
}

const bankRows = () => rows(`SELECT t.id, a.external_id account, t.external_id, t.dedupe_key, t.amount_minor, t.note,
  t.hidden, t.category_id,
  (SELECT json_group_array(json_array(s.category_id, s.amount_minor)) FROM transaction_split s WHERE s.transaction_id = t.id) splits
  FROM "transaction" t JOIN financial_account a ON a.id = t.account_id
  ORDER BY a.external_id, t.id`)

for (const reference of ["original-booking", undefined]) {
  test(`bank sync ignores changing transaction detail ids ${reference ? "with a reference" : "without a reference"}`, async () => {
    const accounts = { acc: [bankCharge("first-read", reference)] }
    bankStatement(accounts)
    assert.equal(await sync(), true)
    const original = bankRows()
    assert.equal(original.length, 1)
    accounts.acc = [bankCharge("next-read", reference)]
    assert.equal(await sync(), true)
    assert.deepEqual(bankRows(), original)
  })
}

for (const [label, priorKey, reference] of [
  ["new hash", null, undefined],
  ["new hash with a new reference", null, "booking"],
  ["legacy id", "id:detail", undefined],
  ["legacy id with a new reference", "id:detail", "booking"],
]) {
  test(`bank sync preserves a renamed purchase matched by its detail id (${label})`, async () => {
    const accounts = { acc: priorKey ? [] : [bankCharge("detail")] }
    bankStatement(accounts)
    assert.equal(await sync(), true)
    if (priorKey) sqlite.prepare(`INSERT INTO "transaction" (id, household_id, account_id, external_id, dedupe_key, date, amount_minor, currency, description)
      SELECT 'original', 'hh', id, 'detail', ?, ?, -325, 'EUR', 'Coffee' FROM financial_account`).run(priorKey, date(0))
    sqlite.exec(`UPDATE "transaction" SET note = 'Keep this'`)
    const [original] = bankRows()

    accounts.acc = [{ ...bankCharge("detail", reference), remittance_information: ["Coffee Madrid"] }]
    assert.equal(await sync(), true)
    assert.deepEqual(bankRows().map(({ id, amount_minor, note }) => ({ id, amount_minor, note })), [
      { id: original.id, amount_minor: -325, note: "Keep this" },
    ])
    if (reference) assert.equal(bankRows()[0].dedupe_key, `bank:${reference}`)
    accounts.acc[0].transaction_id = "rotated"
    assert.equal(await sync(), true)
    assert.deepEqual(bankRows().map(row => row.id), [original.id])
    accounts.acc[0].entry_reference = reference ?? "promoted"
    assert.equal(await sync(), true)
    assert.deepEqual(bankRows().map(row => row.id), [original.id])
  })
}

test("a repeated bank detail id cannot claim a purchase already matched in the read", async () => {
  const first = bankCharge("reused")
  const accounts = { acc: [first] }
  bankStatement(accounts)
  assert.equal(await sync(), true)
  const [original] = bankRows()

  const second = { ...first, remittance_information: ["Coffee Madrid"] }
  for (const charges of [[second, first], [first, second]]) {
    accounts.acc = charges
    assert.equal(await sync(), true)
    assert.equal(bankRows().length, 2)
    assert.deepEqual(bankRows().find(row => row.id === original.id), original)
  }
})

for (const [label, other] of [
  ["merchant", { ...bankCharge("lunch", "shared"), creditor: { name: "Deli" }, remittance_information: ["Lunch"] }],
  ["amount", { ...bankCharge("shoes", "shared", "42.00"), remittance_information: ["Shoes"] }],
  ["currency", bankCharge("usd", "shared", "3.25", "USD")],
  ["date", { ...bankCharge("earlier", "shared"), booking_date: date(1) }],
]) {
  test(`a shared bank reference preserves purchases with a different ${label} in either order`, async () => {
    const first = bankCharge("coffee", "shared")
    const accounts = { acc: [first, other] }
    bankStatement(accounts)
    assert.equal(await sync(), true)
    const original = bankRows()
    assert.equal(original.length, 2)
    assert.equal(original.filter(row => row.dedupe_key === "bank:shared").length, 1)
    accounts.acc.reverse()
    assert.equal(await sync(), true)
    assert.deepEqual(bankRows(), original)
  })
}

test("a bank reference identifies a booking only within its own account", async () => {
  const accounts = { checking: [bankCharge("first", "same-reference")], savings: [bankCharge("second", "same-reference")] }
  bankStatement(accounts)
  assert.equal(await sync(), true)
  const original = bankRows()
  assert.deepEqual(original.map(row => row.account), ["checking", "savings"])
  accounts.checking = [bankCharge("second", "same-reference")]
  accounts.savings = [bankCharge("first", "same-reference")]
  assert.equal(await sync(), true)
  assert.deepEqual(bankRows(), original)
})

for (const references of [["coffee-a", "coffee-b"], [undefined, undefined]]) {
  test(`equal charges survive an upgrade and repeated reads ${references[0] ? "with references" : "without references"}`, async () => {
    const accounts = { acc: [] }
    bankStatement(accounts)
    assert.equal(await sync(), true)
    sqlite.exec(`INSERT OR IGNORE INTO category (id, household_id, name, kind) VALUES ('coffee-category', 'hh', 'Coffee', 'expense');
      INSERT INTO "transaction" (id, household_id, account_id, external_id, dedupe_key, date, amount_minor, currency, description, note, hidden, category_id, category_locked)
      SELECT 'original-' || n, 'hh', id, 'old-' || n, 'id:old-' || n, '${date(0)}', -325, 'EUR', 'Coffee', 'Note ' || n, n = 1, 'coffee-category', 1
      FROM financial_account CROSS JOIN (SELECT 1 n UNION ALL SELECT 2);
      INSERT INTO transaction_split (transaction_id, position, category_id, amount_minor) VALUES ('original-1', 0, 'coffee-category', -325)`)
    const edited = () => bankRows().map(({ id, amount_minor, note, hidden, category_id, splits }) => ({ id, amount_minor, note, hidden, category_id, splits }))
    const original = edited()
    assert.equal(original.length, 2)
    assert.equal(original[0].hidden, 1)

    for (const prefix of ["upgrade", "retry"]) {
      accounts.acc = references.map((reference, index) => bankCharge(`${prefix}-${index}`, reference)).reverse()
      assert.equal(await sync(), true)
      assert.deepEqual(edited(), original)
    }
  })
}

test("an unchanged legacy booking acquires the stable reference on the original row", async () => {
  const accounts = { acc: [] }
  bankStatement(accounts)
  assert.equal(await sync(), true)
  sqlite.exec(`INSERT INTO "transaction" (id, household_id, account_id, external_id, dedupe_key, date, amount_minor, currency, description, note)
    SELECT 'original', 'hh', id, 'old', 'id:old', '${date(0)}', -325, 'EUR', 'Coffee', 'Keep this' FROM financial_account`)
  accounts.acc = [bankCharge("different-details", "permanent")]
  assert.equal(await sync(), true)
  assert.deepEqual(bankRows().map(({ id, external_id, note }) => ({ id, external_id, note })), [
    { id: "original", external_id: "permanent", note: "Keep this" },
  ])
})

test("an existing bank reference survives a changed description on upgrade", async () => {
  const accounts = { acc: [] }
  bankStatement(accounts)
  assert.equal(await sync(), true)
  sqlite.exec(`INSERT INTO "transaction" (id, household_id, account_id, external_id, dedupe_key, date, amount_minor, currency, description, counterparty, note)
    SELECT 'original', 'hh', id, 'coffee-ref', 'id:coffee-ref', '${date(0)}', -325, 'EUR', 'Original text', 'Cafe', 'Keep this' FROM financial_account`)

  accounts.acc = [{ ...bankCharge(undefined, "coffee-ref"), creditor: { name: "Cafe" } }]
  assert.equal(await sync(), true)
  assert.deepEqual(bankRows().map(({ id, amount_minor, note }) => ({ id, amount_minor, note })), [
    { id: "original", amount_minor: -325, note: "Keep this" },
  ])
})

test("legacy twins with their own bank references leave a third purchase distinct", async () => {
  const accounts = { acc: [] }
  bankStatement(accounts)
  assert.equal(await sync(), true)
  sqlite.exec(`INSERT INTO "transaction" (id, household_id, account_id, external_id, dedupe_key, date, amount_minor, currency, description, note)
    SELECT 'original-' || n, 'hh', id, 'coffee-' || n, 'id:coffee-' || n, '${date(0)}', -325, 'EUR', 'Coffee', 'Note ' || n
    FROM financial_account CROSS JOIN (SELECT 1 n UNION ALL SELECT 2)`)
  const original = bankRows().map(({ id, note }) => ({ id, note }))

  accounts.acc = [bankCharge(undefined, "coffee-2"), bankCharge(undefined, "coffee-1")]
  assert.equal(await sync(), true)
  accounts.acc = [bankCharge(undefined, "coffee-3")]
  assert.equal(await sync(), true)
  assert.equal(bankRows().length, 3)
  assert.deepEqual(bankRows().filter(row => row.note).map(({ id, note }) => ({ id, note })), original)
  assert.equal(bankRows().find(row => !row.note).external_id, "coffee-3")
})

for (const [label, amount, counterparty] of [["amount", "5.25", "Cafe"], ["counterparty", "3.25", "Bakery"]]) {
  test(`a legacy detail id that equals another bank reference cannot merge a distinct ${label}`, async () => {
    const accounts = { acc: [] }
    bankStatement(accounts)
    assert.equal(await sync(), true)
    sqlite.exec(`INSERT INTO "transaction" (id, household_id, account_id, external_id, dedupe_key, date, amount_minor, currency, description, counterparty, note)
      SELECT 'original', 'hh', id, 'colliding', 'id:colliding', '${date(0)}', -325, 'EUR', 'Coffee', 'Cafe', 'Original purchase' FROM financial_account`)
    const [original] = bankRows()

    accounts.acc = [{ ...bankCharge(undefined, "colliding", amount), creditor: { name: counterparty } }]
    assert.equal(await sync(), true)
    const purchases = bankRows()
    assert.equal(purchases.length, 2)
    assert.deepEqual(purchases.find(row => row.id === original.id), original)
    assert.equal(purchases.find(row => row.id !== original.id).dedupe_key, "bank:colliding")
  })
}

test("equal amounts in different currencies are distinct bank bookings", async () => {
  const accounts = { acc: [] }
  bankStatement(accounts)
  assert.equal(await sync(), true)
  sqlite.exec(`INSERT INTO "transaction" (id, household_id, account_id, external_id, dedupe_key, date, amount_minor, currency, description)
    SELECT 'original', 'hh', id, 'old', 'id:old', '${date(0)}', -325, 'EUR', 'Coffee' FROM financial_account`)
  accounts.acc = [bankCharge("new", "permanent", "3.25", "USD")]
  assert.equal(await sync(), true)
  assert.equal(bankRows().length, 2)
})

test("a reused detail id cannot replace a different bank charge", async () => {
  const accounts = { acc: [bankCharge("reused", "first-charge")] }
  bankStatement(accounts)
  assert.equal(await sync(), true)
  const [original] = bankRows()
  assert.equal(original.amount_minor, -325)

  accounts.acc = [bankCharge("reused", "second-charge", "5.25")]
  assert.equal(await sync(), true)
  const read = bankRows()
  assert.deepEqual(read.map(row => row.amount_minor).sort(), [-325, -525])
  assert.deepEqual(read.find(row => row.id === original.id), original)
})

test("fresh twin bank charges without references count twice on every read", async () => {
  const accounts = { acc: [bankCharge("reused"), bankCharge("reused")] }
  bankStatement(accounts)
  assert.equal(await sync(), true)
  const original = bankRows()
  assert.equal(original.length, 2)

  accounts.acc = [bankCharge("changed"), bankCharge("changed")]
  assert.equal(await sync(), true)
  assert.deepEqual(bankRows(), original)
})

test("a referenced bank revision takes precedence over an equal legacy charge", async () => {
  const accounts = { acc: [bankCharge("first-read", "permanent")] }
  bankStatement(accounts)
  assert.equal(await sync(), true)
  const [original] = bankRows()
  sqlite.exec(`INSERT INTO "transaction" (id, household_id, account_id, external_id, dedupe_key, date, amount_minor, currency, description, note)
    SELECT 'legacy', 'hh', id, 'old', 'id:old', '${date(0)}', -525, 'EUR', 'Coffee', 'Another purchase' FROM financial_account`)
  accounts.acc = [bankCharge("second-read", "permanent", "5.25")]
  assert.equal(await sync(), true)
  assert.deepEqual(bankRows().map(({ id, external_id, amount_minor, note }) => ({ id, external_id, amount_minor, note }))
    .sort((a, b) => a.external_id.localeCompare(b.external_id)), [
    { id: "legacy", external_id: "old", amount_minor: -525, note: "Another purchase" },
    { id: original.id, external_id: "permanent", amount_minor: -525, note: null },
  ])
})

test("a reused reference outside the bank read window preserves both purchases", async () => {
  const accounts = { acc: [{ ...bankCharge("old", "shared"), booking_date: date(60) }] }
  bankStatement(accounts)
  assert.equal(await sync(), true)
  const [original] = bankRows()
  accounts.acc = [{ ...bankCharge("new", "shared", "42.00"), remittance_information: ["Shoes"] }]
  assert.equal(await sync(), true)
  assert.equal(await sync(), true)
  assert.equal(bankRows().length, 2)
  assert.deepEqual(bankRows().find(row => row.id === original.id), original)
  const recent = bankRows().find(row => row.id !== original.id)
  assert.equal(recent.amount_minor, -4200)
  accounts.acc[0].transaction_amount.amount = "43.00"
  assert.equal(await sync(), true)
  assert.equal(bankRows().length, 2)
  assert.deepEqual(bankRows().find(row => row.id === original.id), original)
  assert.deepEqual(bankRows().find(row => row.id === recent.id), { ...recent, amount_minor: -4300 })
  const corrected = bankRows()
  accounts.acc.push({ ...bankCharge("old", "shared"), booking_date: date(60) })
  assert.equal(await sync(), true)
  assert.deepEqual(bankRows(), corrected)
})

for (const legacy of [false, true]) {
  test(`same merchant across the read boundary keeps separate bookings (legacy: ${legacy})`, async () => {
    const accounts = { acc: [{ ...bankCharge("old", "shared"), booking_date: date(12) }] }
    bankStatement(accounts)
    assert.equal(await sync(), true)
    const [original] = bankRows()
    if (legacy) sqlite.exec(`INSERT INTO "transaction" (id, household_id, account_id, external_id, dedupe_key, date, amount_minor, currency, description, note)
      SELECT 'legacy', 'hh', id, 'detail', 'id:detail', '${date(5)}', -525, 'EUR', 'Coffee', 'Keep' FROM financial_account`)
    accounts.acc = [{ ...bankCharge("detail", "shared", "5.25"), booking_date: date(5) }]
    assert.equal(await sync(), true)
    const recent = bankRows().find(row => row.id !== original.id)
    assert.ok(recent)
    if (legacy) assert.equal(recent.id, "legacy")
    accounts.acc[0].transaction_amount.amount = "6.00"
    assert.equal(await sync(), true)
    assert.equal(bankRows().length, 2)
    assert.deepEqual(bankRows().find(row => row.id === original.id), original)
    assert.deepEqual(bankRows().find(row => row.id === recent.id), { ...recent, amount_minor: -600 })
  })
}
for (const overlap of [true, false]) {
  test(`shared references survive changing sync windows (overlap=${overlap})`, async () => {
    const first = bankCharge("first", "shared")
    const second = { ...bankCharge("second", "shared"), booking_date: date(1) }
    const accounts = { acc: [first] }
    bankStatement(accounts)
    assert.equal(await sync(), true)
    const [original] = bankRows()
    for (const window of [overlap ? [second, first] : [second], [second], [first, second]]) {
      accounts.acc = window
      assert.equal(await sync(), true)
      assert.equal(bankRows().length, 2)
      assert.deepEqual(bankRows().find(row => row.id === original.id), original)
    }
  })
}

test("a new reference and a rotated detail id promote the original hash booking", async () => {
  const accounts = { acc: [bankCharge("old")] }
  bankStatement(accounts)
  assert.equal(await sync(), true)
  sqlite.exec(`UPDATE "transaction" SET note = 'Keep'`)
  const [original] = bankRows()
  accounts.acc = [bankCharge("new", "stable")]
  assert.equal(await sync(), true)
  assert.deepEqual(bankRows(), [{ ...original, external_id: "stable", dedupe_key: "bank:stable" }])
})

for (const [label, first, second] of [
  ["currency", bankCharge("a"), bankCharge("b", undefined, "3.25", "USD")],
  ["merchant", { ...bankCharge("a"), creditor: { name: "Cafe" } }, { ...bankCharge("b"), creditor: { name: "Deli" } }],
  ["description", bankCharge("a", "shared"), { ...bankCharge("b", "shared"), remittance_information: ["Lunch"] }],
]) {
  test(`separate bank reads preserve purchases differing by ${label}`, async () => {
    const accounts = { acc: [first] }
    bankStatement(accounts)
    assert.equal(await sync(), true)
    accounts.acc = [second]
    assert.equal(await sync(), true)
    assert.equal(bankRows().length, 2)
  })
}

test("missing references preserve both established identities", async () => {
  const accounts = { acc: [bankCharge("a", "shared"), bankCharge("b", "shared", "5.25")] }
  bankStatement(accounts)
  assert.equal(await sync(), true)
  const original = bankRows()
  accounts.acc = [bankCharge("a"), bankCharge("b", undefined, "5.25")]
  assert.equal(await sync(), true)
  assert.deepEqual(bankRows(), original)
})

test("a stable reference and detail id corroborate a rename", async () => {
  const accounts = { acc: [bankCharge("detail", "stable")] }
  bankStatement(accounts)
  assert.equal(await sync(), true)
  const original = bankRows()
  accounts.acc[0].remittance_information = ["Coffee Madrid"]
  assert.equal(await sync(), true)
  accounts.acc[0].transaction_id = "rotated"
  assert.equal(await sync(), true)
  assert.deepEqual(bankRows(), original)
})

test("promoted statement imports remain idempotent and leave new references available", async () => {
  const accounts = { acc: [] }
  bankStatement(accounts)
  assert.equal(await sync(), true)
  const [account] = rows("SELECT id, household_id householdId FROM financial_account")
  const coffee = { date: date(0), amountMinor: -325, currency: "EUR", description: "Coffee" }
  const repeat = () => insertTransactions(account, [coffee, { ...coffee }], [], undefined, {
    who: { userId: "u1", householdId: "hh", role: "owner", via: "browser" },
  })
  assert.equal(await repeat(), 2)
  accounts.acc = [bankCharge("one", "a"), bankCharge("two", "b")]
  assert.equal(await sync(), true)
  assert.deepEqual(bankRows().map(row => row.external_id).sort(), ["a", "b"])
  assert.equal(await repeat(), 0)
  accounts.acc = [bankCharge("three", "c")]
  assert.equal(await sync(), true)
  assert.equal(bankRows().length, 3)
})

test("a reused reference with a different merchant and amount preserves both purchases", async () => {
  const accounts = { acc: [bankCharge("coffee", "shared")] }
  bankStatement(accounts)
  assert.equal(await sync(), true)
  const [original] = bankRows()
  accounts.acc = [{ ...bankCharge("lunch", "shared", "9.00"), remittance_information: ["Lunch"] }]
  assert.equal(await sync(), true)
  assert.equal(bankRows().length, 2)
  assert.deepEqual(bankRows().find(row => row.id === original.id), original)
})

for (const together of [true, false]) {
  test(`a shared booking correction survives a repeat read (together: ${together})`, async () => {
    const first = { ...bankCharge("first", "shared"), booking_date: date(60) }
    const second = bankCharge("second", "shared", "5.00")
    const accounts = { acc: [first, second] }
    bankStatement(accounts)
    assert.equal(await sync(), true)
    const original = bankRows()
    second.transaction_amount.amount = "6.00"
    second.remittance_information = ["Coffee Madrid"]
    accounts.acc = together ? [second, first] : [second]
    for (let i = 0; i < 2; i++) {
      assert.equal(await sync(), true)
      assert.deepEqual(bankRows(), original.map(row => row.amount_minor === -500 ? { ...row, amount_minor: -600 } : row))
    }
  })
}

test("a second purchase at the same merchant on another day survives a reused reference", async () => {
  const accounts = { acc: [bankCharge("first", "shared")] }
  bankStatement(accounts)
  assert.equal(await sync(), true)
  const [original] = bankRows()
  accounts.acc = [{ ...bankCharge("second", "shared", "9.00"), booking_date: date(1) }]
  assert.equal(await sync(), true)
  assert.equal(bankRows().length, 2)
  assert.deepEqual(bankRows().find(row => row.id === original.id), original)
})

for (const identical of [false, true]) {
  test(`a correction follows its detail id among shared purchases (identical: ${identical})`, async () => {
    const first = bankCharge("first", "shared")
    const second = bankCharge("second", "shared", identical ? "3.25" : "4.00")
    const accounts = { acc: [first, second] }
    bankStatement(accounts)
    assert.equal(await sync(), true)
    sqlite.exec(`UPDATE "transaction" SET note = bank_detail_id`)
    const original = bankRows()
    accounts.acc.reverse()
    assert.equal(await sync(), true)
    accounts.acc.reverse()
    assert.equal(await sync(), true)
    assert.equal(rows(`SELECT count(*) n FROM "transaction" WHERE note != bank_detail_id`)[0].n, 0)
    accounts.acc = [bankCharge("second", "shared", "8.00")]
    assert.equal(await sync(), true)
    assert.deepEqual(bankRows(), original.map(row => row.note === "second" ? { ...row, amount_minor: -800 } : row))
  })
}

test("a corrected amount equal to another purchase follows the detail id", async () => {
  const accounts = { acc: [bankCharge("a", "shared"), bankCharge("b", "shared", "5.00")] }
  bankStatement(accounts)
  assert.equal(await sync(), true)
  sqlite.exec(`UPDATE "transaction" SET note = bank_detail_id`)
  const original = bankRows()
  accounts.acc = [bankCharge("b", "shared")]
  assert.equal(await sync(), true)
  assert.deepEqual(bankRows(), original.map(row => ({ ...row, amount_minor: -325 })))
  assert.equal(rows(`SELECT count(*) n FROM "transaction" WHERE note != bank_detail_id`)[0].n, 0)
})

for (const [label, first, second] of [
  ["missing detail ids on different days", bankCharge(undefined, "shared"),
    { ...bankCharge(undefined, "shared", "5.00"), booking_date: date(1) }],
  ["a repeated detail id at different merchants", { ...bankCharge("same", "shared"), creditor: { name: "Cafe" } },
    { ...bankCharge("same", "shared", "5.00"), creditor: { name: "Deli" } }],
]) {
  test(`shared references preserve purchases with ${label}`, async () => {
    const accounts = { acc: [first] }
    bankStatement(accounts)
    assert.equal(await sync(), true)
    const [original] = bankRows()
    accounts.acc = [second]
    assert.equal(await sync(), true)
    assert.equal(bankRows().length, 2)
    assert.deepEqual(bankRows().find(row => row.id === original.id), original)
  })
}
