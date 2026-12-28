// Daily balance series from sparse snapshots.

/**
 * One value per day in `dates`: the latest snapshot on or before that day, so a day without a sync carries the last
 * known balance forward. `snapshots` are in date order. `initial` is the balance before the first day (the last
 * snapshot ahead of the window); days before any known value are null.
 */
export function carryForward(snapshots: Array<{ date: string; balanceMinor: number }>, dates: string[], initial: number | null = null) {
  let index = 0
  let value = initial
  return dates.map((date) => {
    while (index < snapshots.length && snapshots[index]!.date <= date) value = snapshots[index++]!.balanceMinor
    return { date, value }
  })
}

/**
 * The household's net worth per day from each account's daily values in one currency (null before its first known
 * balance), aligned with `dates`. Days before any account had a balance are 0. After that, an account whose balances
 * start later counts its first known one on the days before: nothing says what it held before it was connected, and
 * counting 0 would show connecting it as growth. The change across the series is then each account's change since its
 * first known balance. An account whose history was rebuilt (a bank's transactions, a wallet's) starts where that
 * history starts, at what it held before it, so real deposits still show.
 */
export function netWorthSeries(dates: string[], accounts: Array<Array<number | null>>) {
  const firsts = accounts.map((values) => values.findIndex((value) => value !== null))
  const known = firsts.filter((index) => index !== -1)
  const start = known.length ? Math.min(...known) : dates.length
  return dates.map((date, day) => ({
    date,
    valueMinor:
      day < start ? 0 : accounts.reduce((sum, values, account) => (firsts[account] === -1 ? sum : sum + (values[day] ?? values[firsts[account]!]!)), 0),
  }))
}
