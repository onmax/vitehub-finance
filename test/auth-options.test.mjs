import assert from "node:assert/strict"
import test from "node:test"
import { reuseOptions } from "../server/utils/reuse-options.ts"

const setup = () => {
  const calls = []
  const optionsFor = reuseOptions(
    ({ origin, secret }) => ({ origin, secret, hooks: { after: "kept", before: async (call) => (calls.push(call), "answer") } }),
    ({ origin, secret }) => [origin, secret],
  )
  /** Options whose Better Auth instance answered a call, so its hook ran. */
  const answered = async (origin, secret) => {
    const options = optionsFor({ origin, secret })
    assert.equal(await options.hooks.before("call"), "answer")
    return options
  }
  return { calls, optionsFor, answered }
}

test("the same origin and settings get the same options, so Better Auth is built once", async () => {
  const { calls, optionsFor, answered } = setup()
  const first = await answered("https://a.example", "s")
  assert.equal(optionsFor({ origin: "https://a.example", secret: "s" }), first)
  assert.equal(await answered("https://a.example", "s"), first)
  assert.deepEqual(calls, ["call", "call"])
  assert.equal(first.hooks.after, "kept")
})

test("another origin or a new secret gets its own options", async () => {
  const { optionsFor, answered } = setup()
  const first = await answered("https://a.example", "s")
  assert.equal(optionsFor({ origin: "https://b.example", secret: "s" }).origin, "https://b.example")
  assert.equal((await answered("https://a.example", "rotated")).secret, "rotated")
  assert.equal(optionsFor({ origin: "https://a.example", secret: "s" }), first)
})

test("an instance that is still starting is not given to another request", async () => {
  const { optionsFor } = setup()
  const context = { origin: "https://a.example", secret: "s" }
  const starting = optionsFor(context)
  const second = optionsFor(context)
  assert.notEqual(second, starting)
  await second.hooks.before("call")
  await starting.hooks.before("call")
  assert.equal(optionsFor(context), second)
})

test("forged hosts don't pile up: only the last few origins stay", async () => {
  const { optionsFor, answered } = setup()
  const used = await answered("https://used.example", "s")
  const unused = await answered("https://unused.example", "s")
  for (let host = 0; host < 50; host++) {
    await answered(`https://forged-${host}.example`, "s")
    assert.equal(optionsFor({ origin: "https://used.example", secret: "s" }), used)
  }
  assert.notEqual(optionsFor({ origin: "https://unused.example", secret: "s" }), unused)
})
