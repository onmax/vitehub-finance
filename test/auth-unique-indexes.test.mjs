import assert from "node:assert/strict"
import { readdirSync, readFileSync } from "node:fs"
import { DatabaseSync } from "node:sqlite"
import test from "node:test"
import { fileURLToPath } from "node:url"

const migrations = fileURLToPath(new URL("../server/databases/default/migrations", import.meta.url))

test("the migrated database rejects a second row for the same account, passkey or member", () => {
  const sqlite = new DatabaseSync(":memory:")
  for (const entry of readdirSync(migrations, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name).sort())
    for (const statement of readFileSync(`${migrations}/${entry}/migration.sql`, "utf8").split("--> statement-breakpoint")) sqlite.exec(statement)
  sqlite.exec(`
    INSERT INTO organization (id, name, slug, created_at) VALUES ('hh', 'Home', 'home', 1);
    INSERT INTO user (id, name, email, email_verified, created_at, updated_at) VALUES ('u1', 'Ana', 'ana@example.org', 1, 1, 1), ('u2', 'Bea', 'bea@example.org', 1, 1, 1);
  `)
  const account = sqlite.prepare("INSERT INTO account (id, provider_id, account_id, user_id, created_at, updated_at) VALUES (?, ?, ?, ?, 1, 1)")
  const passkey = sqlite.prepare("INSERT INTO passkey (id, credential_id, user_id, public_key, counter, device_type, backed_up) VALUES (?, ?, ?, 'key', 0, 'singleDevice', 0)")
  const member = sqlite.prepare("INSERT INTO member (id, organization_id, user_id, role, created_at) VALUES (?, 'hh', ?, 'member', 1)")

  account.run("a1", "github", "42", "u1")
  account.run("a2", "google", "42", "u1")
  assert.throws(() => account.run("a3", "github", "42", "u2"), /UNIQUE constraint failed: account\.provider_id, account\.account_id/)
  passkey.run("p1", "credential", "u1")
  assert.throws(() => passkey.run("p2", "credential", "u2"), /UNIQUE constraint failed: passkey\.credential_id/)
  member.run("m1", "u1")
  assert.throws(() => member.run("m2", "u1"), /UNIQUE constraint failed: member\.user_id, member\.organization_id/)
})
