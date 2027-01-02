import { readBoundedJsonRequest as readBoundedHttpJsonRequest } from "@alook/shared"
import { AGENT_WAKE_BATCH_MAX_COMMANDS } from "@alook/shared/wake-dispatch"
import { PRIVATE_INBOX_PUSH_BATCH_MAX_COMMANDS } from "@alook/shared/bot-private-inbox-dispatch"
import {
  COMMUNITY_BROWSER_EVENT_MAX_BYTES,
  COMMUNITY_CONTRACT_HEADER,
  BUSINESS_SCHEMA_VERSION,
  type CommunityBrowserEventEnvelope,
  type CommunityContract,
  MESSAGE_DELIVERY_BODY_MAX_BYTES,
  MESSAGE_DELIVERY_MAX_EVENTS_PER_USER,
  COMMUNITY_USER_TARGET_PATH_PREFIX,
  decodeCommunityBrowserEvent,
  encodeValidatedCommunityBrowserEvent,
  isCommunityDeliveryDigest,
  isCommunityDeliveryOperationId,
  isValidCommunityUserTarget,
  prepareValidatedCommunityDeliveryEvents,
  type CommunityBrowserEventFailureReason,
  type CommunityDeliveryOperationId,
  type CommunityDeliveryDigest,
  type PreparedCommunityDeliveryEvents,
  type CommunityWsEvent,
} from "@alook/shared"

export type CommunityBrowserEventIngressFailure = {
  ok: false
  reason: CommunityBrowserEventFailureReason
  type: CommunityWsEvent["type"] | "unknown"
  byteCount?: number
}

type CommunityBrowserEventIngressSuccess = {
  ok: true
  event: CommunityWsEvent
  envelope: CommunityBrowserEventEnvelope
  body: string
  byteCount: number
  contract: CommunityContract
}

export type CommunityBrowserEventIngressResult =
  | CommunityBrowserEventIngressFailure
  | CommunityBrowserEventIngressSuccess

export type BoundedJsonResult =
  | { ok: true; value: unknown; byteCount: number }
  | CommunityBrowserEventIngressFailure

export async function readBoundedJsonRequest(request: Request, maxBytes: number): Promise<BoundedJsonResult> {
  const parsed = await readBoundedHttpJsonRequest(request, maxBytes)
  return parsed.ok ? parsed : { ...parsed, type: "unknown" }
}

export function normalizeCommunityBrowserEvent(
  value: unknown,
  byteCount?: number,
  contract: CommunityContract = BUSINESS_SCHEMA_VERSION,
): CommunityBrowserEventIngressResult {
  const decoded = decodeCommunityBrowserEvent(value, contract)
  if (!decoded.ok) return { ...decoded, ok: false, ...(byteCount === undefined ? {} : { byteCount }) }
  const encoded = encodeValidatedCommunityBrowserEvent(decoded.event, contract)
  if (!encoded.ok) {
    return {
      ok: false,
      reason: encoded.reason,
      type: encoded.type,
      byteCount: encoded.byteLength ?? byteCount,
    }
  }
  return {
    ok: true,
    event: decoded.event,
    envelope: encoded.envelope,
    body: encoded.body,
    byteCount: encoded.byteLength,
    contract,
  }
}

export async function readCommunityBrowserEventRequest(
  request: Request,
): Promise<CommunityBrowserEventIngressResult> {
  const parsed = await readBoundedJsonRequest(request, COMMUNITY_BROWSER_EVENT_MAX_BYTES)
  if (!parsed.ok) return parsed
  if (request.headers.get(COMMUNITY_CONTRACT_HEADER) !== String(BUSINESS_SCHEMA_VERSION)) return { ok: false, reason: "invalid-payload", type: "unknown", byteCount: parsed.byteCount }
  return normalizeCommunityBrowserEvent(parsed.value, parsed.byteCount, BUSINESS_SCHEMA_VERSION)
}

export async function readCommunityBrowserEventBundleRequest(
  request: Request,
  trustedClaims?: {
    readonly operationId: CommunityDeliveryOperationId
    readonly operationDigest: CommunityDeliveryDigest
    readonly eventCount: number
  } | null,
): Promise<
  | {
      ok: true
      operationId: CommunityDeliveryOperationId
      operationDigest: CommunityDeliveryDigest
      prepared: PreparedCommunityDeliveryEvents
      eventCount: number
    }
  | CommunityBrowserEventIngressFailure
