import {
  COMMUNITY_BROWSER_EVENT_MAX_BYTES,
  decodeCommunityBrowserEvent,
  type CommunityBrowserEventEnvelope,
  encodeCommunityBrowserEvent,
  encodeValidatedCommunityBrowserEvent,
  utf8ByteLength,
  isWellFormedUnicode,
  type CommunityWsEvent,
} from "./ws-events"
import { MESSAGE_DELIVERY_MAX_EVENTS_PER_USER } from "./message-delivery"
import {
  COMMUNITY_BROWSER_EVENT_BATCH_TYPE,
  COMMUNITY_CONTRACT_VERSION,
  communityBrowserEventBatchType,
  type CommunityContract,
} from "./contract"

export { COMMUNITY_BROWSER_EVENT_BATCH_TYPE, communityBrowserEventBatchType }

export const COMMUNITY_DELIVERY_OPERATION_ID_PREFIX = "message:" as const
export const COMMUNITY_DELIVERY_OPERATION_ID_HEADER = "x-alook-community-operation-id" as const
export const COMMUNITY_DELIVERY_OPERATION_ID_BYTES = 51
export const COMMUNITY_DELIVERY_DIGEST_HEX_LENGTH = 64
export const COMMUNITY_BROWSER_EVENT_BATCH_ENVELOPE_BYTES = 1_024
export const COMMUNITY_BROWSER_EVENT_BATCH_MAX_BYTES =
  MESSAGE_DELIVERY_MAX_EVENTS_PER_USER * COMMUNITY_BROWSER_EVENT_MAX_BYTES
  + COMMUNITY_BROWSER_EVENT_BATCH_ENVELOPE_BYTES

const OPERATION_ID_RE = /^message:[A-Za-z0-9_-]{43}$/
const DIGEST_RE = /^[0-9a-f]{64}$/

export type CommunityDeliveryOperationId = `${typeof COMMUNITY_DELIVERY_OPERATION_ID_PREFIX}${string}`
export type CommunityDeliveryDigest = string

export type CommunityBrowserEventBatch = {
  type: ReturnType<typeof communityBrowserEventBatchType>
  wireDigest?: CommunityDeliveryDigest
  operationId: CommunityDeliveryOperationId
  operationDigest: CommunityDeliveryDigest
  events: CommunityBrowserEventEnvelope[]
}

export type PreparedCommunityDeliveryEvent = {
  contract: CommunityContract
  event: CommunityWsEvent
  envelope: CommunityBrowserEventEnvelope
  body: string
  bodyBytes: Uint8Array
}

export type PreparedCommunityDeliveryEvents = {
  contract: CommunityContract
  events: CommunityWsEvent[]
  envelopes: CommunityBrowserEventEnvelope[]
  bodies: string[]
  digest: CommunityDeliveryDigest
}

export type CommunityDeliveryPrepareFailureReason =
  | "invalid-event-count"
  | "invalid-child"
  | "oversized-child"

export type CommunityDeliveryEventPrepareResult =
  | { ok: true; prepared: PreparedCommunityDeliveryEvent }
  | {
      ok: false
      reason: Exclude<CommunityDeliveryPrepareFailureReason, "invalid-event-count">
      byteLength?: number
    }

export type CommunityDeliveryPrepareResult =
  | { ok: true; prepared: PreparedCommunityDeliveryEvents }
  | {
      ok: false
      reason: CommunityDeliveryPrepareFailureReason
      eventIndex?: number
      byteLength?: number
    }

export type CommunityBrowserEventBatchEncodeResult =
  | {
      ok: true
      batch: CommunityBrowserEventBatch
      body: string
      byteLength: number
      childBodies: string[]
    }
  | {
      ok: false
      reason:
        | CommunityDeliveryPrepareFailureReason
        | "invalid-operation-id"
        | "invalid-operation-digest"
        | "invalid-contract"
        | "digest-mismatch"
        | "batch-invariant-oversized"
      eventIndex?: number
      byteLength?: number
      actualDigest?: CommunityDeliveryDigest
    }

export type CommunityBrowserEventBatchDecodeResult =
  | { ok: true; batch: CommunityBrowserEventBatch; events: CommunityWsEvent[] }
  | {
      ok: false
      reason:
        | "oversized"
        | "non-object"
        | "missing-type"
        | "wrong-type"
        | "invalid-operation-id"
        | "invalid-operation-digest"
        | "invalid-payload"
        | "invalid-event-count"
        | "invalid-child"
      eventIndex?: number
      byteLength?: number
    }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function bytesToHex(bytes: Uint8Array): string {
  let value = ""
  for (const byte of bytes) value += byte.toString(16).padStart(2, "0")
  return value
}

