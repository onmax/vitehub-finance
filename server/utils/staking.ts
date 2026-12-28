// A crypto account's staking: what the provider read (server/providers/crypto.ts), stored as it came, and the summary
// the account page and agents read. Nothing here sets a balance: the holdings already count every staked coin, and
// rewards sit inside them. Values in money are today's price for the coins, not what they were worth when they arrived.
import { and, asc, eq, inArray, isNotNull, sql, type SQL } from "drizzle-orm"
import { db } from "vite-hub/database"
import { formatUnits, summarizeStaking, type StakingEventKind, type StakingLedger } from "@vitehub-finance/crypto"
import { currencyDigits, toMinor } from "#shared/money"
import type { Overview, StakingView } from "#shared/api"
import { stakingEvent, stakingPosition, transaction } from "../databases/default"
import type { Converter } from "./accounts"
import { guardedRows } from "./batch"
import { chunks } from "./finance-lifecycle"
import type { Member } from "./identity"
import { quotes } from "./prices"

// Each chunk is one JSON parameter: about 300 KB, well under D1's 2 MB limit for a value.
const EVENT_CHUNK = 1000
/** The newest events the account page lists; the totals count all of them. */
const LISTED_EVENTS = 200

/**
 * Replaces an account's staking with a fresh, complete read. The ledger is summarized first, so two events with one id
 * (one source contradicting itself) fail before anything is written, and duplicates are written once. Events already
 * stored as they came are left alone, since most of a wallet's history is the same on every sync.
 */
export async function saveStaking(accountId: string, ledger: StakingLedger, guard?: SQL) {
  const { events } = summarizeStaking(ledger)
  const { position } = ledger
  const row = {
    chain: ledger.asset.chain,
    symbol: ledger.asset.symbol,
    decimals: ledger.asset.decimals,
    validator: position.validator,
    validatorListed: ledger.validatorListed,
    liquid: String(position.liquid),
    active: String(position.active),
    inactive: String(position.inactive),
    retired: String(position.retired),
    observedAt: position.observedAt,
    coverageFrom: ledger.from,
    coverageTo: ledger.to,
    notes: JSON.stringify(ledger.notes),
  }
  const positionKeys = [
    "accountId", "chain", "symbol", "decimals", "validator", "validatorListed", "liquid", "active", "inactive",
    "retired", "observedAt", "coverageFrom", "coverageTo", "notes",
  ] as const
  const insert = guard
    ? db.insert(stakingPosition, ...positionKeys).select(guardedRows(stakingPosition, positionKeys, [{ accountId, ...row }], guard))
    : db.insert(stakingPosition).values({ accountId, ...row })
  const current = guard ?? sql`true`
  const stale = [sql`${stakingEvent.accountId} = ${accountId}`, current]
  const upserts = []
  for (let index = 0; index < events.length; index += EVENT_CHUNK) {
    const chunk = events.slice(index, index + EVENT_CHUNK)
    stale.push(sql`${stakingEvent.id} not in (select value from json_each(${JSON.stringify(chunk.map((event) => event.id))}))`)
    const values = chunk.map((event) => ({ ...event, atoms: String(event.atoms) }))
    upserts.push(db.run(sql`
      insert into ${stakingEvent} (account_id, id, at, kind, atoms, counterparty, evidence)
      select ${accountId}, value ->> 'id', value ->> 'at', value ->> 'kind', value ->> 'atoms', value ->> 'counterparty', value ->> 'evidence'
      from json_each(${JSON.stringify(values)}) where ${current}
      on conflict(account_id, id) do update set at = excluded.at, kind = excluded.kind, atoms = excluded.atoms,
        counterparty = excluded.counterparty, evidence = excluded.evidence
      where (at, kind, atoms, counterparty, evidence)
        is not (excluded.at, excluded.kind, excluded.atoms, excluded.counterparty, excluded.evidence)
    `))
  }
  // D1 runs a batch in one transaction, so a failed chunk rolls back the position update and event delete.
  await db.batch([
    insert.onConflictDoUpdate({ target: stakingPosition.accountId, set: row }),
    db.delete(stakingEvent).where(and(...stale)),
    ...upserts,
  ])
}

