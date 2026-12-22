import {
  BUSINESS_SCHEMA_VERSION,
  COMMUNITY_BULK_BODY_MAX_BYTES,
  COMMUNITY_CONTRACT_HEADER,
  isValidCommunityUserTarget,
  WS_EVENTS,
  type CommunityContract,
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
  prepareInternalBrowserBroadcastPayload,
} from "../internal-user-broadcast"
import type { WsDurableContext } from "./internal"
import { applyOwnedBotRuntimeBroadcastUpdate } from "./owned-bot-runtime"
import { notifyUserDO } from "./presence-typing"
import { normalizeBrowserPayload } from "./typing-fanout"

const MAX_USER_BROADCAST_BATCH_EVENTS = 400
const NOTIFY_BATCH_MAX_FRAMES = 128

type AuthorizeBatchDelivery = (
  context: WsDurableContext,
  targetUserId: string,
  events: readonly CommunityWsEvent[],
  unverifiedSockets: ReadonlySet<WebSocket>,
  options: { readonly route: string; readonly errorLog: string },
) => Promise<"deliver" | "denied" | Response>

type BroadcastCommunityFn = (
  context: WsDurableContext,
  event: CommunityWsEvent,
  targetUserId: string,
  sourceContract?: CommunityContract,
  preEncodedBody?: string,
) => number

export async function handleUserBroadcastBatch(
  context: WsDurableContext,
  request: Request,
  unverifiedSockets: ReadonlySet<WebSocket>,
  deps: {
    authorizeCommunityDelivery: AuthorizeBatchDelivery
    broadcastCommunity: BroadcastCommunityFn
  },
): Promise<Response> {
  const reject = (failure: CommunityBrowserEventIngressFailure) => {
    logCommunityBrowserEventRejected(context.log, "target-do", failure)
    return invalidCommunityBrowserEventResponse(failure)
  }
  const targetUserId = getInternalCommunityUserTarget(request)
  if (!isValidCommunityUserTarget(targetUserId)) {
    return reject({ ok: false, reason: "invalid-target", type: "unknown" })
  }
  const parsed = await readBoundedJsonRequest(request, COMMUNITY_BULK_BODY_MAX_BYTES)
  if (!parsed.ok) return reject(parsed)
  const body = parsed.value
  if (
    request.headers.get(COMMUNITY_CONTRACT_HEADER) !== String(BUSINESS_SCHEMA_VERSION)
    || typeof body !== "object"
    || body === null
    || Array.isArray(body)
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

  const normalized: Array<{ event: CommunityWsEvent; body: string; contract: CommunityContract }> = []
  for (const item of rawEvents) {
    const res = normalizeCommunityBrowserEvent(item, undefined, BUSINESS_SCHEMA_VERSION)
    if (!res.ok) return reject(res)
    normalized.push({ event: res.event, body: res.body, contract: res.contract })
  }

  const auth = await deps.authorizeCommunityDelivery(
    context,
    targetUserId,
    normalized.map((entry) => entry.event),
    unverifiedSockets,
    { route: "ws-do:community-content-access-batch", errorLog: "community_content_access_failed" },
  )
  if (auth instanceof Response) return auth
  if (auth === "denied") {
    context.log.info("community_content_access_denied", { targetUserId, eventCount: normalized.length })
    return Response.json({ sent: 0 }, { status: 200 })
  }

  let sent = 0
  for (const entry of normalized) {
    if (entry.event.type === WS_EVENTS.BOT_RUNTIME_UPDATE) {
      const updated = await applyOwnedBotRuntimeBroadcastUpdate(context, targetUserId, entry.event)
      if (!updated.ok) return Response.json({ error: updated.error }, { status: updated.status })
      if (!updated.changed) continue
    }
    sent += deps.broadcastCommunity(context, entry.event, targetUserId, entry.contract, entry.body)
  }
  return Response.json({ sent })
}

export async function notifyUserDOBatch(
  context: WsDurableContext,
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
  if (
    payloads.length === 1
    || typeof context.env?.WS_DO?.get !== "function"
    || typeof context.env?.WS_DO?.idFromName !== "function"
  ) {
    return sendSequential()
  }

  const encodedBodies: string[] = []
  for (const payload of payloads) {
    const normalized = normalizeBrowserPayload(context, payload)
    if (!normalized.ok) continue
    const prepared = prepareInternalBrowserBroadcastPayload(normalized.payload)
    if (prepared.kind !== "community") return sendSequential()
    encodedBodies.push(prepared.body)
  }
  if (encodedBodies.length === 0) return true
  if (encodedBodies.length === 1) {
    if (opts?.shouldContinue && !opts.shouldContinue()) return true
    return notifyUserDO(context, userId, null, encodedBodies[0]!)
  }

  const chunks = chunkEncodedCommunityBodies(encodedBodies, NOTIFY_BATCH_MAX_FRAMES)
  const userStub = context.env.WS_DO.get(context.env.WS_DO.idFromName("user:" + userId))
  let allOk = true
  for (const chunk of chunks) {
    if (opts?.shouldContinue && !opts.shouldContinue()) break
    try {
      const req = chunk.length === 1
        ? createInternalCommunityUserBroadcastRequest(userId, chunk[0]!)
        : createInternalCommunityUserBatchRequest(userId, chunk)
      const resp = await userStub.fetch(req)
      if (!resp.ok) {
        context.log.warn("notifyUserDOBatch: owner notify non-ok response", { userId, status: resp.status, count: chunk.length })
        allOk = false
      } else {
        void resp.body?.cancel?.()?.catch?.(() => {})
      }
    } catch (err) {
      context.log.error("notifyUserDOBatch: owner notify failed", { err: String(err), userId, count: chunk.length })
      allOk = false
    }
  }
  return allOk
}
