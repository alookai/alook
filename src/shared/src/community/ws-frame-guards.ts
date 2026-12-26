import { COMMUNITY_BROWSER_EVENT_BATCH_TYPE } from "./contract"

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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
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
