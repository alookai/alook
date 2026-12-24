import { RELEASE_HOST_MAX_BYTES } from "./routes"
import {
  RELEASE_HOST_USER_AGENT,
  cancelResponseBodySafely,
  parseStrictContentLength,
  readBoundedResponseBytes,
  type ReleaseHostFetchFn,
} from "./upstream"

export const RELEASE_HOST_GITHUB_OIDC_ISSUER = "https://token.actions.githubusercontent.com"
export const RELEASE_HOST_GITHUB_OIDC_JWKS_URL = "https://token.actions.githubusercontent.com/.well-known/jwks"
export const RELEASE_HOST_GITHUB_OIDC_AUDIENCE = "https://releases.alook.ai"
export const RELEASE_HOST_GITHUB_OIDC_REPOSITORY = "alookai/alook"
export const RELEASE_HOST_GITHUB_OIDC_REPOSITORY_OWNER = "alookai"
export const RELEASE_HOST_GITHUB_OIDC_REF = "refs/heads/main"
export const RELEASE_HOST_GITHUB_OIDC_WORKFLOW_REF = "alookai/alook/.github/workflows/publish-daemon.yml@refs/heads/main"

const ALLOWED_EVENT_NAMES = new Set(["push", "workflow_dispatch"])
const CLOCK_SKEW_SECONDS = 60
const JWKS_CACHE_TTL_MS = 60 * 60 * 1000
const JWKS_REFRESH_COOLDOWN_MS = 60_000
const JWKS_FETCH_TIMEOUT_MS = 10_000
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/

interface ReleaseHostJwksCacheEntry {
  readonly keysByKid: Map<string, CryptoKey>
  readonly fetchedAt: number
  readonly expiresAt: number
}

interface ReleaseHostRawJwk {
  readonly kty?: unknown
  readonly kid?: unknown
  readonly use?: unknown
  readonly alg?: unknown
  readonly n?: unknown
  readonly e?: unknown
}

interface ReleaseHostVerifiedGitHubOidcClaims {
  readonly iss: string
  readonly aud: string
  readonly repository: string
  readonly repository_owner: string
  readonly ref: string
  readonly event_name: string
  readonly job_workflow_ref: string
  readonly workflow_ref: string
  readonly exp: number
  readonly nbf?: number
  readonly iat?: number
}

export type ReleaseHostGitHubOidcVerificationResult =
  | { readonly ok: true; readonly claims: ReleaseHostVerifiedGitHubOidcClaims }
  | { readonly ok: false; readonly status: 401 | 403 | 503; readonly error: string }

export interface ReleaseHostVerifyGitHubOidcOptions {
  readonly fetchFn?: ReleaseHostFetchFn
  readonly nowMs?: number
}

let jwksCache: ReleaseHostJwksCacheEntry | null = null

export function clearReleaseHostGitHubOidcJwksCache(): void {
  jwksCache = null
}

function decodeBase64Url(input: string): Uint8Array | null {
  if (!input || !BASE64URL_RE.test(input)) {
    return null
  }
  const paddedLength = input.length + ((4 - (input.length % 4)) % 4)
  if (paddedLength - input.length === 3) {
    return null
  }
  const base64 = input.replace(/-/g, "+").replace(/_/g, "/").padEnd(paddedLength, "=")
  let binary: string
  try {
    binary = atob(base64)
  } catch {
    return null
  }
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i)
  }
  return bytes
}

function decodeJwtJsonPart(segment: string): Record<string, unknown> | null {
  const bytes = decodeBase64Url(segment)
  if (!bytes) {
    return null
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes))
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null
  }
  return parsed as Record<string, unknown>
}

