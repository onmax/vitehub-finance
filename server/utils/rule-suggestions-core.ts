// Rules worth adding, found in a household's own transactions, and what "apply to similar" matches on. Pure (no
// database); server/api/rules/suggestions.get.ts loads the rows and rules it reads.
import type { RuleSuggestion } from "../../shared/api"
import { compileRules, isWordChar, ruleActionsFromHaystack, startsWord, type Rule } from "../providers/dedupe"
import { normalizedWords } from "./recurring-core"

/**
 * What "apply to similar" matches on: the counterparty when the bank names one, else the description's first
 * meaningful words (up to three in a row, skipping card masks, dates, and payment words), as they appear in it.
 */
export function similarMatch(row: { description: string; counterparty: string | null }) {
  const counterparty = row.counterparty?.trim().toLowerCase()
  if (counterparty && counterparty.length >= 3) return counterparty
  const text = row.description.toLowerCase()
  const tokens = [...text.matchAll(/\S+/g)].map((match) => ({
    start: match.index,
    end: match.index + match[0].length,
    meaningful: !/\d/.test(match[0]) && normalizedWords(match[0]).length > 0,
  }))
  const first = tokens.findIndex((token) => token.meaningful)
  if (first < 0) return null
  let last = first
  while (last + 1 < tokens.length && last - first < 2 && tokens[last + 1]!.meaningful) last++
  const match = text.slice(tokens[first]!.start, tokens[last]!.end).replace(/[.,;:]+$/, "")
  return match.length >= 3 ? match : null
}

/**
 * Moves banks make on their own, which clutter the list without being spending: round-ups into savings, Revolut's
 * spare change and currency exchanges. Specific phrases only, since an excluding rule hides what it matches.
 */
const AUTOMATIC_MOVES = [
  "spare change",
  "round up",
  "round-up",
  "roundup",
  "redondeo",
  "arrondi",
  "aufrundung",
  "exchanged to",
]

interface SuggestionRow {
  description: string
  counterparty: string | null
  categoryId: string | null
  categorySource: "rule" | "ai" | "manual" | null
  aiGuessId: string | null
  excluded: boolean
  excludeSource: "rule" | "manual" | null
  /** One side of a detected move between the household's accounts. */
  transfer: boolean
}

/** Rows a suggestion needs before it's worth a rule. */
const MIN_ROWS = 3
/** At most this many suggestions at once, the ones that would match the most first. */
const MAX_SUGGESTIONS = 8

const plain = (text: string) => text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase()

function compilePeople(people: string[]) {
  const compiled: Array<{ first: string; rest: string[] }> = []
  for (const person of people) {
    const parts = plain(person)
      .split(/\s+/)
      .filter((part) => part.length >= 3)
    const [first, ...rest] = parts
    if (first !== undefined) compiled.push({ first, rest })
  }
  return compiled
}

/**
 * Whether `match` names one of `people` (the household's members): their first name and another word of their name (or
 * the first name alone, for a one-word name). Money between members isn't a payee to file; a relative who shares their
 * surnames is.
 */
function namesSomeone(match: string, people: Array<{ first: string; rest: string[] }>) {
  if (!people.length) return false
  const words = new Set(plain(match).split(/[^\p{L}\p{N}]+/u))
  return people.some(({ first, rest }) => words.has(first) && (!rest.length || rest.some((part) => words.has(part))))
}

const haystack = (row: Pick<SuggestionRow, "description" | "counterparty">) => `${row.description.toLowerCase()}\n${(row.counterparty ?? "").toLowerCase()}`

/** The most common value and its share of `values`. */
function top(values: string[]) {
  const counts = new Map<string, number>()
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1)
  const [value, count] = [...counts].sort((a, b) => b[1] - a[1])[0] ?? [null, 0]
  return { value, count, share: values.length ? count / values.length : 0 }
}

/**
 * Rules the household's transactions call for, not yet covered by `rules` or dismissed:
 * - exclude: at least MIN_ROWS rows from an AUTOMATIC_MOVES phrase that no rule excludes and no one showed by hand;
 * - file: a payee (`similarMatch`) seen at least MIN_ROWS times that no rule files, under the category people picked
 *   by hand for it (at least twice, 80% agreeing), else the one AI picked or guessed for most (60%) of its rows, else
 *   none, for people to pick, when at least MIN_ROWS are uncategorized. Moves between accounts are left out (transfer
 *   detection files them), and so is money between `people`, the household's members.
 * Each one counts the rows its rule would match.
 */
