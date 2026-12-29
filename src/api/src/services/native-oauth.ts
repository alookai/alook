import {
  nativeOauthAttemptIdSchema,
  nativeOauthExchangeSchema,
  nativeOauthProofSchema,
  nativeOauthRegistrationSchema,
  nativeOauthStatusRequestSchema,
  type NativeOauthFailureCode,
  type NativeOauthPlatform,
  type NativeOauthProvider,
} from "@alook/shared"
import {
  formatFirstTouchClearSetCookie,
  formatLastLoginMethodSetCookie,
} from "@alook/shared/attribution-validation"
import { AUTH_STATUS_PAGE_CSP, renderAuthStatusPage } from "@alook/shared/auth-status-page"

export {
  nativeOauthExchangeSchema,
  nativeOauthProofSchema,
  nativeOauthRegistrationSchema,
  nativeOauthStatusRequestSchema,
}

const MAX_JSON_BODY_BYTES = 4096
const NATIVE_OAUTH_RETURN_ORIGIN = "https://auth.alook.ai"
const NATIVE_OAUTH_RETURN_PATH = "/auth/native/return"

export const nativeOauthSecurityHeaders = {
  "Cache-Control": "no-store, max-age=0",
  Pragma: "no-cache",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
} as const

function mergeSecurityHeaders(headers?: HeadersInit): Headers {
  const merged = new Headers(headers)
  for (const [name, value] of Object.entries(nativeOauthSecurityHeaders)) {
    merged.set(name, value)
  }
  return merged
}

export function nativeOauthJson(
  body: unknown,
  init: ResponseInit = {},
): Response {
  return Response.json(body, {
    ...init,
    headers: mergeSecurityHeaders(init.headers),
  })
}

function nativeOauthHtml(
  body: string,
  init: ResponseInit = {},
): Response {
  const headers = mergeSecurityHeaders(init.headers)
  headers.set("Content-Type", "text/html; charset=utf-8")
  return new Response(body, { ...init, headers })
}

export function nativeOauthRedirect(
  location: string,
  sourceHeaders?: Headers,
): Response {
  const headers = mergeSecurityHeaders()
  headers.set("Location", location)
  if (sourceHeaders) copySetCookieHeaders(sourceHeaders, headers)
  return new Response(null, { status: 302, headers })
}

export function nativeOauthErrorPage(status: number): Response {
  return nativeOauthHtml(renderAuthStatusPage("unavailable"), {
    status,
    headers: {
      "Content-Security-Policy": AUTH_STATUS_PAGE_CSP,
    },
  })
}

export function copySetCookieHeaders(source: Headers, target: Headers): void {
  for (const cookie of source.getSetCookie()) target.append("Set-Cookie", cookie)
}

async function readBoundedText(
  request: Request,
  maxBytes: number,
): Promise<string | null> {
  if (!request.body) return ""
  const reader = request.body.getReader()
  const decoder = new TextDecoder()
  let total = 0
  let body = ""
  while (true) {
    const { done, value } = await reader.read()
    if (done) return body + decoder.decode()
    total += value.byteLength
    if (total > maxBytes) {
      await reader.cancel()
      return null
    }
    body += decoder.decode(value, { stream: true })
  }
}

type ParsedNativeJson<T> =
  | { ok: true; data: T }
  | { ok: false; response: Response }

type StrictSchema<T> = {
  safeParse(value: unknown):
    | { success: true; data: T }
    | { success: false }
}

function isLoopbackHostname(hostname: string): boolean {
  return hostname === "localhost"
    || hostname === "127.0.0.1"
    || hostname === "[::1]"
}

export function isNativeOauthRequestTarget(
  request: Request,
  expectedBaseUrl: string,
): boolean {
  if (!expectedBaseUrl) return false
  let expectedUrl: URL
  try {
    expectedUrl = new URL(expectedBaseUrl)
  } catch {
    return false
  }
  const requestUrl = new URL(request.url)
  if (requestUrl.origin === expectedUrl.origin) return true
  return isLoopbackHostname(requestUrl.hostname)
    && isLoopbackHostname(expectedUrl.hostname)
    && request.headers.get("Host") === expectedUrl.host
}