function bytesToBase64Url(bytes: Uint8Array): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"
  let value = ""
  for (let index = 0; index < bytes.length; index += 3) {
    const first = bytes[index] ?? 0
    const second = bytes[index + 1] ?? 0
    const third = bytes[index + 2] ?? 0
    const combined = (first << 16) | (second << 8) | third
    value += alphabet[(combined >>> 18) & 63]
    value += alphabet[(combined >>> 12) & 63]
    if (index + 1 < bytes.length) value += alphabet[(combined >>> 6) & 63]
    if (index + 2 < bytes.length) value += alphabet[combined & 63]
  }
  return value
}

async function sha256(value: Uint8Array): Promise<Uint8Array> {
  const input = new Uint8Array(value.byteLength)
  input.set(value)
  return new Uint8Array(await crypto.subtle.digest("SHA-256", input.buffer))
}

export function isCommunityDeliveryOperationId(value: unknown): value is CommunityDeliveryOperationId {
  return typeof value === "string"
    && utf8ByteLength(value) === COMMUNITY_DELIVERY_OPERATION_ID_BYTES
    && OPERATION_ID_RE.test(value)
}

export function isCommunityDeliveryDigest(value: unknown): value is CommunityDeliveryDigest {
  return typeof value === "string"
    && value.length === COMMUNITY_DELIVERY_DIGEST_HEX_LENGTH
    && DIGEST_RE.test(value)
}

const textEncoder = new TextEncoder()

export async function deriveCommunityDeliveryOperationId(
  messageId: string,
): Promise<CommunityDeliveryOperationId> {
  if (messageId.length === 0 || !isWellFormedUnicode(messageId)) {
    throw new Error("invalid community delivery message id")
  }
  const digest = await sha256(textEncoder.encode(messageId))
  const operationId = `${COMMUNITY_DELIVERY_OPERATION_ID_PREFIX}${bytesToBase64Url(digest)}`
  if (!isCommunityDeliveryOperationId(operationId)) {
    throw new Error("invalid derived community delivery operation id")
  }
  return operationId
}

async function computeCommunityDeliveryDigestFromBodyBytes(
  encoded: readonly Uint8Array[],
): Promise<CommunityDeliveryDigest> {
  let byteLength = 0
  for (const bytes of encoded) {
    byteLength += 4 + bytes.byteLength
  }
  const canonical = new Uint8Array(byteLength)
  const view = new DataView(canonical.buffer)
  let offset = 0
  for (const bytes of encoded) {
    view.setUint32(offset, bytes.byteLength, false)
    offset += 4
    canonical.set(bytes, offset)
    offset += bytes.byteLength
  }
  return bytesToHex(await sha256(canonical))
}

export async function computeCommunityDeliveryDigestFromBodies(
  bodies: readonly string[],
): Promise<CommunityDeliveryDigest> {
  return computeCommunityDeliveryDigestFromBodyBytes(bodies.map((body) => textEncoder.encode(body)))
}

export function prepareCommunityDeliveryEvent(
  value: unknown,
  contract: CommunityContract = COMMUNITY_CONTRACT_VERSION,
): CommunityDeliveryEventPrepareResult {
  const encoded = encodeCommunityBrowserEvent(value, contract)
  if (!encoded.ok) {
    return {
      ok: false,
      reason: encoded.reason === "oversized" ? "oversized-child" : "invalid-child",
      ...(encoded.byteLength === undefined ? {} : { byteLength: encoded.byteLength }),
    }
  }
  return {
    ok: true,
    prepared: {
      contract,
      event: encoded.event,
      envelope: encoded.envelope,
      body: encoded.body,
      bodyBytes: textEncoder.encode(encoded.body),
    },
  }
}

export async function finalizePreparedCommunityDeliveryEvents(
  items: readonly PreparedCommunityDeliveryEvent[],
  contract: CommunityContract = COMMUNITY_CONTRACT_VERSION,
): Promise<CommunityDeliveryPrepareResult> {
  if (items.length < 1 || items.length > MESSAGE_DELIVERY_MAX_EVENTS_PER_USER) {
    return { ok: false, reason: "invalid-event-count" }
  }
  const events: CommunityWsEvent[] = []
  const envelopes: CommunityBrowserEventEnvelope[] = []
  const bodies: string[] = []
  const bodyBytes: Uint8Array[] = []
  for (let eventIndex = 0; eventIndex < items.length; eventIndex += 1) {
    const item = items[eventIndex]!
    if (item.contract !== contract || contract !== COMMUNITY_CONTRACT_VERSION) {
      return { ok: false, reason: "invalid-child", eventIndex }
    }
    events.push(item.event)
    envelopes.push(item.envelope)
    bodies.push(item.body)
    bodyBytes.push(item.bodyBytes)
  }
  return {
    ok: true,
    prepared: {
      contract,
      events,
      envelopes,
      bodies,
      digest: await computeCommunityDeliveryDigestFromBodyBytes(bodyBytes),
    },
  }
}

