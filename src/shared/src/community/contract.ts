import { BUSINESS_SCHEMA_VERSION } from "../business-schema-version"

export const COMMUNITY_BOT_ACTOR_HEADER = "X-Alook-Bot-Id"
export const COMMUNITY_INBOX_CONTEXT_HEADER = "x-alook-inbox-context"

export const COMMUNITY_CONTRACT_HEADER = "X-Alook-Community-Contract"
export const COMMUNITY_CONTRACT_VERSION = BUSINESS_SCHEMA_VERSION
export const COMMUNITY_RESOURCE_CONTRACT_VERSION = BUSINESS_SCHEMA_VERSION
export type CommunityContract = typeof BUSINESS_SCHEMA_VERSION

export const COMMUNITY_BROWSER_EVENT_BATCH_TYPE = "community:events.batch" as const
export const MESSAGE_DELIVERY_MAX_EVENTS_PER_USER = 5
export const COMMUNITY_BROWSER_EVENT_MAX_BYTES = 65_536
export const COMMUNITY_BROWSER_EVENT_BATCH_ENVELOPE_BYTES = 1_024
export const COMMUNITY_BROWSER_EVENT_BATCH_MAX_BYTES =
  MESSAGE_DELIVERY_MAX_EVENTS_PER_USER * COMMUNITY_BROWSER_EVENT_MAX_BYTES
  + COMMUNITY_BROWSER_EVENT_BATCH_ENVELOPE_BYTES

// RFC 6455 / WHATWG WebSocket.close(code) permits only 1000 or 3000-4999 from browsers/WKWebView.
export const WS_CLOSE_COMMUNITY_ADMISSION_OVERLOADED = 4011

export type CommunityBrowserEventFailureReason =
  | "oversized"
  | "invalid-json"
  | "non-object"
  | "missing-type"
  | "wrong-family"
  | "unknown-community-type"
  | "invalid-payload"
  | "invalid-target"
  | "too-many-targets"
  | "pre-auth-frame"
  | "duplicate-auth-ok"

const BATCH_VERSION_RE = /^community:events\.batch\.v(\d+)$/

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

export function communityBrowserEventBatchType(contract: number = COMMUNITY_CONTRACT_VERSION) {
  if (contract !== COMMUNITY_CONTRACT_VERSION) throw new Error("unsupported community event contract")
  return `${COMMUNITY_BROWSER_EVENT_BATCH_TYPE}.v${COMMUNITY_CONTRACT_VERSION}` as const
}

export function parseCommunityBrowserEventBatchVersion(type: string): number | undefined {
  const match = BATCH_VERSION_RE.exec(type)
  if (!match) return undefined
  const version = Number(match[1])
  return Number.isSafeInteger(version) && version > 0 ? version : undefined
}

export function isCommunityEventCandidate(
  value: unknown,
): value is Record<string, unknown> & { type: `community:${string}` } {
  return isRecord(value) && typeof value.type === "string" && value.type.startsWith("community:")
}

export function isCommunityBrowserEventBatchCandidate(
  value: unknown,
): value is Record<string, unknown> & { type: `community:events.batch${string}` } {
  return isRecord(value)
    && typeof value.type === "string"
    && value.type.startsWith(COMMUNITY_BROWSER_EVENT_BATCH_TYPE)
}

export function requestedCommunityContract(headers: Pick<Headers, "get">): CommunityContract | null {
  return headers.get(COMMUNITY_CONTRACT_HEADER) === String(BUSINESS_SCHEMA_VERSION) ? BUSINESS_SCHEMA_VERSION : null
}

export function requestsCommunityContract(headers: Pick<Headers, "get">): boolean {
  return requestedCommunityContract(headers) === BUSINESS_SCHEMA_VERSION
}
