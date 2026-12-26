import {
  COMMUNITY_BROWSER_EVENT_BATCH_MAX_BYTES,
  COMMUNITY_BROWSER_EVENT_MAX_BYTES,
  communityBrowserEventBatchType,
  isCommunityBrowserEventBatchCandidate,
  isCommunityEventCandidate,
  parseCommunityBrowserEventBatchVersion,
  type CommunityBrowserEventFailureReason,
  type CommunityContract,
} from "@alook/shared/community-contract"

const textEncoder = new TextEncoder()
const SAFE_TYPE_RE = /^[a-z0-9_.:-]+$/i

export type ParsedStreamFrame =
  | { kind: "pong" }
  | { kind: "drop"; reason: CommunityBrowserEventFailureReason; frame?: Record<string, unknown> }
  | { kind: "auth.error"; communityContract: unknown }
  | { kind: "connection.pong"; msg: Record<string, unknown> }
  | { kind: "auth.ok"; msg: Record<string, unknown> }
  | { kind: "message"; msg: Record<string, unknown> & { type: string } }

export type CommunityFrameCheck =
  | { ok: true; isBatch: boolean }
  | { ok: false; reason: "oversized"; byteCount: number }
  | { ok: false; reason: "invalid-payload"; mismatchVersion: unknown }

export function parsePeerContractVersion(version: unknown): number | undefined {
  return typeof version === "number" && Number.isSafeInteger(version) && version > 0 ? version : undefined
}

export function sanitizeEventType(type: string): string {
  return SAFE_TYPE_RE.test(type) && type.length <= 96 ? type : "unknown"
}

export function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (typeof value === "object" || typeof value === "function")
    && value !== null
    && typeof (value as PromiseLike<unknown>).then === "function"
}

export function isPlainOutboundFrame(value: unknown): value is Record<string, unknown> & { type: string } {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  if (proto !== Object.prototype && proto !== null) return false
  const type = (value as Record<string, unknown>).type
  return typeof type === "string" && type.length > 0
}

export function parseStreamFrame(raw: unknown): ParsedStreamFrame {
  if (typeof raw !== "string") return { kind: "drop", reason: "invalid-json" }
  if (raw === "pong") return { kind: "pong" }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return { kind: "drop", reason: "invalid-json" }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { kind: "drop", reason: "non-object" }
  }
  const msg = parsed as Record<string, unknown>
  if (msg.type === "auth.error") return { kind: "auth.error", communityContract: msg.communityContract }
  if (typeof msg.type !== "string" || msg.type.length === 0) {
    return { kind: "drop", reason: "missing-type", frame: msg }
  }
  if (msg.type === "connection.pong") return { kind: "connection.pong", msg }
  if (msg.type === "auth.ok") return { kind: "auth.ok", msg }
  return { kind: "message", msg: msg as Record<string, unknown> & { type: string } }
}

export function checkCommunityFrame(
  msg: Record<string, unknown> & { type: string },
  rawData: string,
  contract: CommunityContract,
): CommunityFrameCheck {
  const isBatch = isCommunityBrowserEventBatchCandidate(msg)
  if (isCommunityEventCandidate(msg) || isBatch) {
    const maxBytes = isBatch ? COMMUNITY_BROWSER_EVENT_BATCH_MAX_BYTES : COMMUNITY_BROWSER_EVENT_MAX_BYTES
    const byteCount = rawData.length * 3 <= maxBytes
      ? rawData.length
      : textEncoder.encode(rawData).byteLength
    if (byteCount > maxBytes) return { ok: false, reason: "oversized", byteCount }
  }
  if (isBatch && msg.type !== communityBrowserEventBatchType(contract)) {
    return {
      ok: false,
      reason: "invalid-payload",
      mismatchVersion: parseCommunityBrowserEventBatchVersion(msg.type) ?? msg.schemaVersion,
    }
  }
  if (isCommunityEventCandidate(msg) && !isBatch && msg.schemaVersion !== contract) {
    return { ok: false, reason: "invalid-payload", mismatchVersion: msg.schemaVersion }
  }
  return { ok: true, isBatch }
}

export function createAdmissionQueue(maxPending: number, onOverload: () => void) {
  let chain = Promise.resolve()
  let pending = 0
  return {
    get size() {
      return pending
    },
    enqueue(task: () => Promise<void>, onError: (err: unknown) => void): boolean {
      if (pending >= maxPending) {
        onOverload()
        return false
      }
      pending += 1
      chain = chain
        .then(task)
        .catch(onError)
        .finally(() => { pending -= 1 })
      return true
    },
  }
}
