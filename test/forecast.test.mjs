import assert from "node:assert/strict"
import test from "node:test"
import { addDay, applyScenario, NO_SCENARIO } from "../shared/forecast.ts"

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
