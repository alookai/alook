import {
  isSafeRedirectPath,
  stripInternalRedirectQueryParams,
} from "@alook/shared/safe-redirect"
import type { NativeOauthPlatform, NativeOauthProvider } from "@alook/shared/native-oauth"

const ATTEMPT_ID_RE = /^[A-Za-z0-9_-]{22,64}$/
const SHA256_HEX_RE = /^[0-9a-f]{64}$/
const BASE64URL_32_BYTES_RE = /^[A-Za-z0-9_-]{43}$/
const HANDOFF_CODE_RE = /^[A-Za-z0-9_-]{32,128}$/

const VALID_PROVIDERS = new Set<string>(["github", "google", "apple"])
const VALID_PLATFORMS = new Set<string>(["macos", "windows", "linux", "ios", "android"])
const VALID_STATUSES = new Set<string>([
  "pending",
  "opened",
  "ready",
  "exchanging",
  "consumed",
  "failed",
  "cancelled",
  "replaced",
  "expired",
  "unknown",
])

export type NativeOauthSnapshot = {
  attemptId: string
  provider: NativeOauthProvider
  redirectPath: string
  expiresAt: number
  waiting: boolean
}

type NativeOauthProof = {
  attemptId: string
  state: string
  verifier: string
}

type NativeOauthRegistration = {
  attemptId: string
  stateHash: string
  codeChallenge: string
  instanceKeyHash: string
  platform: NativeOauthPlatform
  provider: NativeOauthProvider
  redirectPath: string
}

type NativeOauthExchange = NativeOauthProof & {
  code: string
}

type NativeOauthPendingExchange = NativeOauthProof & {
  candidateId: string
  code: string | null
  status: string | null
  wasDispatched: boolean
}

export type NativeOauthStatusResponse = {
  status:
    | "pending"
    | "opened"
    | "ready"
    | "exchanging"
    | "consumed"
    | "failed"
    | "cancelled"
    | "replaced"
    | "expired"
    | "unknown"
  failure?: string
}

function asStrictRecord(value: unknown, allowedKeys: readonly string[], label: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`Invalid ${label}`)
  }
  const record = value as Record<string, unknown>
  const allowed = new Set(allowedKeys)
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) throw new Error(`Unexpected key "${key}" in ${label}`)
  }
  return record
}

function expectString(value: unknown, label: string): string {
  if (typeof value !== "string") throw new Error(`Invalid ${label}`)
  return value
}

function expectRegex(value: unknown, pattern: RegExp, label: string): string {
  if (typeof value !== "string" || !pattern.test(value)) throw new Error(`Invalid ${label}`)
  return value
}

function expectProvider(value: unknown): NativeOauthProvider {
  if (typeof value !== "string" || !VALID_PROVIDERS.has(value)) {
    throw new Error("Invalid native OAuth provider")
  }
  return value as NativeOauthProvider
}

function expectPlatform(value: unknown): NativeOauthPlatform {
  if (typeof value !== "string" || !VALID_PLATFORMS.has(value)) {
    throw new Error("Invalid native OAuth platform")
  }
  return value as NativeOauthPlatform
}

function expectSafeRedirect(value: unknown): string {
  if (typeof value !== "string" || !isSafeRedirectPath(value)) {
    throw new Error("Invalid native OAuth redirectPath")
  }
  return stripInternalRedirectQueryParams(value)
}

export function parseNullableNativeOauthSnapshot(value: unknown): NativeOauthSnapshot | null {
  if (value === null) return null
  const record = asStrictRecord(value, ["attemptId", "provider", "redirectPath", "expiresAt", "waiting"], "native OAuth snapshot")
  const attemptId = expectString(record.attemptId, "attemptId")
  const provider = expectProvider(record.provider)
  const redirectPath = expectSafeRedirect(record.redirectPath)
  if (typeof record.expiresAt !== "number" || !Number.isFinite(record.expiresAt)) {
    throw new Error("Invalid expiresAt")
  }
  if (typeof record.waiting !== "boolean") {
    throw new Error("Invalid waiting")
  }
  return { attemptId, provider, redirectPath, expiresAt: record.expiresAt, waiting: record.waiting }
}

