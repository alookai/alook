import { queries, withD1Retry, type Database } from "@alook/shared/db"
import { createLogger } from "@alook/shared/logger"
import { bytesToBase64Url } from "./native-oauth"

const log = createLogger({ service: "api-session-auth" })

export const API_SESSION_ACCOUNT_HEADER = "X-Alook-Account-Id"
export const API_SESSION_ACCOUNT_MISMATCH_HEADER = "X-Alook-Account-Mismatch"

const SESSION_TOKEN_COOKIE = "better-auth.session_token"
const SECURE_SESSION_TOKEN_COOKIE = `__Secure-${SESSION_TOKEN_COOKIE}`
const SESSION_DATA_COOKIE = "better-auth.session_data"
const SECURE_SESSION_DATA_COOKIE = `__Secure-${SESSION_DATA_COOKIE}`
const ANALYTICS_UID_COOKIE = "alook_analytics_uid"
export const SECURE_ANALYTICS_UID_COOKIE = `__Secure-${ANALYTICS_UID_COOKIE}`
const ANALYTICS_UID_VERSION = "v1"
const ANALYTICS_UID_DOMAIN = "alook-analytics-uid:"
const ANALYTICS_UID_MAX_AGE_SECONDS = 30 * 24 * 60 * 60
const ANALYTICS_UID_REFRESH_THRESHOLD_SECONDS = 24 * 60 * 60
const ANALYTICS_UID_USER_RE = /^[A-Za-z0-9_-]{1,48}$/
const ANALYTICS_UID_TOKEN_HASH_RE = /^[0-9a-f]{32}$/

const HMAC_ALGORITHM = { name: "HMAC", hash: "SHA-256" } as const
const encoder = new TextEncoder()
const decoder = new TextDecoder()

let cachedKeySecret: string | undefined
let cachedHmacKey: CryptoKey | undefined

async function getHmacKey(secret: string): Promise<CryptoKey> {
  if (cachedKeySecret === secret && cachedHmacKey) {
    return cachedHmacKey
  }
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    HMAC_ALGORITHM,
    false,
    ["sign", "verify"],
  )
  cachedKeySecret = secret
  cachedHmacKey = key
  return key
}

async function sessionTokenHashHex(sessionToken: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(sessionToken))
  return Array.from(new Uint8Array(digest).slice(0, 16), (b) => b.toString(16).padStart(2, "0")).join("")
}

function decodeCookieValue(raw: string): string {
  try {
    return decodeURIComponent(raw)
  } catch {
    return raw
  }
}

export function parseCookieHeader(cookieHeader: string | null): Map<string, string> {
  const cookies = new Map<string, string>()
  if (!cookieHeader) return cookies
  for (const part of cookieHeader.split(";")) {
    const trimmed = part.trim()
    if (!trimmed) continue
    const eqIndex = trimmed.indexOf("=")
    if (eqIndex <= 0) continue
    const name = trimmed.slice(0, eqIndex).trim()
    const rawValue = trimmed.slice(eqIndex + 1).trim()
    if (!name || cookies.has(name)) continue
    cookies.set(name, decodeCookieValue(rawValue))
  }
  return cookies
}

function base64ToBytes(value: string): Uint8Array<ArrayBuffer> | null {
  try {
    const bin = atob(value)
    const bytes = new Uint8Array(new ArrayBuffer(bin.length))
    for (let i = 0; i < bin.length; i += 1) {
      bytes[i] = bin.charCodeAt(i)
    }
    return bytes
  } catch {
    return null
  }
}

function base64UrlToBytes(value: string): Uint8Array<ArrayBuffer> | null {
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/")
  const remainder = normalized.length % 4
  if (remainder === 1) return null
  const padded = remainder === 0 ? normalized : normalized + "=".repeat(4 - remainder)
  return base64ToBytes(padded)
}

export async function verifySignedCookieToken(
  signedValue: string,
  secret: string,
): Promise<string | null> {
  const dotIndex = signedValue.lastIndexOf(".")
  if (dotIndex < 1) return null
  const token = signedValue.slice(0, dotIndex)
  const signature = signedValue.slice(dotIndex + 1)
  if (signature.length !== 44 || !signature.endsWith("=")) return null
  const sigBytes = base64ToBytes(signature)
  if (!sigBytes) return null
  try {
    const key = await getHmacKey(secret)
    const valid = await crypto.subtle.verify(HMAC_ALGORITHM, key, sigBytes, encoder.encode(token))
    return valid ? token : null
  } catch {
    return null
  }
}

