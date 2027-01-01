import type {
  QrSigninCancelResponse,
  QrSigninCreateResponse,
  QrSigninDecisionResponse,
  QrSigninPollResponse,
  QrSigninScanResponse,
} from "@alook/shared"
import type {
  QrSigninClientType,
  QrSigninScannerClientType,
} from "@alook/shared/cross-device-qr-auth-values"
import { isMobile, tauriInvoke } from "@alook/shared/mode"
import { isSafeRedirectPath } from "@alook/shared/safe-redirect"

export const MOBILE_STORE_URLS = {
  ios: "https://apps.apple.com/app/alook-ai/id6808140039",
  android: "https://play.google.com/store/apps/details?id=ai.alook.android",
} as const

const CROSS_DEVICE_QR_TOKEN_RE = /^[A-Za-z0-9_-]{32,128}$/
const CROSS_DEVICE_QR_B64URL_32_RE = /^[A-Za-z0-9_-]{43}$/
const QR_SIGNIN_API_PREFIX = "/api/auth/qr-signin"
const NATIVE_APP_SCHEME = "ai.alook"

export type CrossDeviceQrFragmentPayload = {
  token: string
  secret?: string
}

export type QrAuthApiErrorCode =
  | "rate_limited"
  | "invalid_or_expired"
  | "invalid_state"
  | "not_found"
  | "temporarily_unavailable"
  | "invalid_handoff"
  | "network"

export type QrAuthResult<T> =
  | { ok: true; data: T }
  | { ok: false; code: QrAuthApiErrorCode; status: number }

const KNOWN_ERRORS = new Set<QrAuthApiErrorCode>([
  "rate_limited",
  "invalid_or_expired",
  "invalid_state",
  "not_found",
  "invalid_handoff",
])

const toBase64Url = (bytes: Uint8Array): string =>
  btoa(Array.from(bytes, (b) => String.fromCharCode(b)).join(""))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "")

export async function createCrossDeviceQrPkce(): Promise<{ verifier: string; challenge: string }> {
  const verifier = toBase64Url(crypto.getRandomValues(new Uint8Array(32)))
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))
  return { verifier, challenge: toBase64Url(new Uint8Array(digest)) }
}

export function parseCrossDeviceQrPayload(
  raw: string | null | undefined,
): CrossDeviceQrFragmentPayload | null {
  if (!raw) return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  const body = trimmed.startsWith("#") ? trimmed.slice(1) : trimmed
  if (!body.includes("=")) {
    return CROSS_DEVICE_QR_TOKEN_RE.test(body) ? { token: body } : null
  }
  let token: string | undefined
  let secret: string | undefined
  for (const part of body.split("&")) {
    const eq = part.indexOf("=")
    if (eq <= 0) return null
    const key = part.slice(0, eq)
    const val = part.slice(eq + 1)
    if (key === "t" && token === undefined && CROSS_DEVICE_QR_TOKEN_RE.test(val)) token = val
    else if (key === "s" && secret === undefined && CROSS_DEVICE_QR_B64URL_32_RE.test(val)) secret = val
    else return null
  }
  if (!token) return null
  return secret ? { token, secret } : { token }
}

export function serializeCrossDeviceQrFragment(payload: CrossDeviceQrFragmentPayload): string {
  return payload.secret ? `t=${payload.token}&s=${payload.secret}` : payload.token
}

export function buildCrossDeviceQrDisplayUrl(qrUrl: string, payload: CrossDeviceQrFragmentPayload): string {
  const frag = `t=${payload.token}${payload.secret ? `&s=${payload.secret}` : ""}`
  try {
    const u = new URL(qrUrl)
    return `${u.origin}${u.pathname}${u.search}#${frag}`
  } catch {
    const hashIdx = qrUrl.indexOf("#")
    const base = hashIdx >= 0 ? qrUrl.slice(0, hashIdx) : qrUrl
    return `${base}#${frag}`
  }
}

export function parseCrossDeviceQrFragment(hash: string): string | null {
  if (!hash.startsWith("#")) return null
  const parsed = parseCrossDeviceQrPayload(hash)
  return parsed ? serializeCrossDeviceQrFragment(parsed) : null
}

export function consumeCrossDeviceQrFragment(): string | null {
  if (typeof window === "undefined" || !window.location.hash) return null
  const token = parseCrossDeviceQrFragment(window.location.hash)
  try {
    window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}`)
  } catch {
    // Ignore history API restrictions in embedded test contexts.
  }
  return token
}

export const buildCrossDeviceAppTrampolineUrl = (payloadOrToken: string): string => {
  const parsed = parseCrossDeviceQrPayload(payloadOrToken)
  if (!parsed) return `${NATIVE_APP_SCHEME}://sign-in/mobile#t=${encodeURIComponent(payloadOrToken)}`
  const frag = parsed.secret
    ? `t=${encodeURIComponent(parsed.token)}&s=${encodeURIComponent(parsed.secret)}`
    : `t=${encodeURIComponent(parsed.token)}`
  return `${NATIVE_APP_SCHEME}://sign-in/mobile#${frag}`
}

