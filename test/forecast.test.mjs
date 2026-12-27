import assert from "node:assert/strict"
import { registerHooks } from "node:module"
import test from "node:test"
import { addDay, applyScenario, NO_SCENARIO, scenarioSafety } from "../shared/forecast.ts"

test("a monthly expense returns to the 31st after February and stops on its end date", () => {
  const today = "2028-01-31"
  const days = Array.from({ length: 91 }, (_, index) => ({
    date: addDay(today, index), balanceMinor: 50000, lowMinor: 49000, highMinor: 51000,
  }))
  const forecast = {
    today, days, startMinor: 50000, variableMonthlyMinor: 0, movedMonthlyMinor: 0,
    accounts: [{ id: "bank", kind: "checking", balanceMinor: 50000 }],
    accountDays: { bank: days },
    series: [],
    payments: [],
  }
  const result = applyScenario(forecast, {
    ...NO_SCENARIO,
    events: [{
      id: "rent", name: "Rent", accountId: "bank", kind: "expense", amountMinor: 10000,
      date: today, cadence: "monthly", endDate: "2028-03-31",
    }],
  })

  assert.deepEqual(result.payments.map(payment => payment.date), ["2028-01-31", "2028-02-29", "2028-03-31"])
  assert.deepEqual(result.months.map(month => month.billsMinor), [10000, 10000, 10000, 0])
  assert.equal(result.accounts[0].endMinor, 20000)
  assert.equal(result.days.at(-1).balanceMinor, 20000)
})

test("forecast history combines splits before taking the last transaction per day in each series", async () => {
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      return next(specifier.startsWith(".") && !specifier.endsWith(".ts") ? specifier + ".ts" : specifier, context)
    },
  })
  const { buildForecast } = await import("../server/utils/forecast-core.ts").finally(() => hooks.deregister())
  const series = ["a", "b", "c"].map(accountId => ({
    id: accountId, accountId, key: "out:rent", kind: "bill", amountMinor: -100,
    nextDate: "2028-04-01", cadence: "monthly", status: "confirmed",
  }))
  const row = (accountId, date, amountMinor, transactionId) => ({
    accountId, date, amountMinor, transactionId, key: "out:rent", transfer: false,
  })
  const result = buildForecast({
    today: "2028-04-01", months: 1, since: "2028-01-01", history: [], series,
    accounts: series.map(({ id }) => ({ id, kind: "checking", balanceMinor: 1000 })),
    rows: [
      row("a", "2028-03-01", -300),
      row("a", "2028-02-01", -900),
      row("a", "2028-02-01", -150, "split"),
      row("b", "2028-02-01", -400),
      row("a", "2028-01-01", -100),
      row("a", "2028-02-01", -50, "split"),
    ],
  })
  assert.deepEqual(result.series.map(s => [s.occurrences, s.dayRange, s.amountMinor]), [
    [3, 0, -200], [1, 0, -100], [0, 0, -100],
  ])
  assert.equal(result.days[0].balanceMinor, 2600)
})

test("reserve and goal edits reuse the same plan and stress cash without counting card debt", () => {
  const today = "2028-01-01"
  const days = [0, 1].map(index => ({
    date: addDay(today, index), balanceMinor: 600, lowMinor: 600 - index * 100, highMinor: 600 + index * 100,
  }))
  const forecast = {
    today, days, startMinor: 600, variableMonthlyMinor: 0, movedMonthlyMinor: 0,
    accounts: [{ id: "bank", kind: "checking", balanceMinor: 1000 }, { id: "card", kind: "credit", balanceMinor: -400 }],
    accountDays: {
      bank: days.map(day => ({ ...day, balanceMinor: 1000 })),
      card: days.map(day => ({ ...day, balanceMinor: -400 })),
    },
    series: [], payments: [],
  }
  const plan = applyScenario(forecast, { ...NO_SCENARIO, oneOff: { date: today, amountMinor: 100 } })
  const goals = [{ accountId: "bank", allocatedMinor: 100 }]
  const safe = scenarioSafety(plan, { minimumReserveMinor: 700 }, goals)
  assert.equal(safe.cashRiskDate, null)
  assert.equal(safe.safety.availableMinor, 100)
  const risk = scenarioSafety(plan, { minimumReserveMinor: 701 }, goals)
  assert.equal(risk.cashRiskDate, "2028-01-02")
  assert.equal(risk.accountSafety.length, 1)
  const unprotected = scenarioSafety(plan, { minimumReserveMinor: 701, protectGoals: false }, goals)
  assert.equal(unprotected.cashRiskDate, null)
  assert.equal(unprotected.safety.availableMinor, 199)
  assert.equal(plan.days.at(-1).balanceMinor, 500)
})
