import { isMobile, tauriInvoke } from "@alook/shared/mode"
import { isSafeRedirectPath } from "@alook/shared/safe-redirect"

export const MOBILE_STORE_URLS = {
  ios: "https://apps.apple.com/app/alook-ai/id6808140039",
  android: "https://play.google.com/store/apps/details?id=ai.alook.android",
} as const

const MOBILE_HANDOFF_TOKEN_RE = /^[A-Za-z0-9_-]{32,128}$/
const API_PREFIX = "/api/auth/mobile-handoff"
const NATIVE_APP_SCHEME = "ai.alook"

export type MobileHandoffApiErrorCode =
  | "rate_limited" | "invalid_or_expired" | "invalid_state"
  | "not_found" | "temporarily_unavailable" | "invalid_handoff" | "network"

export type MobileHandoffResult<T> =
  | { ok: true; data: T }
  | { ok: false; code: MobileHandoffApiErrorCode; status: number }

export type MobileHandoffCreateResponse = {
  sessionId: string; qrUrl: string; code: string; expiresAt: number; ttlMs: number
}
export type MobileHandoffStatusResponse = {
  status:
    | "pending" | "scanned" | "approved" | "exchanging" | "consumed"
    | "rejected" | "cancelled" | "replaced" | "failed" | "expired"
  deviceHint?: string
  expiresAt: number
  confirmExpiresAt?: number
}
export type MobileHandoffClaimResponse = { claimId: string; status: "scanned"; expiresAt: number }
export type MobileHandoffDecisionResponse = { status: "approved"; expiresAt: number } | { status: "rejected" }
export type MobileHandoffExchangeResponse =
  | { status: "waiting_approval"; expiresAt: number }
  | { status: "authenticated"; redirectPath: string }
  | { status: "expired" }
  | { status: "rejected" }

const KNOWN_ERRORS = new Set<MobileHandoffApiErrorCode>([
  "rate_limited", "invalid_or_expired", "invalid_state", "not_found", "invalid_handoff",
])

const toBase64Url = (bytes: Uint8Array): string =>
  btoa(Array.from(bytes, (b) => String.fromCharCode(b)).join(""))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "")

export async function createMobileHandoffPkce(): Promise<{ verifier: string; challenge: string }> {
  const verifier = toBase64Url(crypto.getRandomValues(new Uint8Array(32)))
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))
  return { verifier, challenge: toBase64Url(new Uint8Array(digest)) }
}

export function parseMobileHandoffFragment(hash: string): string | null {
  if (!hash.startsWith("#")) return null
  const token = new URLSearchParams(hash.slice(1)).get("t")?.trim() ?? ""
  return MOBILE_HANDOFF_TOKEN_RE.test(token) ? token : null
}

export function consumeMobileHandoffFragment(): string | null {
  if (typeof window === "undefined" || !window.location.hash) return null
  const token = parseMobileHandoffFragment(window.location.hash)
  try {
    window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}`)
  } catch {
    // Ignore history API restrictions in embedded test contexts.
  }
  return token
}

export const buildMobileAppTrampolineUrl = (token: string): string =>
  `${NATIVE_APP_SCHEME}://sign-in/mobile#t=${encodeURIComponent(token)}`

type TauriChannelCtor = new () => { onmessage: (payload?: unknown) => void }
type TauriWindowBridge = { __TAURI__?: { core?: { Channel?: TauriChannelCtor } } }

export async function takeNativeMobileHandoffToken(): Promise<string | null> {
  if (!isMobile()) return null
  try {
    const raw = await tauriInvoke<string | null>("mobile_handoff_take_token")
    if (typeof raw !== "string") return null
    const token = raw.trim()
    return MOBILE_HANDOFF_TOKEN_RE.test(token) ? token : null
  } catch {
    return null
  }
}

export async function listenNativeMobileHandoff(onPending: () => void): Promise<() => void> {
  if (!isMobile() || typeof window === "undefined") return () => {}
  const Channel = (window as unknown as TauriWindowBridge).__TAURI__?.core?.Channel
  if (!Channel) return () => {}
  try {
    const channel = new Channel()
    channel.onmessage = () => { onPending() }
    const registrationId = await tauriInvoke<number>("mobile_handoff_listen", { channel })
    return () => { void tauriInvoke("mobile_handoff_unlisten", { registrationId }).catch(() => {}) }
  } catch {
    return () => {}
  }
}

export function formatSixDigitCode(code: string): string {
  const digits = code.replace(/\D/g, "").slice(0, 6)
  return digits.length === 6 ? `${digits.slice(0, 3)} ${digits.slice(3)}` : digits
}

function classifyError(status: number, err: unknown): MobileHandoffApiErrorCode {
  if (status === 429) return "rate_limited"
  if (typeof err === "string" && KNOWN_ERRORS.has(err as MobileHandoffApiErrorCode)) {
    return err as MobileHandoffApiErrorCode
  }
  return status === 404 ? "not_found" : "temporarily_unavailable"
}

async function postMobileHandoff<T>(
  endpoint: string,
  payload?: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<MobileHandoffResult<T>> {
  let response: Response
  try {
    response = await fetch(`${API_PREFIX}/${endpoint}`, {
      method: "POST",
      credentials: "include",
      cache: "no-store",
      headers: { "Content-Type": "application/json" },
      ...(payload !== undefined ? { body: JSON.stringify(payload) } : {}),
      ...(signal ? { signal } : {}),
    })
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") throw error
    return { ok: false, code: "network", status: 0 }
  }
  let body: Record<string, unknown> | null = null
  try {
    const parsed: unknown = await response.json()
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      body = parsed as Record<string, unknown>
    }
  } catch {
    body = null
  }
  return !response.ok || !body
    ? { ok: false, code: classifyError(response.status, body?.error), status: response.status }
    : { ok: true, data: body as T }
}

export const createMobileHandoff = (signal?: AbortSignal) =>
  postMobileHandoff<MobileHandoffCreateResponse>("create", undefined, signal)
export const getMobileHandoffStatus = (sessionId: string, signal?: AbortSignal) =>
  postMobileHandoff<MobileHandoffStatusResponse>("status", { sessionId }, signal)
export const claimMobileHandoff = (
  payload: { qrToken: string; claimChallenge: string } | { code: string; claimChallenge: string },
  signal?: AbortSignal,
) => postMobileHandoff<MobileHandoffClaimResponse>("claim", payload, signal)
export const decideMobileHandoff = (sessionId: string, action: "approve" | "reject", signal?: AbortSignal) =>
  postMobileHandoff<MobileHandoffDecisionResponse>("decision", { sessionId, action }, signal)
export async function exchangeMobileHandoff(
  claimId: string,
  claimVerifier: string,
  signal?: AbortSignal,
): Promise<MobileHandoffResult<MobileHandoffExchangeResponse>> {
  const res = await postMobileHandoff<MobileHandoffExchangeResponse>("exchange", { claimId, claimVerifier }, signal)
  if (res.ok && res.data.status === "authenticated") {
    const redirectPath = isSafeRedirectPath(res.data.redirectPath) ? res.data.redirectPath : "/c/me"
    return { ok: true, data: { status: "authenticated", redirectPath } }
  }
  return res
}