type TauriChannelCtor = new () => { onmessage: (payload?: unknown) => void }
type TauriWindowBridge = { __TAURI__?: { core?: { Channel?: TauriChannelCtor } } }

export async function takeNativeCrossDeviceQrToken(): Promise<string | null> {
  if (!isMobile()) return null
  try {
    const raw = await tauriInvoke<string | null>("mobile_handoff_take_token")
    if (typeof raw !== "string") return null
    const parsed = parseCrossDeviceQrPayload(raw)
    return parsed ? serializeCrossDeviceQrFragment(parsed) : null
  } catch {
    return null
  }
}

export async function listenNativeCrossDeviceQr(onPending: () => void): Promise<() => void> {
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

function classifyQrAuthError(status: number, err: unknown): QrAuthApiErrorCode {
  if (status === 429) return "rate_limited"
  if (typeof err === "string" && KNOWN_ERRORS.has(err as QrAuthApiErrorCode)) {
    return err as QrAuthApiErrorCode
  }
  return status === 404 ? "not_found" : "temporarily_unavailable"
}

export async function postQrAuthJson<T>(
  url: string,
  payload?: Record<string, unknown>,
  options?: { signal?: AbortSignal; keepalive?: boolean; acceptBodyOnStatus?: number },
): Promise<QrAuthResult<T>> {
  let response: Response
  try {
    response = await fetch(url, {
      method: "POST",
      credentials: "include",
      cache: "no-store",
      headers: { "Content-Type": "application/json" },
      ...(payload !== undefined ? { body: JSON.stringify(payload) } : {}),
      ...(options?.signal ? { signal: options.signal } : {}),
      ...(options?.keepalive ? { keepalive: true } : {}),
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
  const acceptedStatus =
    options?.acceptBodyOnStatus !== undefined && response.status === options.acceptBodyOnStatus
  if (body && (response.ok || acceptedStatus)) {
    return { ok: true, data: body as T }
  }
  return { ok: false, code: classifyQrAuthError(response.status, body?.error), status: response.status }
}

export const createQrSignin = (
  payload: { pkceChallenge: string; clientType: QrSigninClientType; redirectPath?: string },
  signal?: AbortSignal,
) => postQrAuthJson<QrSigninCreateResponse>(`${QR_SIGNIN_API_PREFIX}/create`, payload, { signal })

export async function pollQrSignin(
  sessionId: string,
  pkceVerifier: string,
  signal?: AbortSignal,
): Promise<QrAuthResult<QrSigninPollResponse>> {
  const res = await postQrAuthJson<QrSigninPollResponse>(
    `${QR_SIGNIN_API_PREFIX}/poll`,
    { sessionId, pkceVerifier },
    { signal },
  )
  if (res.ok && res.data.status === "authenticated") {
    const redirectPath = isSafeRedirectPath(res.data.redirectPath) ? res.data.redirectPath : "/c/me"
    return { ok: true, data: { status: "authenticated", redirectPath } }
  }
  return res
}

export const cancelQrSignin = (
  sessionId: string,
  pkceVerifier: string,
  options?: { signal?: AbortSignal; keepalive?: boolean },
) =>
  postQrAuthJson<QrSigninCancelResponse>(
    `${QR_SIGNIN_API_PREFIX}/cancel`,
    { sessionId, pkceVerifier },
    options,
  )

export const scanQrSignin = (
  qrToken: string,
  scannerClientType: QrSigninScannerClientType,
  signal?: AbortSignal,
) =>
  postQrAuthJson<QrSigninScanResponse>(
    `${QR_SIGNIN_API_PREFIX}/scan`,
    { qrToken, scannerClientType },
    { signal },
  )

export async function decideQrSignin(
  payload:
    | { sessionId: string; action: "approve"; challengeCode?: string }
    | { sessionId: string; action: "reject" },
  signal?: AbortSignal,
): Promise<QrAuthResult<QrSigninDecisionResponse>> {
  const res = await postQrAuthJson<QrSigninDecisionResponse>(
    `${QR_SIGNIN_API_PREFIX}/decision`,
    payload,
    { signal, acceptBodyOnStatus: 400 },
  )
  if (res.ok && res.data.status === "failed" && res.data.reason !== "number_mismatch") {
    return { ok: false, code: "invalid_state", status: 400 }
  }
  if (res.ok && !("status" in res.data)) {
    return { ok: false, code: "temporarily_unavailable", status: 400 }
  }
  return res
}
