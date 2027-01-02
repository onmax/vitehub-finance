import assert from "node:assert/strict"
import { readdirSync, readFileSync } from "node:fs"
import { DatabaseSync } from "node:sqlite"
import test from "node:test"
import { fileURLToPath } from "node:url"

const migrations = fileURLToPath(new URL("../server/databases/default/migrations", import.meta.url))
const SPLIT = "20270102081438_transaction_split"

test("the split migration turns each JSON part into a row and keeps every review", () => {
  const sqlite = new DatabaseSync(":memory:")
  const apply = (entry) => {
    for (const statement of readFileSync(`${migrations}/${entry}/migration.sql`, "utf8").split("--> statement-breakpoint")) sqlite.exec(statement)
  }
  for (const entry of readdirSync(migrations, { withFileTypes: true }).filter(entry => entry.isDirectory() && entry.name < SPLIT).map(entry => entry.name).sort()) apply(entry)
  sqlite.exec(`
    INSERT INTO organization (id, name, slug, created_at) VALUES ('hh', 'Home', 'home', 1);
    INSERT INTO user (id, name, email, email_verified, created_at, updated_at) VALUES ('u1', 'Ana', 'ana@example.org', 1, 1, 1);
    INSERT INTO financial_account (id, household_id, owner_id, name, kind, currency, balance_minor, visibility, created_at) VALUES ('acc', 'hh', 'u1', 'Main', 'checking', 'EUR', 0, 'household', 1);
    INSERT INTO category (id, household_id, name) VALUES ('food', 'hh', 'Food'), ('home', 'hh', 'Home');
  `)
  const insTx = sqlite.prepare(`INSERT INTO "transaction" (id, household_id, account_id, dedupe_key, date, amount_minor, currency, description, created_at) VALUES (?, 'hh', 'acc', ?, '2026-12-01', -1000, 'EUR', 'Shop', 1)`)
  const insReview = sqlite.prepare("INSERT INTO transaction_review (transaction_id, account_id, splits, reviewed_at, revision) VALUES (?, 'acc', ?, 5, 'r')")
  const reviews = {
    split: [{ categoryId: "home", amountMinor: -700 }, { categoryId: "food", amountMinor: -200 }, { categoryId: "food", amountMinor: -100 }],
    gone: [{ categoryId: "deleted", amountMinor: -400 }, { categoryId: null, amountMinor: -600 }],
    whole: null,
  }
  for (const [id, splits] of Object.entries(reviews)) {
    insTx.run(id, id)
    insReview.run(id, splits && JSON.stringify(splits))
  }
  const before = sqlite.prepare("SELECT * FROM transaction_review ORDER BY transaction_id").all()

  apply(SPLIT)

  assert.deepEqual(sqlite.prepare("SELECT transaction_id, position, category_id, amount_minor FROM transaction_split ORDER BY transaction_id, position").all().map(row => Object.values(row)), [
    ["gone", 0, null, -400],
    ["gone", 1, null, -600],
    ["split", 0, "home", -700],
    ["split", 1, "food", -200],
    ["split", 2, "food", -100],
  ])
  assert.deepEqual(
    sqlite.prepare("SELECT * FROM transaction_review ORDER BY transaction_id").all().map(row => ({ ...row })),
    before.map(({ splits, account_id, ...review }) => review),
  )
  assert.deepEqual(sqlite.prepare("PRAGMA foreign_key_check").all(), [])

  sqlite.exec("DELETE FROM category WHERE id = 'food'; DELETE FROM \"transaction\" WHERE id = 'gone'")
  assert.deepEqual(sqlite.prepare("SELECT transaction_id, category_id, amount_minor FROM transaction_split ORDER BY position").all().map(row => Object.values(row)), [
    ["split", "home", -700], ["split", null, -200], ["split", null, -100],
  ])
})
