import { defineActions, forReader, formatAuthor, sessionLink, type Agent } from "whoacted"
import * as v from "valibot"
import type { Member } from "./identity"
import type { TransactionEvent } from "../../shared/review"

const label = v.optional(v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(160)))
export const WriterAgent = v.optional(v.pipe(v.object({
  harness: label,
  model: label,
  session: v.optional(v.object({
    harness: label,
    thread: v.optional(v.pipe(v.string(), v.maxLength(512), v.regex(/^t3-thread:\/\/v2\/[\w-]+\/[\w-]+$/))),
  })),
}), v.description("Send your harness, model and, when known, session.harness and the private T3 Code t3-thread://v2/environment/thread link on each write. Omit unknowns.")))

const actions = defineActions({ imported: {}, edited: {}, undone: {} })

export function transactionEvent(who: Pick<Member, "userId" | "via" | "clientName">, action: TransactionEvent["action"], subject: string, agent?: Agent) {
  return actions[action]({
    subject, principal: { id: who.userId },
    client: who.via === "api-key" ? "API" : who.clientName ?? who.via,
    agent: who.via === "browser" ? undefined : agent ?? (who.via === "agent" ? {} : undefined),
  })
}

export function activityView(event: TransactionEvent, name: string, readerId: string) {
  const { action, at, agent, client } = forReader(event, readerId)
  const own = event.principal.id === readerId
  const source = client === "API" || own ? client : "MCP"
  return {
    action, at,
    author: formatAuthor(name, agent || client === "API" ? agent?.harness ?? source : undefined),
    model: own ? agent?.model : undefined,
    link: sessionLink(agent?.session?.thread),
  }
}