async function fetchJwksKeys(
  fetchFn: ReleaseHostFetchFn,
  nowMs: number,
): Promise<Map<string, CryptoKey> | null> {
  let response: Response
  try {
    response = await fetchFn(RELEASE_HOST_GITHUB_OIDC_JWKS_URL, {
      method: "GET",
      // Cloudflare Workers (workerd) only accepts "follow" | "manual"; status !== 200 below rejects 3xx.
      redirect: "manual",
      headers: {
        Accept: "application/json",
        "User-Agent": RELEASE_HOST_USER_AGENT,
      },
      signal: AbortSignal.timeout(JWKS_FETCH_TIMEOUT_MS),
    })
  } catch {
    return null
  }

  if (response.status !== 200) {
    cancelResponseBodySafely(response)
    return null
  }

  const rawEncoding = response.headers.get("content-encoding")?.trim().toLowerCase()
  const hasEncoding = Boolean(rawEncoding && rawEncoding !== "identity")
  const contentLength = parseStrictContentLength(response.headers)
  let expectedLength: number | null = null
  if (!hasEncoding) {
    if (
      contentLength === "invalid"
      || (contentLength !== null && contentLength > RELEASE_HOST_MAX_BYTES.oidcJwks)
    ) {
      cancelResponseBodySafely(response)
      return null
    }
    expectedLength = contentLength
  }

  const read = await readBoundedResponseBytes(
    response,
    RELEASE_HOST_MAX_BYTES.oidcJwks,
    expectedLength,
  )
  if (!read.ok) {
    return null
  }

  let body: unknown
  try {
    body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(read.bytes))
  } catch {
    return null
  }

  if (!body || typeof body !== "object" || !Array.isArray((body as { keys?: unknown }).keys)) {
    return null
  }

  const keysByKid = new Map<string, CryptoKey>()
  for (const raw of (body as { keys: ReleaseHostRawJwk[] }).keys) {
    if (!raw || typeof raw !== "object") {
      continue
    }
    if (raw.kty !== "RSA") {
      continue
    }
    if (typeof raw.kid !== "string" || !raw.kid) {
      continue
    }
    if (raw.use !== undefined && raw.use !== "sig") {
      continue
    }
    if (raw.alg !== undefined && raw.alg !== "RS256") {
      continue
    }
    if (typeof raw.n !== "string" || typeof raw.e !== "string") {
      continue
    }
    try {
      const cryptoKey = await crypto.subtle.importKey(
        "jwk",
        { kty: "RSA", n: raw.n, e: raw.e, alg: "RS256", ext: true },
        { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
        false,
        ["verify"],
      )
      keysByKid.set(raw.kid, cryptoKey)
    } catch {
      continue
    }
  }

  if (keysByKid.size === 0) {
    return null
  }

  jwksCache = {
    keysByKid,
    fetchedAt: nowMs,
    expiresAt: nowMs + JWKS_CACHE_TTL_MS,
  }
  return keysByKid
}

async function resolveSigningKey(
  kid: string,
  fetchFn: ReleaseHostFetchFn,
  nowMs: number,
): Promise<
  | { readonly status: "found"; readonly key: CryptoKey }
  | { readonly status: "missing" }
  | { readonly status: "fetch_failed" }
> {
  if (jwksCache && nowMs < jwksCache.expiresAt) {
    const cached = jwksCache.keysByKid.get(kid)
    if (cached) {
      return { status: "found", key: cached }
    }
    if (nowMs - jwksCache.fetchedAt < JWKS_REFRESH_COOLDOWN_MS) {
      return { status: "missing" }
    }
  }

  const refreshed = await fetchJwksKeys(fetchFn, nowMs)
  if (!refreshed) {
    return { status: "fetch_failed" }
  }
  const key = refreshed.get(kid)
  return key ? { status: "found", key } : { status: "missing" }
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value)
}