function readChunkedCookie(cookies: Map<string, string>, baseName: string): string | null {
  const direct = cookies.get(baseName)
  if (direct) return direct
  const chunks: Array<{ index: number; value: string }> = []
  const prefix = `${baseName}.`
  for (const [name, value] of cookies.entries()) {
    if (!name.startsWith(prefix)) continue
    const indexStr = name.slice(prefix.length)
    if (!/^\d+$/.test(indexStr)) continue
    chunks.push({ index: Number(indexStr), value })
  }
  if (chunks.length === 0) return null
  chunks.sort((a, b) => a.index - b.index)
  return chunks.map((chunk) => chunk.value).join("")
}

interface CompactSessionPayload {
  session?: {
    token?: unknown
    expiresAt?: unknown
  }
  user?: {
    id?: unknown
    email?: unknown
    isBot?: unknown
    deletedAt?: unknown
  }
  updatedAt?: unknown
  version?: unknown
}

export interface ApiVerifiedSessionUser {
  id: string
  email: string
  isBot: boolean
}

export async function verifyCompactSessionDataCookie(
  encodedCookie: string,
  secret: string,
  nowMs = Date.now(),
): Promise<
  | { status: "ok"; sessionToken: string; user: ApiVerifiedSessionUser }
  | { status: "flagged"; sessionToken: string }
  | null
> {
  const rawBytes = base64UrlToBytes(encodedCookie)
  if (!rawBytes) return null

  let parsed: unknown
  try {
    parsed = JSON.parse(decoder.decode(rawBytes))
  } catch {
    return null
  }

  if (typeof parsed !== "object" || parsed === null) return null
  const envelope = parsed as {
    session?: unknown
    expiresAt?: unknown
    signature?: unknown
  }
  if (
    typeof envelope.session !== "object"
    || envelope.session === null
    || typeof envelope.expiresAt !== "number"
    || !Number.isFinite(envelope.expiresAt)
    || typeof envelope.signature !== "string"
    || !envelope.signature
  ) {
    return null
  }
  if (envelope.expiresAt <= nowMs) return null

  const sigBytes = base64UrlToBytes(envelope.signature)
  if (!sigBytes) return null

  const signingInput = JSON.stringify({
    ...(envelope.session as Record<string, unknown>),
    expiresAt: envelope.expiresAt,
  })
  try {
    const key = await getHmacKey(secret)
    const valid = await crypto.subtle.verify(HMAC_ALGORITHM, key, sigBytes, encoder.encode(signingInput))
    if (!valid) return null
  } catch {
    return null
  }

  const payload = envelope.session as CompactSessionPayload
  const version = payload.version === undefined ? "1" : payload.version
  if (version !== "1") return null

  const sessionToken = payload.session?.token
  if (typeof sessionToken !== "string" || !sessionToken) {
    return null
  }

  const embeddedExpiresAt = payload.session?.expiresAt
  const embeddedExpiresMs =
    typeof embeddedExpiresAt === "number"
      ? embeddedExpiresAt
      : typeof embeddedExpiresAt === "string"
        ? Date.parse(embeddedExpiresAt)
        : Number.NaN
  if (!Number.isFinite(embeddedExpiresMs) || embeddedExpiresMs <= nowMs) {
    return null
  }

  const user = payload.user
  if (!user || typeof user.id !== "string" || !user.id || typeof user.email !== "string") {
    return null
  }
  const isBot = user.isBot === true
  const deletedAt = typeof user.deletedAt === "string" ? user.deletedAt : null
  if (isBot || deletedAt !== null) {
    return { status: "flagged", sessionToken }
  }

  return {
    status: "ok",
    sessionToken,
    user: {
      id: user.id,
      email: user.email,
      isBot: false,
    },
  }
}

function isLoopbackHostname(hostname: string): boolean {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]"
}

export function isCookieHumanSameOrigin(req: Pick<Request, "headers" | "url">): boolean {
  const originHeader = req.headers.get("Origin")
  if (!originHeader) return false

  let originUrl: URL
  try {
    originUrl = new URL(originHeader)
  } catch {
    return false
  }

  if (originHeader !== originUrl.origin) return false

  const requestUrl = new URL(req.url)
  if (originUrl.origin === requestUrl.origin) return true

  return (
    isLoopbackHostname(originUrl.hostname)
    && isLoopbackHostname(requestUrl.hostname)
    && req.headers.get("Host") === originUrl.host
  )
}

