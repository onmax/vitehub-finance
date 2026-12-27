import assert from "node:assert/strict"
import test from "node:test"
import { parseFlexStatement, parseXml } from "../packages/brokers/src/index.ts"

test("Flex keeps the financial rows inside wrappers and separates accounts", () => {
  const accounts = parseFlexStatement(`<FlexQueryResponse><FlexStatements>
    <FlexStatement accountId="U1">
      <SecurityInfo><SecurityInfo description='symbol="wrong" >' /></SecurityInfo>
      <OpenPositions>
        <OpenPosition symbol="ABC" conid="23" isin="US123" currency="usd" description="A &amp; B"
          assetCategory="STK" position="2" markPrice="12.50" positionValue="25"/>
        <OpenPosition symbol="ABC" currency="USD" position="2" levelOfDetail="LOT"/>
      </OpenPositions>
      <CashReport><CashReportCurrency currency="EUR" endingCash="1,234.56"/></CashReport>
      <Trades>
        <Order symbol="ABC" currency="USD" quantity="2" tradeDate="20261201"/>
        <Trade tradeID="42" symbol="ABC" description="A &#38; B" currency="USD" tradeDate="20261201"
          position="9" quantity="2" tradePrice="12" netCash="-25" ibCommission="-2"/>
      </Trades>
      <CashTransaction transactionID="7" settleDate="20261202" type="Dividends" amount="3" currency="USD"/>
      <EquitySummaryByReportDateInBase currency="EUR" reportDate="20261203" total="1260"/>
    </FlexStatement>
    <FlexStatement accountId="U2">
      <Order transactionID="8" symbol="DEF" currency="EUR" dateTime="20261204;120000" position="-3" tradePrice="6" ibCommission="-1"/>
    </FlexStatement>
  </FlexStatements></FlexQueryResponse>`)
  assert.deepEqual(accounts, [
    {
      id: "U1",
      positions: [{ symbol: "ABC", description: "A & B", assetClass: "STK", quantity: 2, markPrice: 12.5, value: 25, currency: "USD", id: "23", isin: "US123" }],
      cash: [{ currency: "EUR", amount: 1234.56 }],
      trades: [{ id: "42", date: "2026-12-01", symbol: "ABC", description: "A & B", quantity: 2, price: 12, netCash: -25, currency: "USD" }],
      cashMovements: [{ id: "7", date: "2026-12-02", type: "Dividends", description: "Dividends", amount: 3, currency: "USD" }],
      history: [{ date: "2026-12-03", value: 1260, currency: "EUR" }],
    },
    {
      id: "U2",
      positions: [],
      cash: [],
      trades: [{ id: "8", date: "2026-12-04", symbol: "DEF", description: null, quantity: -3, price: 6, netCash: 17, currency: "EUR" }],
      cashMovements: [],
      history: [],
    },
  ])
})

test("an unreadable section after valid cash still rejects the entire statement", () => {
  const start = '<FlexQueryResponse><FlexStatement><CashReport><CashReportCurrency currency="USD" endingCash="42"/></CashReport>'
  for (const tail of ['<Other key="cut', "<Other></Wrong>", "<Other key=bad/></FlexStatement></FlexQueryResponse>", "<Other/>"]) {
    assert.throws(() => parseFlexStatement(start + tail), SyntaxError)
  }
})

test("the public XML reader keeps arbitrary attributes, text and CDATA", () => {
  const [row] = parseXml('<Other custom="a&amp;b"> a &lt; b <![CDATA[&]]><Child/> </Other>').children
  assert.deepEqual(row.attributes, { custom: "a&b" })
  assert.equal(row.text, "a < b &")
  assert.equal(row.children[0].name, "Child")
})