async function prepareDeliveryEventsWith<T>(
  values: readonly T[],
  contract: CommunityContract,
  encode: (value: T, contract: CommunityContract) => ReturnType<typeof encodeCommunityBrowserEvent>,
): Promise<CommunityDeliveryPrepareResult> {
  if (values.length < 1 || values.length > MESSAGE_DELIVERY_MAX_EVENTS_PER_USER) {
    return { ok: false, reason: "invalid-event-count" }
  }
  const preparedItems: PreparedCommunityDeliveryEvent[] = []
  for (let eventIndex = 0; eventIndex < values.length; eventIndex += 1) {
    const encoded = encode(values[eventIndex]!, contract)
    if (!encoded.ok) {
      return {
        ok: false,
        reason: encoded.reason === "oversized" ? "oversized-child" : "invalid-child",
        eventIndex,
        ...(encoded.byteLength === undefined ? {} : { byteLength: encoded.byteLength }),
      }
    }
    preparedItems.push({
      contract,
      event: encoded.event,
      envelope: encoded.envelope,
      body: encoded.body,
      bodyBytes: textEncoder.encode(encoded.body),
    })
  }
  return finalizePreparedCommunityDeliveryEvents(preparedItems, contract)
}

export function prepareValidatedCommunityDeliveryEvents(
  events: readonly CommunityWsEvent[],
  contract: CommunityContract = COMMUNITY_CONTRACT_VERSION,
): Promise<CommunityDeliveryPrepareResult> {
  return prepareDeliveryEventsWith(events, contract, encodeValidatedCommunityBrowserEvent)
}

export function prepareCommunityDeliveryEvents(
  values: readonly unknown[],
  contract: CommunityContract = COMMUNITY_CONTRACT_VERSION,
): Promise<CommunityDeliveryPrepareResult> {
  return prepareDeliveryEventsWith(values, contract, encodeCommunityBrowserEvent)
}

export async function encodeCommunityBrowserEventBatch(input: {
  operationId: unknown
  operationDigest: unknown
  events: readonly unknown[]
  contract?: CommunityContract
}): Promise<CommunityBrowserEventBatchEncodeResult> {
  if (!isCommunityDeliveryOperationId(input.operationId)) {
    return { ok: false, reason: "invalid-operation-id" }
  }
  if (!isCommunityDeliveryDigest(input.operationDigest)) {
    return { ok: false, reason: "invalid-operation-digest" }
  }
  const prepared = await prepareCommunityDeliveryEvents(input.events, input.contract ?? COMMUNITY_CONTRACT_VERSION)
  if (!prepared.ok) return prepared
  return encodePreparedCommunityBrowserEventBatch({
    operationId: input.operationId,
    operationDigest: input.operationDigest,
    prepared: prepared.prepared,
    contract: input.contract ?? COMMUNITY_CONTRACT_VERSION,
    sourceDigest: prepared.prepared.digest,
  })
}

export function encodePreparedCommunityBrowserEventBatch(input: {
  operationId: unknown
  operationDigest: unknown
  prepared: PreparedCommunityDeliveryEvents
  sourceDigest?: CommunityDeliveryDigest
  contract?: CommunityContract
}): CommunityBrowserEventBatchEncodeResult {
  if (!isCommunityDeliveryOperationId(input.operationId)) {
    return { ok: false, reason: "invalid-operation-id" }
  }
  if (!isCommunityDeliveryDigest(input.operationDigest)) {
    return { ok: false, reason: "invalid-operation-digest" }
  }
  if (input.prepared.digest !== input.operationDigest) {
    return {
      ok: false,
      reason: "digest-mismatch",
      actualDigest: input.prepared.digest,
    }
  }
  if (input.sourceDigest !== undefined && !isCommunityDeliveryDigest(input.sourceDigest)) return { ok: false, reason: "invalid-operation-digest" }
  const contract = input.contract ?? COMMUNITY_CONTRACT_VERSION
  if (contract !== COMMUNITY_CONTRACT_VERSION || input.prepared.contract !== COMMUNITY_CONTRACT_VERSION) return { ok: false, reason: "invalid-contract" }
  if (input.sourceDigest !== undefined && input.sourceDigest !== input.prepared.digest) return { ok: false, reason: "digest-mismatch", actualDigest: input.prepared.digest }
  const envelope = {
    type: communityBrowserEventBatchType(contract),
    operationId: input.operationId,
    operationDigest: input.sourceDigest ?? input.operationDigest,
    wireDigest: input.prepared.digest,
  }
  const prefix = JSON.stringify(envelope).slice(0, -1)
  const body = `${prefix},"events":[${input.prepared.bodies.join(",")}]}`
  const byteLength = utf8ByteLength(body)
  if (byteLength > COMMUNITY_BROWSER_EVENT_BATCH_MAX_BYTES) {
    return { ok: false, reason: "batch-invariant-oversized", byteLength }
  }
  const batch: CommunityBrowserEventBatch = {
    ...envelope,
    events: input.prepared.envelopes,
  }
  return { ok: true, batch, body, byteLength, childBodies: input.prepared.bodies }
}