export function buildClearAuthCookies(includeSecure = true): string[] {
  const cookies = [
    `${SESSION_TOKEN_COOKIE}=; Max-Age=0; Path=/`,
    `${SESSION_DATA_COOKIE}=; Max-Age=0; Path=/`,
  ]
  if (includeSecure) {
    cookies.push(
      `${SECURE_SESSION_TOKEN_COOKIE}=; Max-Age=0; Path=/; Secure`,
      `${SECURE_SESSION_DATA_COOKIE}=; Max-Age=0; Path=/; Secure`,
    )
  }
  return cookies
}

export function buildClearSessionDataCookies(
  request: Pick<Request, "headers" | "url">,
): string[] {
  const isHttps = new URL(request.url).protocol === "https:"
  const cookies = [`${SESSION_DATA_COOKIE}=; Max-Age=0; Path=/`]
  if (isHttps) {
    cookies.push(`${SECURE_SESSION_DATA_COOKIE}=; Max-Age=0; Path=/; Secure`)
  }
  const existing = parseCookieHeader(request.headers.get("cookie"))
  for (const name of existing.keys()) {
    if (name.startsWith(`${SESSION_DATA_COOKIE}.`)) {
      const suffix = name.slice(SESSION_DATA_COOKIE.length + 1)
      if (/^\d+$/.test(suffix)) {
        cookies.push(`${name}=; Max-Age=0; Path=/`)
      }
    } else if (isHttps && name.startsWith(`${SECURE_SESSION_DATA_COOKIE}.`)) {
      const suffix = name.slice(SECURE_SESSION_DATA_COOKIE.length + 1)
      if (/^\d+$/.test(suffix)) {
        cookies.push(`${name}=; Max-Age=0; Path=/; Secure`)
      }
    }
  }
  return cookies
}

export type ApiSessionResolution =
  | { kind: "ok"; user: ApiVerifiedSessionUser }
  | { kind: "none" }
  | { kind: "invalid" }
  | { kind: "error" }
  | { kind: "account-mismatch"; expectedAccount: string; actualAccount: string }

function candidateCookieValues(
  cookies: Map<string, string>,
  secureName: string,
  plainName: string,
  isHttps: boolean,
  chunked: boolean,
): string[] {
  const ordered = isHttps ? [secureName] : [plainName, secureName]
  const values: string[] = []
  for (const name of ordered) {
    const val = chunked ? readChunkedCookie(cookies, name) : cookies.get(name)
    if (val) values.push(val)
  }
  return values
}

async function resolveVerifiedCookieCache(
  cookies: Map<string, string>,
  verifiedToken: string,
  secret: string,
  isHttps: boolean,
  expectedAccount: string | null,
  nowMs: number,
): Promise<ApiSessionResolution | null> {
  const dataCandidates = candidateCookieValues(
    cookies,
    SECURE_SESSION_DATA_COOKIE,
    SESSION_DATA_COOKIE,
    isHttps,
    true,
  )
  for (const candidate of dataCandidates) {
    const cached = await verifyCompactSessionDataCookie(candidate, secret, nowMs)
    if (!cached || cached.sessionToken !== verifiedToken) continue
    if (cached.status === "flagged") return null
    if (expectedAccount !== null && expectedAccount !== cached.user.id) {
      return { kind: "account-mismatch", expectedAccount, actualAccount: cached.user.id }
    }
    return { kind: "ok", user: cached.user }
  }
  return null
}

async function resolveVerifiedSessionToken(
  tokenCandidates: readonly string[],
  secret: string,
): Promise<string | null> {
  for (const candidate of tokenCandidates) {
    const token = await verifySignedCookieToken(candidate, secret)
    if (token) return token
  }
  return null
}

export async function resolveSignedSessionTokenFromCookie(
  request: Pick<Request, "headers" | "url">,
  secret: string | undefined,
): Promise<string | null> {
  const trimmedSecret = secret?.trim()
  if (!trimmedSecret) return null
  const cookies = parseCookieHeader(request.headers.get("cookie"))
  const isHttps = new URL(request.url).protocol === "https:"
  const tokenCandidates = candidateCookieValues(
    cookies,
    SECURE_SESSION_TOKEN_COOKIE,
    SESSION_TOKEN_COOKIE,
    isHttps,
    false,
  )
  if (tokenCandidates.length === 0) return null
  return await resolveVerifiedSessionToken(tokenCandidates, trimmedSecret)
}