export function suggestRules(rows: SuggestionRow[], rules: Rule[], dismissed: Set<string>, people: string[] = []): RuleSuggestion[] {
  const texts = rows.map(haystack)
  const compiledRules = compileRules(rules)
  const compiledPeople = compilePeople(people)
  const actionsCache: Array<{ categoryId: string | null; exclude: boolean } | undefined> = Array(rows.length)
  const actionsFor = (index: number) => (actionsCache[index] ??= ruleActionsFromHaystack(compiledRules, texts[index]!))

  // Index every 3-char prefix that begins at a word start so each phrase/payee only inspects matching rows.
  const prefixIndex = new Map<string, number[]>()
  for (let i = 0; i < texts.length; i++) {
    const text = texts[i]!
    for (let pos = 0; pos + 3 <= text.length; pos++) {
      if (pos !== 0 && isWordChar(text[pos - 1]!)) continue
      const prefix = text.slice(pos, pos + 3)
      let list = prefixIndex.get(prefix)
      if (!list) {
        list = []
        prefixIndex.set(prefix, list)
      }
      if (list[list.length - 1] !== i) list.push(i)
    }
  }

  const matchingIndices = (match: string) => {
    const out: number[] = []
    if (match.length >= 3) {
      const candidates = prefixIndex.get(match.slice(0, 3))
      if (!candidates) return out
      for (const index of candidates) if (startsWord(texts[index]!, match)) out.push(index)
      return out
    }
    for (let index = 0; index < texts.length; index++) if (startsWord(texts[index]!, match)) out.push(index)
    return out
  }

  const suggestions: RuleSuggestion[] = []

  for (const phrase of AUTOMATIC_MOVES) {
    const key = `exclude:${phrase}`
    if (dismissed.has(key)) continue
    const matched = matchingIndices(phrase)
    if (matched.some((index) => rows[index]!.excludeSource === "manual" && !rows[index]!.excluded)) continue
    const open = matched.filter((index) => !actionsFor(index).exclude).map((index) => rows[index]!)
    if (open.length < MIN_ROWS) continue
    suggestions.push({ key, kind: "exclude", match: phrase, categoryId: null, because: "automatic", count: open.length, example: open[0]!.description })
  }

  const payees = new Map<string, SuggestionRow[]>()
  for (const row of rows) {
    if (row.transfer) continue
    const match = similarMatch(row)
    if (!match) continue
    let group = payees.get(match)
    if (!group) {
      group = []
      payees.set(match, group)
    }
    group.push(row)
  }
  for (const [match, group] of payees) {
    const key = `file:${match}`
    if (group.length < MIN_ROWS || dismissed.has(key) || AUTOMATIC_MOVES.some((phrase) => match.includes(phrase)) || namesSomeone(match, compiledPeople)) continue
    const matched = matchingIndices(match)
    const open = matched.filter((index) => !rows[index]!.transfer && !actionsFor(index).categoryId).map((index) => rows[index]!)
    if (open.length < MIN_ROWS) continue
    const manual = top(open.filter((row) => row.categorySource === "manual" && row.categoryId).map((row) => row.categoryId!))
    const ai = top(open.map((row) => (row.categorySource === "ai" ? row.categoryId : row.categoryId ? null : row.aiGuessId)).filter((id): id is string => Boolean(id)))
    const uncategorized = open.filter((row) => !row.categoryId).length
    const suggest = (categoryId: string | null, because: RuleSuggestion["because"]) =>
      suggestions.push({ key, kind: "file", match, categoryId, because, count: open.length, example: open[0]!.description })
    // Rows people filed by hand, or AI did, already have their category; a rule files the next ones at once.
    if (manual.count >= 2 && manual.share >= 0.8) suggest(manual.value, "manual")
    else if (ai.count >= MIN_ROWS && ai.count / open.length >= 0.6) suggest(ai.value, "ai")
    else if (uncategorized >= MIN_ROWS) suggest(null, "repeats")
  }
  return suggestions.sort((a, b) => b.count - a.count).slice(0, MAX_SUGGESTIONS)
}