export function parseNativeOauthProof(value: unknown): NativeOauthProof {
  const record = asStrictRecord(value, ["attemptId", "state", "verifier"], "native OAuth proof")
  return {
    attemptId: expectRegex(record.attemptId, ATTEMPT_ID_RE, "attemptId"),
    state: expectRegex(record.state, BASE64URL_32_BYTES_RE, "state"),
    verifier: expectRegex(record.verifier, BASE64URL_32_BYTES_RE, "verifier"),
  }
}

export function parseNullableNativeOauthProof(value: unknown): NativeOauthProof | null {
  return value === null ? null : parseNativeOauthProof(value)
}

export function parseNativeOauthRegistration(value: unknown): NativeOauthRegistration {
  const record = asStrictRecord(
    value,
    ["attemptId", "stateHash", "codeChallenge", "instanceKeyHash", "platform", "provider", "redirectPath"],
    "native OAuth registration",
  )
  return {
    attemptId: expectRegex(record.attemptId, ATTEMPT_ID_RE, "attemptId"),
    stateHash: expectRegex(record.stateHash, SHA256_HEX_RE, "stateHash"),
    codeChallenge: expectRegex(record.codeChallenge, BASE64URL_32_BYTES_RE, "codeChallenge"),
    instanceKeyHash: expectRegex(record.instanceKeyHash, SHA256_HEX_RE, "instanceKeyHash"),
    platform: expectPlatform(record.platform),
    provider: expectProvider(record.provider),
    redirectPath: expectSafeRedirect(record.redirectPath),
  }
}

export function parseNativeOauthExchange(value: unknown): NativeOauthExchange {
  const record = asStrictRecord(value, ["attemptId", "state", "verifier", "code"], "native OAuth exchange")
  return {
    attemptId: expectRegex(record.attemptId, ATTEMPT_ID_RE, "attemptId"),
    state: expectRegex(record.state, BASE64URL_32_BYTES_RE, "state"),
    verifier: expectRegex(record.verifier, BASE64URL_32_BYTES_RE, "verifier"),
    code: expectRegex(record.code, HANDOFF_CODE_RE, "code"),
  }
}

export function parseNullableNativeOauthPendingExchange(value: unknown): NativeOauthPendingExchange | null {
  if (value === null) return null
  const record = asStrictRecord(
    value,
    ["attemptId", "state", "verifier", "candidateId", "code", "status", "wasDispatched"],
    "native OAuth pending exchange",
  )
  const attemptId = expectRegex(record.attemptId, ATTEMPT_ID_RE, "attemptId")
  const state = expectRegex(record.state, BASE64URL_32_BYTES_RE, "state")
  const verifier = expectRegex(record.verifier, BASE64URL_32_BYTES_RE, "verifier")
  const candidateId = expectString(record.candidateId, "candidateId")
  if (record.code !== null && typeof record.code !== "string") throw new Error("Invalid code")
  if (record.status !== null && typeof record.status !== "string") throw new Error("Invalid status")
  if (typeof record.wasDispatched !== "boolean") throw new Error("Invalid wasDispatched")
  return {
    attemptId,
    state,
    verifier,
    candidateId,
    code: record.code,
    status: record.status,
    wasDispatched: record.wasDispatched,
  }
}

export function parseNativeOauthStatusResponse(value: unknown): NativeOauthStatusResponse {
  const record = asStrictRecord(value, ["status", "failure"], "native OAuth status response")
  if (typeof record.status !== "string" || !VALID_STATUSES.has(record.status)) {
    throw new Error("Invalid native OAuth status")
  }
  if (record.failure !== undefined && typeof record.failure !== "string") {
    throw new Error("Invalid native OAuth failure")
  }
  return record.failure !== undefined
    ? { status: record.status as NativeOauthStatusResponse["status"], failure: record.failure }
    : { status: record.status as NativeOauthStatusResponse["status"] }
}

export function safeParseNativeOauthStatusResponse(value: unknown): NativeOauthStatusResponse | null {
  try {
    return parseNativeOauthStatusResponse(value)
  } catch {
    return null
  }
}

export function parseNativeOauthStartResponse(value: unknown): { startUrl: string } {
  const record = asStrictRecord(value, ["startUrl"], "native OAuth start response")
  return { startUrl: expectString(record.startUrl, "startUrl") }
}
