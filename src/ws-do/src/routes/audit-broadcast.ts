import {
  WS_EVENTS,
  encodeCommunityBrowserEvent,
  isValidCommunityUserTarget,
} from "@alook/shared"
import type { RouterContext } from "../router-context"
import {
  chunkEncodedCommunityBodies,
  createInternalCommunityUserBatchRequest,
  createInternalCommunityUserBroadcastRequest,
  INTERNAL_USER_BATCH_MAX_FRAMES,
} from "../internal-user-broadcast"
import { logCommunityBrowserEventRejected } from "../community-browser-event-ingress"
import { fetchStubWithTimeout, StubFetchTimeoutError } from "../stub-fetch"

const AUDIT_KINDS = [
  "cli_invocation",
  "tool_call",
  "thinking",
  "wake_trigger",
  "session_reset",
  "nap",
  "model_changed",
  "provider_changed",
] as const

const MAX_AUDIT_BROADCAST_BATCH = 100
const AUDIT_BROADCAST_CONCURRENCY = 6

interface ValidatedAuditBroadcast {
  botId: string
  ownerUserId: string
  encodedBody: string
}

function parseAndEncodeAuditEvent(
  raw: unknown,
  log: RouterContext["log"],
): { ok: true; value: ValidatedAuditBroadcast } | { ok: false; response: Response } {
  const b = (raw && typeof raw === "object" ? raw : {}) as {
    botId?: unknown
    ownerUserId?: unknown
    id?: unknown
    kind?: unknown
    payload?: unknown
    createdAt?: unknown
    sessionId?: unknown
    launchId?: unknown
  }
  if (
    typeof b.botId !== "string" ||
    typeof b.ownerUserId !== "string" ||
    typeof b.id !== "string" ||
    typeof b.kind !== "string" ||
    typeof b.createdAt !== "string" ||
    b.payload === undefined
  ) {
    return { ok: false, response: new Response("invalid payload", { status: 400 }) }
  }
  if (!(AUDIT_KINDS as readonly string[]).includes(b.kind)) {
    return { ok: false, response: new Response("invalid kind", { status: 400 }) }
  }
  if (!isValidCommunityUserTarget(b.ownerUserId)) {
    return { ok: false, response: new Response("invalid target", { status: 400 }) }
  }
  const frame = {
    type: WS_EVENTS.BOT_AUDIT_EVENT,
    botId: b.botId,
    id: b.id,
    kind: b.kind as (typeof AUDIT_KINDS)[number],
    payload: b.payload,
    sessionId: typeof b.sessionId === "string" ? b.sessionId : null,
    launchId: typeof b.launchId === "string" ? b.launchId : null,
    createdAt: b.createdAt,
  }
  const encoded = encodeCommunityBrowserEvent(frame)
  if (!encoded.ok) {
    logCommunityBrowserEventRejected(log, "ws-do-producer", {
      ok: false,
      reason: encoded.reason,
      type: encoded.type,
      ...(encoded.byteLength === undefined ? {} : { byteCount: encoded.byteLength }),
    })
    return { ok: false, response: new Response("invalid browser event", { status: 400 }) }
  }
  return {
    ok: true,
    value: {
      botId: b.botId,
      ownerUserId: b.ownerUserId,
      encodedBody: encoded.body,
    },
  }
}

async function deliverAuditBroadcast(
  stub: DurableObjectStub,
  item: ValidatedAuditBroadcast,
  log: RouterContext["log"],
): Promise<boolean> {
  try {
    const response = await fetchStubWithTimeout(
      stub,
      (signal) => createInternalCommunityUserBroadcastRequest(
        item.ownerUserId,
        item.encodedBody,
        undefined,
        signal,
      ),
    )
    void response?.body?.cancel()?.catch(() => {})
    if (!response?.ok) {
      log.warn("internal_broadcast_bot_audit_event_failed", {
        status: response?.status,
        ownerUserId: item.ownerUserId,
        botId: item.botId,
      })
      return false
    }
    return true
  } catch (err) {
    log.warn("internal_broadcast_bot_audit_event_failed", {
      err: String(err),
      timedOut: err instanceof StubFetchTimeoutError,
      ownerUserId: item.ownerUserId,
      botId: item.botId,
    })
    return false
  }
}

