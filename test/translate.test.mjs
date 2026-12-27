import assert from "node:assert/strict"
import { registerHooks } from "node:module"
import test from "node:test"
import { watchEffect } from "vue"
import en from "../app/locales/en.json" with { type: "json" }
import es from "../app/locales/es.json" with { type: "json" }

const aliases = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "../lib/i18n" || specifier === "../../shared/locale") return next(specifier + ".ts", context)
    return next(specifier, context)
  },
})
const { i18n } = await import("../app/lib/i18n.ts")
const { translate } = await import("../app/utils/translate.ts")
aliases.deregister()

test("rows share static labels and follow language switches in both directions", (t) => {
  const composer = i18n.global
  composer.setLocaleMessage("en", en)
  composer.setLocaleMessage("es", es)
  const calls = t.mock.method(composer, "t")
  let rows
  const stop = watchEffect(() => {
    rows = Array.from({ length: 100 }, () => translate("private"))
  }, { flush: "sync" })
  assert.ok(rows.every(label => label === en.private))
  assert.equal(calls.mock.callCount(), 1)
  composer.locale.value = "es"
  assert.ok(rows.every(label => label === es.private))
  composer.locale.value = "en"
  assert.ok(rows.every(label => label === en.private))
  stop()
})

test("values and plural counts stay specific to each call", () => {
  i18n.global.locale.value = "en"
  assert.equal(translate("updated", { value1: "today" }), "Updated today")
  assert.equal(translate("updated", { value1: "yesterday" }), "Updated yesterday")
  assert.equal(translate("account2", { count: 1 }, 1), "1 account")
  assert.equal(translate("account2", { count: 2 }, 2), "2 accounts")
})
