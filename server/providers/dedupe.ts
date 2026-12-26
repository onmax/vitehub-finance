// What makes a transaction "the same one" across fetches, and the rules that categorize new ones. Pure logic, so the
// sync engine, the CSV import, and the tests share it.
import { movementKey } from "../../shared/import.ts"
export { decimalToMinor } from "@vitehub-finance/banking"

const toHex = (bytes: Uint8Array) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("")
const sha256 = async (text: string) => new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)))

/**
 * One dedupe key per row, in order. A provider id wins (`id:<id>`); without one, a hash of date|amount|description|n,
 * where n counts identical rows earlier in the same fetch, so two equal coffees on one day stay two rows and a refetch of
 * the same window yields the same keys.
 */
export async function dedupeKeys(
  rows: Array<{ externalId?: string | null; date: string; amountMinor: number; description: string; occurrence?: number }>,
) {
  const seen = new Map<string, number>()
  const keys: string[] = []
  for (const row of rows) {
    if (row.externalId) {
      keys.push(`id:${row.externalId}`)
      continue
    }
    const base = movementKey(row.date, row.amountMinor, row.description)
    const n = seen.get(base) ?? row.occurrence ?? 0
    seen.set(base, n + 1)
    keys.push(`h:${toHex(await sha256(`${base}|${n}`)).slice(0, 32)}`)
  }
  return keys
}

/** `YYYY-MM-DD` and a real calendar day. */
export function isDate(value: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const date = new Date(`${value}T00:00:00Z`)
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value
}

export interface Rule {
  match: string
  /** The category it files matches under, or null for a rule that only excludes. */
  categoryId: string | null
  /** Matches are excluded too: out of the lists and every total. */
  exclude?: boolean
}

/**
 * `text` lowercased, and as SQLite's `lower()` leaves text in capitals: it lowercases only ASCII, so "LØNOVERFØRSEL"
 * becomes "lØnoverfØrsel" and only the second form finds it.
 */
export function sqliteLowerForms(text: string) {
  const lower = text.toLowerCase()
  const capitals = lower.replace(/[^\x00-\x7f]/g, (char) => char.toUpperCase())
  return capitals === lower ? [lower] : [lower, capitals]
}

const WORD_CHAR = /[\p{L}\p{N}]/u

export function isWordChar(char: string) {
  const code = char.charCodeAt(0)
  if (code < 128) return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122)
  return WORD_CHAR.test(char)
}

/** Whether `needle` starts a word in `haystack` (both lowercase): "fee" matches "Bank fee", not "Coffee". */
export function startsWord(haystack: string, needle: string) {
  for (let index = haystack.indexOf(needle); index !== -1; index = haystack.indexOf(needle, index + 1))
    if (index === 0 || !isWordChar(haystack[index - 1]!)) return true
  return false
}

export interface CompiledRule {
  needle: string
  length: number
  categoryId: string | null
  exclude: boolean
}

type RuleSnapshot = readonly Readonly<Rule>[]

export function compileRules(rules: RuleSnapshot): CompiledRule[] {
  const compiled: CompiledRule[] = []
  for (const rule of rules) {
    const needle = rule.match.toLowerCase()
    if (needle.trim() === "") continue
    compiled.push({ needle, length: rule.match.length, categoryId: rule.categoryId, exclude: Boolean(rule.exclude) })
  }
  return compiled
}

export function ruleActionsFromHaystack(rules: CompiledRule[], haystack: string) {
  let categoryId: string | null = null
  let bestLength = -1
  let exclude = false
  for (const rule of rules) {
    if (!startsWord(haystack, rule.needle)) continue
    if (rule.exclude) exclude = true
    if (rule.categoryId && rule.length > bestLength) {
      categoryId = rule.categoryId
      bestLength = rule.length
    }
  }
  return { categoryId, exclude }
}

type RankedRule = CompiledRule & { order: number }

interface RuleNode {
  next: Map<string, RuleNode>
  filer?: RankedRule
  exclude?: boolean
}

function indexRules(rules: RuleSnapshot) {
  const root: RuleNode = { next: new Map() }
  for (const [order, rule] of compileRules(rules).entries()) {
    let node = root
    for (let i = 0; i < rule.needle.length; i++) {
      const char = rule.needle[i]!
      let child = node.next.get(char)
      if (!child) {
        child = { next: new Map() }
        node.next.set(char, child)
      }
      node = child
    }
    if (rule.exclude) node.exclude = true
    if (rule.categoryId && (!node.filer || rule.length > node.filer.length)) node.filer = { ...rule, order }
  }
  return (text: string) => {
    let best: RankedRule | undefined
    let exclude = false
    for (let start = 0; start < text.length; start++) {
      if (start && isWordChar(text[start - 1]!)) continue
      let node = root.next.get(text[start]!)
      for (let i = start + 1; node; i++) {
        if (node.exclude) exclude = true
        const rule = node.filer
        if (rule && (!best || rule.length > best.length || (rule.length === best.length && rule.order < best.order))) best = rule
        if (i === text.length) break
        node = node.next.get(text[i]!)
      }
    }
    return { categoryId: best?.categoryId ?? null, exclude }
  }
}

// Sync, imports and rule removal each read a fresh snapshot. Keep small lists and short
// batches on the linear path to avoid building a prefix tree for just a few matches.
const indexes = new WeakMap<RuleSnapshot, ReturnType<typeof indexRules> | number>()

/**
 * What the rules do to a row. A rule matches when its `match` (case-insensitive) starts a word in the description or
 * counterparty, and each rule does its own part: the longest matching rule with a category gives the category, and any
 * matching rule that excludes excludes it. server/utils/categorize.ts `ruleMatches` does the bulk update in SQL and takes
 * fewer characters before a match (see there).
 */
export function ruleActions(rules: RuleSnapshot, row: { description: string; counterparty?: string | null }) {
  const haystack = `${row.description.toLowerCase()}\n${(row.counterparty ?? "").toLowerCase()}`
  if (rules.length >= 32) {
    const index = indexes.get(rules)
    if (typeof index === "function") return index(haystack)
    if (index === 32) {
      const match = indexRules(rules)
      indexes.set(rules, match)
      return match(haystack)
    }
    indexes.set(rules, (index ?? 0) + 1)
  }
  let filer: Rule | null = null
  let exclude = false
  for (const rule of rules) {
    const needle = rule.match.toLowerCase()
    if (needle.trim() === "" || !startsWord(haystack, needle)) continue
    if (rule.exclude) exclude = true
    if (rule.categoryId && (!filer || rule.match.length > filer.match.length)) filer = rule
  }
  return { categoryId: filer?.categoryId ?? null, exclude }
}

/** The category the matching rules give a row, or null. */
export const categorize = (rules: Rule[], row: { description: string; counterparty?: string | null }) => ruleActions(rules, row).categoryId
