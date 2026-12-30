import {
  BUSINESS_SCHEMA_VERSION,
  COMMUNITY_BULK_BODY_MAX_BYTES,
  COMMUNITY_CONTRACT_HEADER,
  isValidCommunityUserTarget,
  WS_EVENTS,
  type CommunityWsEvent,
} from "@alook/shared"
import {
  invalidCommunityBrowserEventResponse,
  logCommunityBrowserEventRejected,
  normalizeCommunityBrowserEvent,
  readBoundedJsonRequest,
  type CommunityBrowserEventIngressFailure,
} from "../community-browser-event-ingress"
import {
  chunkEncodedCommunityBodies,
  createInternalCommunityUserBatchRequest,
  createInternalCommunityUserBroadcastRequest,
  getInternalCommunityUserTarget,
  INTERNAL_USER_BATCH_MAX_FRAMES,
  prepareInternalBrowserBroadcastPayload,
} from "../internal-user-broadcast"
import type { WsDurableContext } from "./internal"
import { scheduleLiveStatusPushForTaskEvents } from "./live-status-push"
import { applyOwnedBotRuntimeBroadcastBatch } from "./owned-bot-runtime"
import { notifyUserDO } from "./presence-typing"
import { normalizeBrowserPayload } from "./typing-fanout"

const MAX_USER_BROADCAST_BATCH_EVENTS = 400

export async function handleUserBroadcastBatch(
  context: WsDurableContext,
  request: Request,
  unverifiedSockets: ReadonlySet<WebSocket>,
  deps: {
    authorizeCommunityDeliveryEvents: (
      context: WsDurableContext,
      targetUserId: string,
      events: readonly CommunityWsEvent[],
      unverifiedSockets: ReadonlySet<WebSocket>,
      options: { readonly route: string; readonly errorLog: string },
    ) => Promise<boolean[] | Response>
    broadcastCommunityBatch: (
      context: WsDurableContext,
      entries: ReadonlyArray<{ event: CommunityWsEvent; body: string; skipSdk?: boolean }>,
      targetUserId: string,
    ) => number
  },
): Promise<Response> {
  const reject = (failure: CommunityBrowserEventIngressFailure) => {
    logCommunityBrowserEventRejected(context.log, "target-do", failure)
    return invalidCommunityBrowserEventResponse(failure)
  }
  const targetUserId = getInternalCommunityUserTarget(request)
  if (!isValidCommunityUserTarget(targetUserId)) return reject({ ok: false, reason: "invalid-target", type: "unknown" })
  const parsed = await readBoundedJsonRequest(request, COMMUNITY_BULK_BODY_MAX_BYTES)
  if (!parsed.ok) return reject(parsed)
  const body = parsed.value
  if (
    request.headers.get(COMMUNITY_CONTRACT_HEADER) !== String(BUSINESS_SCHEMA_VERSION)
    || typeof body !== "object" || body === null || Array.isArray(body)
    || Object.keys(body).some((key) => key !== "events")
    || !Array.isArray((body as { events?: unknown }).events)
  ) {
    return reject({ ok: false, reason: "invalid-payload", type: "unknown", byteCount: parsed.byteCount })
  }
  const rawEvents = (body as { events: unknown[] }).events
  if (rawEvents.length === 0 || rawEvents.length > MAX_USER_BROADCAST_BATCH_EVENTS) {
    return reject({
      ok: false,
      reason: rawEvents.length === 0 ? "invalid-payload" : "too-many-targets",
      type: "unknown",
      byteCount: parsed.byteCount,
    })
  }

  const normalized: Array<{ event: CommunityWsEvent; body: string }> = []
  for (const item of rawEvents) {
    const res = normalizeCommunityBrowserEvent(item, undefined, BUSINESS_SCHEMA_VERSION)
    if (!res.ok) return reject(res)
    normalized.push({ event: res.event, body: res.body })
  }

  const auth = await deps.authorizeCommunityDeliveryEvents(
    context,
    targetUserId,
    normalized.map((entry) => entry.event),
    unverifiedSockets,
    { route: "ws-do:community-content-access-batch", errorLog: "community_content_access_failed" },
  )
  if (auth instanceof Response) return auth

  let deniedCount = 0
  const authorizedEntries: Array<{ event: CommunityWsEvent; body: string }> = []
  const runtimeEvents: Array<Extract<CommunityWsEvent, { type: typeof WS_EVENTS.BOT_RUNTIME_UPDATE }>> = []
  for (let i = 0; i < normalized.length; i += 1) {
    if (!auth[i]) {
      deniedCount += 1
      continue
    }
    const entry = normalized[i]!
    if (entry.event.type === WS_EVENTS.BOT_RUNTIME_UPDATE) runtimeEvents.push(entry.event)
    authorizedEntries.push(entry)
  }

  let runtimeChanged: boolean[] | null = null
  let runtimeSdkChanged: boolean[] | null = null
  if (runtimeEvents.length > 0) {
    const updated = await applyOwnedBotRuntimeBroadcastBatch(context, targetUserId, runtimeEvents)
    if (!updated.ok) {
      if (authorizedEntries.length === runtimeEvents.length) {
        return Response.json({ error: updated.error }, { status: updated.status })
      }
      context.log.warn("owned_bot_runtime_batch_update_failed", {
        targetUserId,
        status: updated.status,
        error: updated.error,
        count: runtimeEvents.length,
      })
      runtimeChanged = runtimeEvents.map(() => false)
      runtimeSdkChanged = runtimeEvents.map(() => false)
    } else {
      runtimeChanged = updated.changed
      runtimeSdkChanged = updated.sdkChanged
    }
  }

  let runtimeCursor = 0
  const deliverable: Array<{ event: CommunityWsEvent; body: string; skipSdk?: boolean }> = []
  for (const entry of authorizedEntries) {
    if (entry.event.type !== WS_EVENTS.BOT_RUNTIME_UPDATE || !runtimeChanged) {
      deliverable.push(entry)
      continue
    }
    const idx = runtimeCursor++
    if (runtimeChanged[idx] === true) {
      deliverable.push({ ...entry, skipSdk: runtimeSdkChanged?.[idx] !== true })
    }
  }
  const sent = deliverable.length > 0
    ? deps.broadcastCommunityBatch(context, deliverable, targetUserId)
    : 0
  if (authorizedEntries.length > 0) {
    await scheduleLiveStatusPushForTaskEvents(
      context,
      targetUserId,
      authorizedEntries.map((entry) => entry.event),
    )
  }
  if (deniedCount > 0) {
    context.log.info("community_content_access_denied", { targetUserId, deniedCount, eventCount: normalized.length })
  }
  return Response.json({ sent })
}