export async function parseNativeOauthJson<T>(
  request: Request,
  expectedBaseUrl: string,
  schema: StrictSchema<T>,
): Promise<ParsedNativeJson<T>> {
  const expectedUrl = new URL(expectedBaseUrl)
  const expectedOrigin = expectedUrl.origin
  if (
    !isNativeOauthRequestTarget(request, expectedBaseUrl)
    || request.headers.get("Origin") !== expectedOrigin
  ) {
    return {
      ok: false,
      response: nativeOauthJson({ error: "invalid_request" }, { status: 403 }),
    }
  }

  const contentType = request.headers.get("Content-Type")?.split(";", 1)[0]?.trim().toLowerCase()
  if (contentType !== "application/json") {
    return {
      ok: false,
      response: nativeOauthJson({ error: "invalid_request" }, { status: 415 }),
    }
  }

  const declaredLength = Number(request.headers.get("Content-Length"))
  if (Number.isFinite(declaredLength) && declaredLength > MAX_JSON_BODY_BYTES) {
    return {
      ok: false,
      response: nativeOauthJson({ error: "invalid_request" }, { status: 413 }),
    }
  }

  const text = await readBoundedText(request, MAX_JSON_BODY_BYTES)
  if (text === null) {
    return {
      ok: false,
      response: nativeOauthJson({ error: "invalid_request" }, { status: 413 }),
    }
  }

  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return {
      ok: false,
      response: nativeOauthJson({ error: "invalid_request" }, { status: 400 }),
    }
  }
  const parsed = schema.safeParse(value)
  if (!parsed.success) {
    return {
      ok: false,
      response: nativeOauthJson({ error: "invalid_request" }, { status: 400 }),
    }
  }
  return { ok: true, data: parsed.data }
}

export async function sha256Hex(value: string): Promise<string> {
  const bytes = new TextEncoder().encode(value)
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("")
}

export function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = ""
  for (const byte of bytes) {
    binary += String.fromCharCode(byte)
  }
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "")
}

export async function pkceChallenge(verifier: string): Promise<string> {
  const bytes = new TextEncoder().encode(verifier)
  return bytesToBase64Url(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)))
}

export function nativeOauthStartUrl(baseUrl: string, attemptId: string): string {
  const url = new URL("/auth/native/start", baseUrl)
  url.searchParams.set("attempt", attemptId)
  return url.toString()
}

export function setWebViewAnalyticsCookie(
  headers: Headers,
  authKind: "signin" | "signup",
  provider: NativeOauthProvider,
  secure: boolean,
): void {
  const name = authKind === "signup" ? "is_new_signup" : "is_sign_in"
  const suffix = `Max-Age=60; Path=/; SameSite=Lax${secure ? "; Secure" : ""}`
  headers.append("Set-Cookie", `${name}=${provider}; ${suffix}`)
  headers.append("Set-Cookie", formatLastLoginMethodSetCookie(provider, secure))
}

export type NativeOauthCallbackKind = "signin" | "signup" | "error"

export function nativeOauthCallbackUrls(
  baseUrl: string,
  attemptId: string,
  cbProofs: Record<NativeOauthCallbackKind, string>,
) {
  const create = (kind: NativeOauthCallbackKind) => {
    const url = new URL("/auth/native/callback", baseUrl)
    url.searchParams.set("attempt", attemptId)
    url.searchParams.set("kind", kind)
    url.searchParams.set("cb", cbProofs[kind])
    return url.toString()
  }
  return {
    callbackURL: create("signin"),
    newUserCallbackURL: create("signup"),
    errorCallbackURL: create("error"),
  } as const
}

function isMobilePlatform(platform: NativeOauthPlatform): boolean {
  return platform === "ios" || platform === "android"
}

export function nativeClientType(platform: NativeOauthPlatform): "mobile" | "desktop" {
  return isMobilePlatform(platform) ? "mobile" : "desktop"
}

export function nativeOauthReturnUrl(
  platform: NativeOauthPlatform,
  attemptId: string,
  result: { code: string } | { status: NativeOauthFailureCode },
): string {
  const url = isMobilePlatform(platform)
    ? new URL(NATIVE_OAUTH_RETURN_PATH, NATIVE_OAUTH_RETURN_ORIGIN)
    : new URL("ai.alook.desktop://auth/native/return")
  url.searchParams.set("attempt", attemptId)
  if ("code" in result) url.searchParams.set("code", result.code)
  else url.searchParams.set("status", result.status)
  return url.toString()
}

export function sanitizeOauthFailure(
  error: string | null,
): "access_denied" | "provider_error" | "oauth_callback_failed" {
  if (error === "access_denied") return "access_denied"
  if (error === "no_code" || error === "invalid_code" || error === "oauth_provider_not_found") {
    return "provider_error"
  }
  return "oauth_callback_failed"
}

export function expireBrowserAnalyticsCookies(headers: Headers, secure: boolean): void {
  const suffix = `Max-Age=0; Path=/; SameSite=Lax${secure ? "; Secure" : ""}`
  headers.append("Set-Cookie", `is_new_signup=; ${suffix}`)
  headers.append("Set-Cookie", `is_sign_in=; ${suffix}`)
  headers.append("Set-Cookie", formatFirstTouchClearSetCookie(secure))
}

export function isNativeOauthAttemptId(value: string | null): value is string {
  return value !== null && nativeOauthAttemptIdSchema.safeParse(value).success
}