export async function createAnalyticsUidCookieValue(input: {
  userId: string
  sessionToken: string
  secret: string
  expiresAtMs?: number
  nowMs?: number
}): Promise<string> {
  const nowSec = Math.floor((input.nowMs ?? Date.now()) / 1000)
  const rawExpSec =
    typeof input.expiresAtMs === "number" && Number.isFinite(input.expiresAtMs)
      ? Math.floor(input.expiresAtMs / 1000)
      : nowSec + ANALYTICS_UID_MAX_AGE_SECONDS
  const expSec = Math.min(rawExpSec, nowSec + ANALYTICS_UID_MAX_AGE_SECONDS)
  const tokenHash = await sessionTokenHashHex(input.sessionToken)
  const payload = `${ANALYTICS_UID_VERSION}.${input.userId}.${tokenHash}.${expSec}`
  const sig = await crypto.subtle.sign(
    HMAC_ALGORITHM,
    await getHmacKey(input.secret),
    encoder.encode(`${ANALYTICS_UID_DOMAIN}${payload}`),
  )
  return `${payload}.${bytesToBase64Url(new Uint8Array(sig))}`
}

async function verifyAnalyticsUidCookie(
  value: string,
  sessionToken: string,
  secret: string,
  nowMs: number,
): Promise<{ userId: string; expSec: number } | null> {
  const parts = value.split(".")
  if (parts.length !== 5) return null
  const [version, userId, tokenHash, expRaw, sigRaw] = parts
  if (
    version !== ANALYTICS_UID_VERSION
    || !ANALYTICS_UID_USER_RE.test(userId!)
    || !ANALYTICS_UID_TOKEN_HASH_RE.test(tokenHash!)
    || !/^\d+$/.test(expRaw!)
  ) {
    return null
  }
  const expSec = Number(expRaw)
  if (!Number.isSafeInteger(expSec) || expSec <= Math.floor(nowMs / 1000)) return null
  const expectedHash = await sessionTokenHashHex(sessionToken)
  if (tokenHash !== expectedHash) return null
  const sigBytes = base64UrlToBytes(sigRaw!)
  if (!sigBytes) return null
  const payload = `${version}.${userId}.${tokenHash}.${expRaw}`
  try {
    const valid = await crypto.subtle.verify(
      HMAC_ALGORITHM,
      await getHmacKey(secret),
      sigBytes,
      encoder.encode(`${ANALYTICS_UID_DOMAIN}${payload}`),
    )
    return valid ? { userId: userId!, expSec } : null
  } catch {
    return null
  }
}

export async function maybeBuildAnalyticsUidSetCookie(
  request: Pick<Request, "headers" | "url">,
  input: {
    userId: string
    secret: string | undefined
    expiresAtMs?: number
    nowMs?: number
  },
): Promise<string | null> {
  const trimmedSecret = input.secret?.trim()
  if (!trimmedSecret || !ANALYTICS_UID_USER_RE.test(input.userId)) return null
  const cookies = parseCookieHeader(request.headers.get("cookie"))
  const isHttps = new URL(request.url).protocol === "https:"
  const tokenCandidates = candidateCookieValues(
    cookies,
    SECURE_SESSION_TOKEN_COOKIE,
    SESSION_TOKEN_COOKIE,
    isHttps,
    false,
  )
  if (tokenCandidates.length === 0) return null
  const verifiedToken = await resolveVerifiedSessionToken(tokenCandidates, trimmedSecret)
  if (!verifiedToken) return null

  const nowMs = input.nowMs ?? Date.now()
  const nowSec = Math.floor(nowMs / 1000)
  const existingCandidates = candidateCookieValues(
    cookies,
    SECURE_ANALYTICS_UID_COOKIE,
    ANALYTICS_UID_COOKIE,
    isHttps,
    false,
  )
  for (const candidate of existingCandidates) {
    const verified = await verifyAnalyticsUidCookie(candidate, verifiedToken, trimmedSecret, nowMs)
    if (
      verified
      && verified.userId === input.userId
      && verified.expSec - nowSec > ANALYTICS_UID_REFRESH_THRESHOLD_SECONDS
    ) {
      return null
    }
  }

  const value = await createAnalyticsUidCookieValue({
    userId: input.userId,
    sessionToken: verifiedToken,
    secret: trimmedSecret,
    expiresAtMs: input.expiresAtMs,
    nowMs,
  })
  const rawExpSec =
    typeof input.expiresAtMs === "number" && Number.isFinite(input.expiresAtMs)
      ? Math.floor(input.expiresAtMs / 1000)
      : nowSec + ANALYTICS_UID_MAX_AGE_SECONDS
  const maxAge = Math.max(1, Math.min(rawExpSec - nowSec, ANALYTICS_UID_MAX_AGE_SECONDS))
  const name = isHttps ? SECURE_ANALYTICS_UID_COOKIE : ANALYTICS_UID_COOKIE
  const parts = [`${name}=${value}`, "Path=/", `Max-Age=${maxAge}`, "HttpOnly", "SameSite=Lax"]
  if (isHttps) parts.push("Secure")
  return parts.join("; ")
}