async function deliverAuditBroadcastGroup(
  stub: DurableObjectStub,
  ownerUserId: string,
  items: readonly ValidatedAuditBroadcast[],
  log: RouterContext["log"],
): Promise<boolean> {
  if (items.length === 1) return deliverAuditBroadcast(stub, items[0]!, log)
  const chunks = chunkEncodedCommunityBodies(
    items.map((item) => item.encodedBody),
    INTERNAL_USER_BATCH_MAX_FRAMES,
  )
  let itemOffset = 0
  let allOk = true
  for (const bodies of chunks) {
    const chunkItems = items.slice(itemOffset, itemOffset + bodies.length)
    itemOffset += bodies.length
    if (chunkItems.length === 1) {
      if (!(await deliverAuditBroadcast(stub, chunkItems[0]!, log))) allOk = false
      continue
    }
    try {
      const response = await fetchStubWithTimeout(
        stub,
        (signal) => createInternalCommunityUserBatchRequest(
          ownerUserId,
          bodies,
          undefined,
          signal,
        ),
      )
      if (response?.status === 426) {
        void response.body?.cancel()?.catch(() => {})
        for (const item of chunkItems) {
          if (!(await deliverAuditBroadcast(stub, item, log))) allOk = false
        }
      } else {
        void response?.body?.cancel()?.catch(() => {})
        if (!response?.ok) {
          log.warn("internal_broadcast_bot_audit_event_failed", {
            status: response?.status,
            ownerUserId,
            botId: chunkItems[0]!.botId,
            batchSize: chunkItems.length,
          })
          allOk = false
        }
      }
    } catch (err) {
      log.warn("internal_broadcast_bot_audit_event_failed", {
        err: String(err),
        timedOut: err instanceof StubFetchTimeoutError,
        ownerUserId,
        botId: chunkItems[0]!.botId,
        batchSize: chunkItems.length,
      })
      allOk = false
    }
  }
  return allOk
}

export async function handleAuditBroadcast({ request, env, url, log }: RouterContext): Promise<Response | null> {
  const isBatch = url.pathname === "/internal/broadcast-bot-audit-events"
  const isSingle = url.pathname === "/internal/broadcast-bot-audit-event"
  if ((!isSingle && !isBatch) || request.method !== "POST") return null

  let body: unknown
  try {
    body = await request.json()
  } catch {
    return new Response("invalid json", { status: 400 })
  }

  if (isSingle) {
    const parsed = parseAndEncodeAuditEvent(body, log)
    if (!parsed.ok) return parsed.response
    const stub = env.WS_DO.get(env.WS_DO.idFromName("user:" + parsed.value.ownerUserId))
    const ok = await deliverAuditBroadcast(stub, parsed.value, log)
    return ok ? new Response(null, { status: 204 }) : new Response("broadcast failed", { status: 503 })
  }

  const rawEvents = body && typeof body === "object" ? (body as { events?: unknown }).events : undefined
  if (!Array.isArray(rawEvents) || rawEvents.length === 0 || rawEvents.length > MAX_AUDIT_BROADCAST_BATCH) {
    return new Response("invalid events batch", { status: 400 })
  }

  const validated: ValidatedAuditBroadcast[] = []
  for (const rawEvent of rawEvents) {
    const parsed = parseAndEncodeAuditEvent(rawEvent, log)
    if (!parsed.ok) return parsed.response
    validated.push(parsed.value)
  }

  const itemsByOwner = new Map<string, ValidatedAuditBroadcast[]>()
  for (const item of validated) {
    const existing = itemsByOwner.get(item.ownerUserId)
    if (existing) existing.push(item)
    else itemsByOwner.set(item.ownerUserId, [item])
  }

  const tasks = [...itemsByOwner.entries()].map(([ownerUserId, items]) => ({
    stub: env.WS_DO.get(env.WS_DO.idFromName("user:" + ownerUserId)),
    ownerUserId,
    items,
  }))

  let failed = false
  let next = 0
  await Promise.all(
    Array.from({ length: Math.min(AUDIT_BROADCAST_CONCURRENCY, tasks.length) }, async () => {
      while (next < tasks.length) {
        const current = tasks[next++]!
        const ok = await deliverAuditBroadcastGroup(current.stub, current.ownerUserId, current.items, log)
        if (!ok) failed = true
      }
    }),
  )
  return failed ? new Response("broadcast failed", { status: 503 }) : new Response(null, { status: 204 })
}
