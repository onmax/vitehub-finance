import assert from "node:assert/strict"
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { registerHooks } from "node:module"
import { DatabaseSync } from "node:sqlite"
import test from "node:test"
import { drizzle } from "drizzle-orm/d1"

const sqlite = new DatabaseSync(":memory:")
const migrations = new URL("../server/databases/default/migrations/", import.meta.url)
for (const entry of readdirSync(migrations).sort()) {
  const file = new URL(`${entry}/migration.sql`, migrations)
  if (existsSync(file)) sqlite.exec(readFileSync(file, "utf8"))
}

const queries = []
const statement = (sql, bound = []) => ({
  bind: (...params) => statement(sql, params),
  raw: async () => {
    queries.push({ sql, bound })
    const prepared = sqlite.prepare(sql)
    prepared.setReturnArrays(true)
    return prepared.all(...bound)
  },
})
globalThis.__CONNECTED_AGENTS_DB__ = drizzle({ prepare: (sql) => statement(sql) })

const mocks = {
  h3: "export const defineHandler = (handler) => handler",
  "vite-hub/database": "export const db = globalThis.__CONNECTED_AGENTS_DB__; export const defineDatabase = (x) => x",
  "../../utils/identity": "export const requireMember = async () => ({ userId: 'me' })",
}
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier in mocks) return { url: `data:text/javascript,${encodeURIComponent(mocks[specifier])}`, shortCircuit: true }
    if (specifier.startsWith(".") && !/\.\w+$/.test(specifier)) {
      const file = new URL(`${specifier}.ts`, context.parentURL)
      return next(existsSync(file) ? file.href : new URL(`${specifier}/index.ts`, context.parentURL).href, context)
    }
    return next(specifier, context)
  },
})
const { default: listAgents } = await import("../server/api/agents/index.get.ts")
hooks.deregister()

const consent = sqlite.prepare("insert into oauth_consent (id, client_id, user_id, scopes, created_at) values (?, ?, ?, '[]', ?)")
const token = sqlite.prepare("insert into oauth_refresh_token (id, token, client_id, user_id, scopes, created_at) values (?, ?, ?, ?, '[]', ?)")
sqlite.exec("insert into oauth_client (id, client_id, name, redirect_uris) values ('c', 'shared', 'Claude', '[]')")
consent.run("mine", "shared", "me", 100)
consent.run("unused", "gone", "me", 200)
consent.run("theirs", "shared", "someone", 300)
for (const [user, at] of [["me", 1000], ["me", 3000], ["me", 2000], ["someone", 9000]]) token.run(`${user}${at}`, `${user}${at}`, "shared", user, at)

test("lists only my agents, each with my own newest renewal", async () => {
  assert.deepEqual(await listAgents({}), [
    { id: "unused", name: "MCP client", uri: null, connectedAt: 200, lastSeenAt: null },
    { id: "mine", name: "Claude", uri: null, connectedAt: 100, lastSeenAt: 3000 },
  ])
})

test("looks up each agent's renewals without reading the person's other tokens", async () => {
  queries.length = 0
  await listAgents({})
  const plan = queries.flatMap(({ sql, bound }) => sqlite.prepare(`explain query plan ${sql}`).all(...bound)).map((row) => row.detail)
  assert.ok(plan.some((step) => /oauth_refresh_token USING COVERING INDEX \w+ \(user_id=\? AND client_id=\?\)/.test(step)), plan.join("\n"))
})