/**
 * The events `who` may see: for anyone but the account's owner, none whose transaction the owner hid. An event's id is
 * `<transaction hash>:value` or `<transaction hash>:fee`, and a wallet transaction keeps its hash in `externalId`;
 * restakes (`restake:<digest>`) and moves into and out of staking have no transaction, so they always stay.
 */
async function eventVisibility(sharedIds: string[]) {
  const hidden = sharedIds.length
    ? await db
        .select({ accountId: transaction.accountId, hash: transaction.externalId })
        .from(transaction)
        .where(and(inArray(transaction.accountId, sharedIds), eq(transaction.hidden, true), isNotNull(transaction.externalId)))
    : []
  const hashes = new Map<string, Set<string>>()
  for (const { accountId, hash } of hidden) {
    if (!hashes.has(accountId)) hashes.set(accountId, new Set())
    hashes.get(accountId)!.add(hash!)
  }
  return ({ accountId, id }: { accountId: string; id: string }) =>
    id.startsWith("restake:") || !hashes.get(accountId)?.has(id.includes(":") ? id.slice(0, id.lastIndexOf(":")) : id)
}

async function visibleEvents(who: Pick<Member, "userId">, account: { id: string; ownerId: string }) {
  const eventsQuery = db.select().from(stakingEvent).where(eq(stakingEvent.accountId, account.id)).orderBy(asc(stakingEvent.at))
  if (who.userId === account.ownerId) return eventsQuery
  const [rows, visible] = await Promise.all([eventsQuery, eventVisibility([account.id])])
  return rows.filter(visible)
}

type StakingAccount = { id: string; ownerId: string; name: string; currency: string }

/** Only positions and identified rewards for the already visible accounts. Both are included in net worth. */
export async function stakingOverview(who: Pick<Member, "userId">, accounts: StakingAccount[], convert: Converter): Promise<Overview["staking"]> {
  const byId = new Map(accounts.map((account) => [account.id, account]))
  const positions = (await Promise.all(chunks([...byId.keys()]).map((ids) =>
    db.select().from(stakingPosition).where(inArray(stakingPosition.accountId, ids)),
  ))).flat()
  const currencyOf = (position: typeof stakingPosition.$inferSelect) => byId.get(position.accountId)!.currency
  const currencies = Map.groupBy(positions, currencyOf)
  const prices = new Map<string, Record<string, number | null>>()
  const rewards = new Map<string, bigint>()
  await Promise.all([
    ...Array.from(currencies, async ([currency, group]) => {
      prices.set(currency, await quotes(group.map((position) => position.symbol), currency))
    }),
    ...chunks(positions).map(async (group) => {
      const ids = group.map((position) => position.accountId)
      const [events, visible] = await Promise.all([
        db.select({ accountId: stakingEvent.accountId, id: stakingEvent.id, atoms: stakingEvent.atoms, at: stakingEvent.at })
          .from(stakingEvent)
          .where(and(inArray(stakingEvent.accountId, ids), inArray(stakingEvent.kind, ["reward_paid", "reward_restaked"]))),
        eventVisibility(ids.filter((id) => byId.get(id)!.ownerId !== who.userId)),
      ])
      // Stored ids are unique per account. Keep the same half-open interval as summarizeStaking.
      const coverage = new Map(group.map((row) => [row.accountId, { from: Date.parse(row.coverageFrom), to: Date.parse(row.coverageTo) }]))
      for (const event of events) {
        const { from, to } = coverage.get(event.accountId)!
        const at = Date.parse(event.at)
        if (!visible(event) || !(at >= from && at < to)) continue
        const atoms = BigInt(event.atoms)
        if (atoms < 0n) throw new RangeError(`Staking event ${event.id} has a negative amount.`)
        rewards.set(event.accountId, (rewards.get(event.accountId) ?? 0n) + atoms)
      }
    }),
  ])
  return positions.map((position) => {
    const { accountId, symbol, decimals, validatorListed } = position
    const account = byId.get(accountId)!
    const price = prices.get(account.currency)![symbol.toUpperCase()]
    const staked = formatUnits(BigInt(position.active) + BigInt(position.inactive) + BigInt(position.retired), decimals)
    return {
      accountId,
      accountName: account.name,
      symbol,
      staked,
      stakedValueMinor: price == null ? null : convert(toMinor(Number(staked) * price, account.currency), account.currency),
      rewards: formatUnits(rewards.get(accountId) ?? 0n, decimals),
      validatorListed,
    }
  })
}