export function isCommunityBrowserEventBatchCandidate(
  value: unknown,
): value is Record<string, unknown> & { type: `community:events.batch${string}` } {
  return isRecord(value) && typeof value.type === "string" && value.type.startsWith(COMMUNITY_BROWSER_EVENT_BATCH_TYPE)
}

export function decodeCommunityBrowserEventBatch(
  value: unknown,
  encodedByteLength?: number,
): CommunityBrowserEventBatchDecodeResult {
  const byteLength = encodedByteLength ?? utf8ByteLength(JSON.stringify(value))
  if (byteLength > COMMUNITY_BROWSER_EVENT_BATCH_MAX_BYTES) {
    return { ok: false, reason: "oversized", byteLength }
  }
  if (!isRecord(value)) return { ok: false, reason: "non-object" }
  if (typeof value.type !== "string" || value.type.length === 0) {
    return { ok: false, reason: "missing-type" }
  }
  if (value.type !== communityBrowserEventBatchType()) {
    return { ok: false, reason: "wrong-type" }
  }
  if (!isCommunityDeliveryOperationId(value.operationId)) {
    return { ok: false, reason: "invalid-operation-id" }
  }
  if (!isCommunityDeliveryDigest(value.operationDigest)) {
    return { ok: false, reason: "invalid-operation-digest" }
  }
  const contract = COMMUNITY_CONTRACT_VERSION
  if (
    Object.keys(value).length !== 5
    || !isCommunityDeliveryDigest(value.wireDigest)
    || !Object.hasOwn(value, "type")
    || !Object.hasOwn(value, "operationId")
    || !Object.hasOwn(value, "operationDigest")
    || !Object.hasOwn(value, "events")
  ) {
    return { ok: false, reason: "invalid-payload" }
  }
  if (
    !Array.isArray(value.events)
    || value.events.length < 1
    || value.events.length > MESSAGE_DELIVERY_MAX_EVENTS_PER_USER
  ) {
    return { ok: false, reason: "invalid-event-count" }
  }
  const events: CommunityWsEvent[] = []
  const envelopes: CommunityBrowserEventEnvelope[] = []
  for (let eventIndex = 0; eventIndex < value.events.length; eventIndex += 1) {
    const child = decodeCommunityBrowserEvent(value.events[eventIndex], contract)
    if (!child.ok) {
      return { ok: false, reason: "invalid-child", eventIndex }
    }
    events.push(child.event)
    envelopes.push({ ...child.event, schemaVersion: COMMUNITY_CONTRACT_VERSION })
  }
  return {
    ok: true,
    batch: {
      type: communityBrowserEventBatchType(contract),
      wireDigest: value.wireDigest as string,
      operationId: value.operationId,
      operationDigest: value.operationDigest,
      events: envelopes,
    },
    events,
  }
}

export async function encodeCommunityBrowserEventBatchForContract(input: {
  operationId: CommunityDeliveryOperationId
  prepared: PreparedCommunityDeliveryEvents
  contract: CommunityContract
  /** Trusted internal callers that just produced `prepared` in the same request may skip redundant re-Zod + re-SHA-256. */
  skipReverify?: boolean
}): Promise<CommunityBrowserEventBatchEncodeResult> {
  if (!input.skipReverify) {
    const source = await prepareCommunityDeliveryEvents(input.prepared.events, input.prepared.contract)
    if (!source.ok) return source
    if (source.prepared.digest !== input.prepared.digest) return { ok: false, reason: "digest-mismatch", actualDigest: source.prepared.digest }
  }
  if (input.contract !== COMMUNITY_CONTRACT_VERSION || input.prepared.contract !== COMMUNITY_CONTRACT_VERSION) return { ok: false, reason: "invalid-contract" }
  return encodePreparedCommunityBrowserEventBatch({ operationId: input.operationId, operationDigest: input.prepared.digest,
    prepared: input.prepared, contract: input.contract, sourceDigest: input.prepared.digest })
}

export function admitCommunityBrowserEventBatch(value: unknown): CommunityBrowserEventBatchDecodeResult | Promise<CommunityBrowserEventBatchDecodeResult> {
  const decoded = decodeCommunityBrowserEventBatch(value)
  if (!decoded.ok) return decoded
  return computeCommunityDeliveryDigestFromBodies((value as { events: unknown[] }).events.map((event) => JSON.stringify(event)))
    .then((digest) => digest === decoded.batch.wireDigest && digest === decoded.batch.operationDigest ? decoded : { ok: false, reason: "invalid-payload" })
}