export function buildClearAnalyticsUidCookies(includeSecure = true): string[] {
  const cookies = [`${ANALYTICS_UID_COOKIE}=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax`]
  if (includeSecure) {
    cookies.push(`${SECURE_ANALYTICS_UID_COOKIE}=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax; Secure`)
  }
  return cookies
}

export async function resolveCachedHumanSessionUserId(
  request: Pick<Request, "headers" | "url">,
  secret: string | undefined,
  nowMs = Date.now(),
): Promise<string | null> {
  const trimmedSecret = secret?.trim()
  if (!trimmedSecret) return null
  const cookies = parseCookieHeader(request.headers.get("cookie"))
  const isHttps = new URL(request.url).protocol === "https:"
  const tokenCandidates = candidateCookieValues(
    cookies,
    SECURE_SESSION_TOKEN_COOKIE,
    SESSION_TOKEN_COOKIE,
    isHttps,
    false,
  )
  if (tokenCandidates.length === 0) return null
  const verifiedToken = await resolveVerifiedSessionToken(tokenCandidates, trimmedSecret)
  if (!verifiedToken) return null
  const expectedAccount = request.headers.get(API_SESSION_ACCOUNT_HEADER)
  const cached = await resolveVerifiedCookieCache(
    cookies,
    verifiedToken,
    trimmedSecret,
    isHttps,
    expectedAccount,
    nowMs,
  )
  if (cached?.kind === "ok") return cached.user.id
  if (cached?.kind === "account-mismatch") return null

  const uidCandidates = candidateCookieValues(
    cookies,
    SECURE_ANALYTICS_UID_COOKIE,
    ANALYTICS_UID_COOKIE,
    isHttps,
    false,
  )
  for (const candidate of uidCandidates) {
    const verified = await verifyAnalyticsUidCookie(candidate, verifiedToken, trimmedSecret, nowMs)
    if (!verified) continue
    if (expectedAccount !== null && expectedAccount !== verified.userId) return null
    return verified.userId
  }
  return null
}

export async function resolveHumanSession(
  request: Pick<Request, "headers" | "url">,
  deps: {
    primaryDb: Database
    secret: string | undefined
    disableCookieCache: boolean
    nowMs?: number
  },
): Promise<ApiSessionResolution> {
  const cookies = parseCookieHeader(request.headers.get("cookie"))
  const isHttps = new URL(request.url).protocol === "https:"
  const tokenCandidates = candidateCookieValues(
    cookies,
    SECURE_SESSION_TOKEN_COOKIE,
    SESSION_TOKEN_COOKIE,
    isHttps,
    false,
  )

  if (tokenCandidates.length === 0) {
    return { kind: "none" }
  }

  const secret = deps.secret?.trim()
  if (!secret) {
    log.error("session_secret_missing", { hasSessionCookie: true })
    return { kind: "error" }
  }

  const verifiedToken = await resolveVerifiedSessionToken(tokenCandidates, secret)
  if (!verifiedToken) {
    return { kind: "none" }
  }

  const nowMs = deps.nowMs ?? Date.now()
  const expectedAccount = request.headers.get(API_SESSION_ACCOUNT_HEADER)

  if (!deps.disableCookieCache) {
    const cached = await resolveVerifiedCookieCache(
      cookies,
      verifiedToken,
      secret,
      isHttps,
      expectedAccount,
      nowMs,
    )
    if (cached) return cached
  }

  let row: Awaited<ReturnType<typeof queries.session.getSessionWithUserByToken>> = null
  try {
    row = await withD1Retry(
      () => queries.session.getSessionWithUserByToken(deps.primaryDb, verifiedToken),
      { route: "api-session-auth" },
    )
  } catch {
    return { kind: "error" }
  }
  if (!row) {
    return { kind: "none" }
  }

  const expiresMs = Date.parse(row.expiresAt)
  if (!Number.isFinite(expiresMs) || expiresMs <= nowMs) {
    return { kind: "none" }
  }

  if (row.isBot || row.deletedAt !== null) {
    try {
      await queries.session.deleteSessionById(deps.primaryDb, row.sessionId)
    } catch {
      // Best-effort server-side session revocation; cookies are cleared by caller.
    }
    return { kind: "invalid" }
  }

  if (expectedAccount !== null && expectedAccount !== row.userId) {
    return {
      kind: "account-mismatch",
      expectedAccount,
      actualAccount: row.userId,
    }
  }

  return {
    kind: "ok",
    user: {
      id: row.userId,
      email: row.email,
      isBot: false,
    },
  }
}