export async function verifyReleaseHostGitHubOidcToken(
  token: string,
  options: ReleaseHostVerifyGitHubOidcOptions = {},
): Promise<ReleaseHostGitHubOidcVerificationResult> {
  const fetchFn = options.fetchFn ?? globalThis.fetch.bind(globalThis)
  const nowMs = options.nowMs ?? Date.now()
  const nowSec = Math.floor(nowMs / 1000)

  const parts = token.split(".")
  if (parts.length !== 3 || parts.some((part) => part.length === 0)) {
    return { ok: false, status: 401, error: "Malformed JWT" }
  }
  const [headerSegment, payloadSegment, signatureSegment] = parts
  const header = decodeJwtJsonPart(headerSegment)
  const payload = decodeJwtJsonPart(payloadSegment)
  const signatureBytes = decodeBase64Url(signatureSegment)
  if (!header || !payload || !signatureBytes || signatureBytes.byteLength === 0) {
    return { ok: false, status: 401, error: "Malformed JWT" }
  }

  if (
    header.alg !== "RS256"
    || typeof header.kid !== "string"
    || header.kid.length === 0
    || header.kid.length > 256
  ) {
    return { ok: false, status: 401, error: "Unsupported JWT header" }
  }

  const keyResolution = await resolveSigningKey(header.kid, fetchFn, nowMs)
  if (keyResolution.status === "fetch_failed") {
    return { ok: false, status: 503, error: "Unable to fetch OIDC signing keys" }
  }
  if (keyResolution.status === "missing") {
    return { ok: false, status: 401, error: "Unknown JWT signing key" }
  }

  const signingInput = new TextEncoder().encode(`${headerSegment}.${payloadSegment}`)
  let verified = false
  try {
    verified = await crypto.subtle.verify(
      { name: "RSASSA-PKCS1-v1_5" },
      keyResolution.key,
      signatureBytes as BufferSource,
      signingInput as BufferSource,
    )
  } catch {
    verified = false
  }
  if (!verified) {
    return { ok: false, status: 401, error: "Invalid JWT signature" }
  }

  if (!isFiniteNumber(payload.exp) || payload.exp <= nowSec - CLOCK_SKEW_SECONDS) {
    return { ok: false, status: 401, error: "JWT has expired" }
  }
  if (payload.nbf !== undefined && (!isFiniteNumber(payload.nbf) || payload.nbf > nowSec + CLOCK_SKEW_SECONDS)) {
    return { ok: false, status: 401, error: "JWT is not yet valid" }
  }
  if (payload.iat !== undefined && (!isFiniteNumber(payload.iat) || payload.iat > nowSec + CLOCK_SKEW_SECONDS)) {
    return { ok: false, status: 401, error: "JWT issued-at time is invalid" }
  }

  if (
    payload.iss !== RELEASE_HOST_GITHUB_OIDC_ISSUER
    || payload.aud !== RELEASE_HOST_GITHUB_OIDC_AUDIENCE
    || payload.repository !== RELEASE_HOST_GITHUB_OIDC_REPOSITORY
    || payload.repository_owner !== RELEASE_HOST_GITHUB_OIDC_REPOSITORY_OWNER
    || payload.ref !== RELEASE_HOST_GITHUB_OIDC_REF
    || typeof payload.event_name !== "string"
    || !ALLOWED_EVENT_NAMES.has(payload.event_name)
    || payload.job_workflow_ref !== RELEASE_HOST_GITHUB_OIDC_WORKFLOW_REF
    || payload.workflow_ref !== RELEASE_HOST_GITHUB_OIDC_WORKFLOW_REF
  ) {
    return { ok: false, status: 403, error: "Unauthorized OIDC token claims" }
  }

  return {
    ok: true,
    claims: {
      iss: payload.iss,
      aud: payload.aud,
      repository: payload.repository,
      repository_owner: payload.repository_owner,
      ref: payload.ref,
      event_name: payload.event_name,
      job_workflow_ref: payload.job_workflow_ref,
      workflow_ref: payload.workflow_ref,
      exp: payload.exp,
      ...(payload.nbf !== undefined ? { nbf: payload.nbf } : {}),
      ...(payload.iat !== undefined ? { iat: payload.iat } : {}),
    },
  }
}
