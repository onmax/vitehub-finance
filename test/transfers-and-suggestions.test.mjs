import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { registerHooks } from "node:module"
import test from "node:test"
import { fileURLToPath } from "node:url"

const aliases = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "@vitehub-finance/banking") return next(new URL("../packages/banking/src/index.ts", import.meta.url).href, context)
    if (specifier.startsWith("#shared/")) return next(new URL(`../shared/${specifier.slice(8)}.ts`, import.meta.url).href, context)
    if ((specifier.startsWith("./") || specifier.startsWith("../")) && !/\.\w+$/.test(specifier) && context.parentURL) {
      const candidate = new URL(`${specifier}.ts`, context.parentURL)
      if (existsSync(fileURLToPath(candidate))) return next(candidate.href, context)
    }
    return next(specifier, context)
  },
})
const { pairTransfers } = await import("../server/utils/transfers-core.ts")
const { suggestRules } = await import("../server/utils/rule-suggestions-core.ts")
aliases.deregister()

test("pairTransfers pairs within PAIR_DAYS, respects privacy, and breaks ties by original row order", () => {
  const rows = [
    {
      id: "out-1", accountId: "a1", ownerId: "u1", private: false, ownerName: "Alex Moreno Ruiz",
      date: "2026-03-10", amountMinor: -10000, currency: "EUR", description: "Transfer to own savings", counterparty: null,
    },
    {
      id: "in-earlier-order", accountId: "a2", ownerId: "u1", private: false, ownerName: "Alex Moreno Ruiz",
      date: "2026-03-11", amountMinor: 10000, currency: "EUR", description: "Deposit", counterparty: null,
    },
    {
      id: "in-later-order", accountId: "a3", ownerId: "u1", private: false, ownerName: "Alex Moreno Ruiz",
      date: "2026-03-09", amountMinor: 10000, currency: "EUR", description: "Deposit", counterparty: null,
    },
    {
      id: "out-far", accountId: "a1", ownerId: "u1", private: false, ownerName: "Alex Moreno Ruiz",
      date: "2026-03-01", amountMinor: -5000, currency: "EUR", description: "Transfer to own savings", counterparty: null,
    },
    {
      id: "in-far", accountId: "a2", ownerId: "u1", private: false, ownerName: "Alex Moreno Ruiz",
      date: "2026-03-06", amountMinor: 5000, currency: "EUR", description: "Deposit", counterparty: null,
    },
    {
      id: "out-private", accountId: "a1", ownerId: "u1", private: true, ownerName: "Alex Moreno Ruiz",
      date: "2026-03-10", amountMinor: -7000, currency: "EUR", description: "Transfer to own savings", counterparty: null,
    },
    {
      id: "in-other-owner", accountId: "a4", ownerId: "u2", private: false, ownerName: "Lucia Garcia Lopez",
      date: "2026-03-10", amountMinor: 7000, currency: "EUR", description: "Deposit", counterparty: null,
    },
  ]
  const pairs = pairTransfers(rows, (minor) => minor)
  assert.deepEqual(pairs.map((p) => [p.out.id, p.in.id]), [["out-1", "in-earlier-order"]])
})

test("pairTransfers matches cross-currency transfers within FX tolerance", () => {
  const rows = [
    {
      id: "out-fx", accountId: "a1", ownerId: "u1", private: false, ownerName: "Alex Moreno Ruiz",
      date: "2026-03-10", amountMinor: -10000, currency: "EUR", description: "Exchanged to USD", counterparty: null,
    },
    {
      id: "in-fx", accountId: "a2", ownerId: "u1", private: false, ownerName: "Alex Moreno Ruiz",
      date: "2026-03-10", amountMinor: 10800, currency: "USD", description: "USD credit", counterparty: null,
    },
  ]
  const toBase = (minor, cur) => (cur === "EUR" ? minor : Math.round(minor * 0.92))
  const pairs = pairTransfers(rows, toBase)
  assert.deepEqual(pairs.map((p) => [p.out.id, p.in.id]), [["out-fx", "in-fx"]])
})

test("pairTransfers keeps repeated amounts in order and considers FX on single and mixed currency days", () => {
  const row = (id, amountMinor, currency = "EUR", date = "2026-03-10") => ({
    id, amountMinor, currency, date, accountId: amountMinor < 0 ? "a" : "b", ownerId: "u", private: false,
    description: "Card payment", counterparty: null, transfer: amountMinor < 0,
  })
  const rows = [
    row("first", -100), row("second", -100), row("third", -100),
    row("near", 99), row("one", 100), row("two", 100),
    row("fx", 200, "USD", "2026-03-11"), row("other", 101, "EUR", "2026-03-11"),
    row("dollars", -400, "USD"), row("euros", 200),
  ]
  const pairs = pairTransfers(rows, (minor, currency) => currency === "USD" ? minor / 2 : minor)
  assert.deepEqual(pairs.map((p) => [p.out.id, p.in.id]), [
    ["dollars", "euros"], ["first", "one"], ["second", "two"], ["third", "fx"],
  ])
})

test("suggestRules finds automatic exclusions and payee filing rules while respecting existing rules and word boundaries", () => {
  const row = (description, counterparty = null, extra = {}) => ({
    description,
    counterparty,
    categoryId: null,
    categorySource: null,
    aiGuessId: null,
    excluded: false,
    excludeSource: null,
    transfer: false,
    ...extra,
  })
  const rows = [
    row("Revolut Spare Change Vault"),
    row("Revolut Spare Change Vault"),
    row("Revolut Spare Change Vault"),
    row("Card payment", "Acme Coffee", { categoryId: "cat-coffee", categorySource: "manual" }),
    row("Card payment", "Acme Coffee", { categoryId: "cat-coffee", categorySource: "manual" }),
    row("Card payment", "Acme Coffee"),
    row("MyAcme Coffee Shop"),
    row("Card payment", "Covered Shop"),
    row("Card payment", "Covered Shop"),
    row("Card payment", "Covered Shop"),
    row("Transfer", "Alex Moreno"),
    row("Transfer", "Alex Moreno"),
    row("Transfer", "Alex Moreno"),
  ]
  const rules = [{ match: "covered shop", categoryId: "cat-covered" }]
  const suggestions = suggestRules(rows, rules, new Set(), ["Alex Moreno Ruiz"])
  assert.deepEqual(suggestions, [
    { key: "exclude:spare change", kind: "exclude", match: "spare change", categoryId: null, because: "automatic", count: 3, example: "Revolut Spare Change Vault" },
    { key: "file:acme coffee", kind: "file", match: "acme coffee", categoryId: "cat-coffee", because: "manual", count: 3, example: "Card payment" },
  ])
})