/**
 * An account's staking as `who` may see it, or null when it has none. Amounts are exact decimal strings of coins;
 * `values` are the same amounts at today's price in `currency` (minor units), null when no price is known. Events of a
 * transaction the owner hid are left out before anything is summed (`visibleEvents`); the position is the balance,
 * which counts them like a bank's balance counts a hidden payment.
 */
export async function stakingView(
  who: Pick<Member, "userId">,
  account: { id: string; ownerId: string },
  currency: string,
): Promise<StakingView | null> {
  const [position] = await db.select().from(stakingPosition).where(eq(stakingPosition.accountId, account.id)).limit(1)
  if (!position) return null
  const [rows, priceMap] = await Promise.all([visibleEvents(who, account), quotes([position.symbol], currency)])
  const ledger: StakingLedger = {
    asset: { chain: position.chain, symbol: position.symbol, decimals: position.decimals },
    address: "",
    from: position.coverageFrom,
    to: position.coverageTo,
    position: {
      liquid: BigInt(position.liquid),
      active: BigInt(position.active),
      inactive: BigInt(position.inactive),
      retired: BigInt(position.retired),
      validator: position.validator,
      observedAt: position.observedAt,
    },
    events: rows.map((row) => ({ id: row.id, at: row.at, kind: row.kind as StakingEventKind, atoms: BigInt(row.atoms), counterparty: row.counterparty, evidence: row.evidence })),
    validatorListed: position.validatorListed,
    notes: JSON.parse(position.notes) as string[],
  }
  const summary = summarizeStaking(ledger)
  const coins = (atoms: bigint) => formatUnits(atoms, position.decimals)
  const price = priceMap[position.symbol.toUpperCase()] ?? null
  const scale = 10 ** currencyDigits(currency)
  // Coins times today's price, in minor units. Display only: the exact amounts stay the strings above.
  const value = (atoms: bigint) => (price === null ? null : Math.round(Number(coins(atoms)) * price * scale))
  const totals = Object.entries(summary.totals) as Array<[keyof typeof summary.totals, bigint]>
  return {
    chain: position.chain,
    symbol: position.symbol,
    validator: position.validator,
    validatorListed: position.validatorListed,
    observedAt: position.observedAt,
    coverage: { from: position.coverageFrom, to: position.coverageTo },
    amounts: Object.fromEntries(totals.map(([key, atoms]) => [key, coins(atoms)])) as StakingView["amounts"],
    values: price === null ? null : (Object.fromEntries(totals.map(([key, atoms]) => [key, value(atoms)])) as StakingView["values"]),
    price: price === null ? null : { perUnit: price, currency },
    monthly: summary.monthly.map((month) => ({
      month: month.month,
      paid: coins(month.paid),
      restaked: coins(month.restaked),
      total: coins(month.paid + month.restaked),
      valueMinor: value(month.paid + month.restaked),
    })),
    senders: summary.senders.map((sender) => ({ address: sender.address, amount: coins(sender.atoms) })),
    events: summary.events
      .slice(-LISTED_EVENTS)
      .reverse()
      .map((event) => ({ id: event.id, at: event.at, kind: event.kind, amount: coins(event.atoms), counterparty: event.counterparty, evidence: event.evidence })),
    eventCount: summary.events.length,
    unknown: summary.unknown,
    notes: ledger.notes,
  }
}
