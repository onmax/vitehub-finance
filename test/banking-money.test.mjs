import assert from "node:assert/strict"
import test from "node:test"
import { decimalToMinor } from "../packages/banking/src/money.ts"

test("bank rows reuse the precision of each currency, including zero digits", (t) => {
  const format = t.mock.method(Intl, "NumberFormat")
  for (let i = 0; i < 2; i++) {
    assert.equal(decimalToMinor("1.2345", "EUR"), 123)
    assert.equal(decimalToMinor("1.2345", "JPY"), 1)
    assert.equal(decimalToMinor("1.2345", "KWD"), 1235)
  }
  assert.equal(format.mock.callCount(), 3)
})