export async function notifyUserDOBatch(
  context: Pick<WsDurableContext, "env" | "log">,
  userId: string,
  payloads: readonly unknown[],
  opts?: { shouldContinue?: () => boolean },
): Promise<boolean> {
  if (payloads.length === 0) return true
  const sendSequential = async (): Promise<boolean> => {
    let allOk = true
    for (const item of payloads) {
      if (opts?.shouldContinue && !opts.shouldContinue()) break
      if (!(await notifyUserDO(context, userId, item))) allOk = false
    }
    return allOk
  }
  if (payloads.length === 1 || typeof context.env?.WS_DO?.get !== "function" || typeof context.env?.WS_DO?.idFromName !== "function") {
    return sendSequential()
  }

  let allOk = true
  const encodedBodies: string[] = []
  for (const payload of payloads) {
    const normalized = normalizeBrowserPayload(context, payload)
    if (!normalized.ok) {
      allOk = false
      continue
    }
    const prepared = prepareInternalBrowserBroadcastPayload(normalized.payload)
    if (prepared.kind !== "community") return sendSequential()
    encodedBodies.push(prepared.body)
  }
  if (encodedBodies.length === 0) return allOk

  const userStub = context.env.WS_DO.get(context.env.WS_DO.idFromName("user:" + userId))
  for (const chunk of chunkEncodedCommunityBodies(encodedBodies, INTERNAL_USER_BATCH_MAX_FRAMES)) {
    if (opts?.shouldContinue && !opts.shouldContinue()) break
    try {
      const req = chunk.length === 1
        ? createInternalCommunityUserBroadcastRequest(userId, chunk[0]!)
        : createInternalCommunityUserBatchRequest(userId, chunk)
      const resp = await userStub.fetch(req)
      void resp.body?.cancel?.()?.catch?.(() => {})
      if (chunk.length > 1 && resp.status === 426) {
        for (const body of chunk) {
          if (opts?.shouldContinue && !opts.shouldContinue()) break
          if (!(await notifyUserDO(context, userId, null, body))) allOk = false
        }
        continue
      }
      if (!resp.ok) {
        context.log.warn("notifyUserDOBatch: owner notify non-ok response", { userId, status: resp.status, count: chunk.length })
        allOk = false
      }
    } catch (err) {
      context.log.error("notifyUserDOBatch: owner notify failed", { err: String(err), userId, count: chunk.length })
      allOk = false
    }
  }
  return allOk
}