> {
  const parsed = await readBoundedJsonRequest(request, MESSAGE_DELIVERY_BODY_MAX_BYTES)
  if (!parsed.ok) return parsed
  const invalid = (): CommunityBrowserEventIngressFailure => ({
    ok: false, reason: "invalid-payload", type: "unknown", byteCount: parsed.byteCount,
  })
  if (request.headers.get(COMMUNITY_CONTRACT_HEADER) !== String(BUSINESS_SCHEMA_VERSION)) return invalid()
  if (
    typeof parsed.value !== "object"
    || parsed.value === null
    || Array.isArray(parsed.value)
    || Object.keys(parsed.value).length !== 4
    || !Object.prototype.hasOwnProperty.call(parsed.value, "operationId")
    || !Object.prototype.hasOwnProperty.call(parsed.value, "operationDigest")
    || !Object.prototype.hasOwnProperty.call(parsed.value, "events")
  ) {
    return invalid()
  }
  const input = parsed.value as {
    communityContract?: unknown
    operationId?: unknown
    operationDigest?: unknown
    events?: unknown
  }
  const events = input.events
  if (
    input.communityContract !== BUSINESS_SCHEMA_VERSION
    || !Array.isArray(events)
    || events.length === 0
    || events.length > MESSAGE_DELIVERY_MAX_EVENTS_PER_USER
  ) {
    return invalid()
  }
  if (trustedClaims) {
    if (
      input.operationId !== trustedClaims.operationId
      || input.operationDigest !== trustedClaims.operationDigest
      || events.length !== trustedClaims.eventCount
    ) {
      return invalid()
    }
    const decodedEvents: CommunityWsEvent[] = []
    const envelopes: CommunityBrowserEventEnvelope[] = []
    const bodies: string[] = []
    for (const raw of events) {
      if (
        typeof raw !== "object"
        || raw === null
        || Array.isArray(raw)
        || (raw as { schemaVersion?: unknown }).schemaVersion !== BUSINESS_SCHEMA_VERSION
        || typeof (raw as { type?: unknown }).type !== "string"
      ) {
        return invalid()
      }
      const envelope = raw as CommunityBrowserEventEnvelope
      const { schemaVersion: _schemaVersion, ...event } = envelope
      decodedEvents.push(event as CommunityWsEvent)
      envelopes.push(envelope)
      bodies.push(JSON.stringify(envelope))
    }
    return {
      ok: true,
      operationId: trustedClaims.operationId,
      operationDigest: trustedClaims.operationDigest,
      prepared: {
        contract: BUSINESS_SCHEMA_VERSION,
        events: decodedEvents,
        envelopes,
        bodies,
        digest: trustedClaims.operationDigest,
      },
      eventCount: decodedEvents.length,
    }
  }
  if (!isCommunityDeliveryOperationId(input.operationId) || !isCommunityDeliveryDigest(input.operationDigest)) {
    return invalid()
  }
  const decoded = events.map(event => decodeCommunityBrowserEvent(event))
  if (decoded.some(event => !event.ok)) return invalid()
  const prepared = await prepareValidatedCommunityDeliveryEvents(
    decoded.flatMap(result => result.ok ? [result.event] : []),
    BUSINESS_SCHEMA_VERSION,
  )
  if (!prepared.ok || prepared.prepared.digest !== input.operationDigest) return invalid()
  return {
    ok: true,
    operationId: input.operationId,
    operationDigest: input.operationDigest,
    prepared: prepared.prepared,
    eventCount: events.length,
  }
}

export function decodeCommunityTargetPathSegment(encodedTarget: string):
  | { ok: true; target: string }
  | CommunityBrowserEventIngressFailure {
  if (!encodedTarget.startsWith(COMMUNITY_USER_TARGET_PATH_PREFIX)) {
    return { ok: false, reason: "invalid-target", type: "unknown" }
  }
  let target: string
  try {
    target = decodeURIComponent(encodedTarget.slice(COMMUNITY_USER_TARGET_PATH_PREFIX.length))
  } catch {
    return { ok: false, reason: "invalid-target", type: "unknown" }
  }
  if (!isValidCommunityUserTarget(target)) {
    return { ok: false, reason: "invalid-target", type: "unknown" }
  }
  return { ok: true, target }
}

export function invalidCommunityBrowserEventResponse(
  failure: CommunityBrowserEventIngressFailure,
): Response {
  return new Response(JSON.stringify({
    error: "Invalid community browser event",
    reason: failure.reason,
  }), {
    status: 400,
    headers: { "Content-Type": "application/json" },
  })
}

export function logCommunityBrowserEventRejected(
  log: { warn: (message: string, metadata: Record<string, unknown>) => void },
  route: "strict-single" | "strict-bulk" | "target-do" | "target-do-bundle" | "ws-do-producer",
  failure: CommunityBrowserEventIngressFailure,
  targetCount?: number,
) {
  log.warn("community_browser_event_rejected", {
    route,
    reason: failure.reason,
    type: failure.type,
    ...(failure.byteCount === undefined ? {} : { byteCount: failure.byteCount }),
    ...(targetCount === undefined ? {} : { targetCount }),
  })
}

function parseAgentCommandBatchBody(
  value: unknown,
  expectedType: "agent:wake" | "agent:event",
  maxCommands: number,
): unknown[] | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  if (Object.keys(record).some((key) => key !== "commands")) return null
  if (!Array.isArray(record.commands)) return null
  if (record.commands.length === 0 || record.commands.length > maxCommands) return null
  for (const command of record.commands) {
    if (
      typeof command !== "object"
      || command === null
      || Array.isArray(command)
      || (command as { type?: unknown }).type !== expectedType
    ) {
      return null
    }
  }
  return record.commands
}

export function parseAgentWakeBatchBody(value: unknown): unknown[] | null {
  return parseAgentCommandBatchBody(value, "agent:wake", AGENT_WAKE_BATCH_MAX_COMMANDS)
}

export function parseAgentEventBatchBody(value: unknown): unknown[] | null {
  return parseAgentCommandBatchBody(value, "agent:event", PRIVATE_INBOX_PUSH_BATCH_MAX_COMMANDS)
}
