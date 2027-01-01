import type { ApiErrorParams, CommunityReadError } from "@alook/shared/community-resources"

export type { ApiErrorParams }
export type CommunityApiErrorPayload = CommunityReadError["error"]

export type AlookApiErrorKind =
  | "unauthorized"
  | "permission"
  | "network_blocked"
  | "validation"
  | "not_found"
  | "conflict"
  | "rate_limited"
  | "server"
  | "network"
  | "timeout"
  | "unknown"

export type AlookApiErrorMeta = {
  kind?: AlookApiErrorKind
  code?: string
  domainCode?: string
  serverCode?: string
  params?: ApiErrorParams
  isDefaultMessage?: boolean
  retryable?: boolean
  isJson?: boolean
  traceId?: string
  retryAfterSec?: number
}

const ERROR_CODES = new Set<string>([
  "invalid_input", "invalid_reply_target", "unauthenticated", "not_found",
  "not_allowed", "blocked", "idempotency_conflict", "rate_limited", "temporarily_unavailable",
])

const TRACE_ID_RE = /^[A-Za-z0-9._-]{4,64}$/
const UPPER_DOMAIN_CODE_RE = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/
const LOWER_DOMAIN_CODE_RE = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)+$/
const EXPLICIT_DOMAIN_CODE_RE = /^(?:[a-z][a-z0-9]*(?:_[a-z0-9]+)*|[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)$/
const PARAM_KEY_RE = /^[a-z][a-zA-Z0-9_]{0,31}$/
const MAX_ERROR_PARAMS = 6
const MAX_PARAM_STRING_LEN = 64
const UNSAFE_HTML_RE = /<\/?[a-z][\s\S]*>|<!doctype\b/i
const UNSAFE_STACK_RE = /\bat\s+\S+\s*\(|\r|\n/
const UNSAFE_INTERNAL_RE = new RegExp(
  "\\b(?:sql|sqlite\\w*|d1_\\w+|drizzle|cloudflare|cf-ray|error\\s+1\\d{3}|internal\\s+(?:server\\s+)?error"
  + "|bad\\s+gateway|service\\s+unavailable|gateway\\s+time-?out|forbidden|unauthorized|access\\s+denied)\\b",
  "i",
)

const MAX_SAFE_MESSAGE_LEN = 160
const MAX_RETRY_AFTER_SEC = 3600

export function sanitizeApiErrorParams(raw: unknown): ApiErrorParams | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined
  const out: Record<string, string | number | boolean> = {}
  let count = 0
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (count >= MAX_ERROR_PARAMS) break
    if (!PARAM_KEY_RE.test(key)) continue
    if (typeof value === "boolean") {
      out[key] = value
      count += 1
    } else if (typeof value === "number" && Number.isFinite(value)) {
      out[key] = value
      count += 1
    } else if (typeof value === "string") {
      out[key] = value.slice(0, MAX_PARAM_STRING_LEN)
      count += 1
    }
  }
  return count > 0 ? out : undefined
}

export const sanitizeTraceId = (raw: string | null | undefined): string | undefined => {
  const trimmed = typeof raw === "string" ? raw.trim() : ""
  return TRACE_ID_RE.test(trimmed) ? trimmed : undefined
}

export function parseRetryAfterSec(raw: string | null | undefined, nowMs = Date.now()): number | undefined {
  const trimmed = typeof raw === "string" ? raw.trim() : ""
  if (!trimmed) return undefined
  if (/^\d+$/.test(trimmed)) {
    const secs = Number(trimmed)
    return secs >= 1 ? Math.min(secs, MAX_RETRY_AFTER_SEC) : undefined
  }
  const atMs = Date.parse(trimmed)
  if (!Number.isFinite(atMs)) return undefined
  const delta = Math.ceil((atMs - nowMs) / 1000)
  return delta >= 1 ? Math.min(delta, MAX_RETRY_AFTER_SEC) : undefined
}

export function isSafeServerMessage(raw: string | undefined): boolean {
  const trimmed = typeof raw === "string" ? raw.trim() : ""
  if (!trimmed || trimmed.length > MAX_SAFE_MESSAGE_LEN) return false
  if (UPPER_DOMAIN_CODE_RE.test(trimmed) || LOWER_DOMAIN_CODE_RE.test(trimmed)) return false
  if (UNSAFE_HTML_RE.test(trimmed) || UNSAFE_STACK_RE.test(trimmed) || UNSAFE_INTERNAL_RE.test(trimmed)) return false
  return true
}

function extractExplicitDomainCode(raw: string | undefined): string | undefined {
  const trimmed = typeof raw === "string" ? raw.trim() : ""
  return trimmed.length >= 2 && trimmed.length <= 64 && EXPLICIT_DOMAIN_CODE_RE.test(trimmed)
    ? trimmed
    : undefined
}

function extractEmbeddedDomainCode(raw: string | undefined): string | undefined {
  const trimmed = typeof raw === "string" ? raw.trim() : ""
  if (trimmed.length < 2 || trimmed.length > 64) return undefined
  return UPPER_DOMAIN_CODE_RE.test(trimmed) || LOWER_DOMAIN_CODE_RE.test(trimmed)
    ? trimmed
    : undefined
}

function defaultMetaForStatus(status: number): { kind: AlookApiErrorKind; code: string; retryable: boolean } {
  if (status === 0) return { kind: "network", code: "network_error", retryable: true }
  if (status === 401) return { kind: "unauthorized", code: "unauthenticated", retryable: false }
  if (status === 403) return { kind: "permission", code: "not_allowed", retryable: false }
  if (status === 400 || status === 422) return { kind: "validation", code: "invalid_input", retryable: false }
  if (status === 404 || status === 410) return { kind: "not_found", code: "not_found", retryable: false }
  if (status === 409) return { kind: "conflict", code: "conflict", retryable: false }
  if (status === 429) return { kind: "rate_limited", code: "rate_limited", retryable: true }
  if (status >= 500) {
    return { kind: "server", code: status === 503 ? "temporarily_unavailable" : "server_error", retryable: true }
  }
  return { kind: "unknown", code: "request_failed", retryable: false }
}

export const isAbortError = (error: unknown): error is { name: "AbortError" } =>
  typeof error === "object" && error !== null && "name" in error && error.name === "AbortError"

export const isSchemaMismatchError = (error: unknown): error is { expectedVersion: number } =>
  error instanceof AlookSchemaMismatchError || (
    error instanceof Error && "expectedVersion" in error
    && Number.isSafeInteger((error as { expectedVersion?: unknown }).expectedVersion)
  )

export class AlookApiError extends Error {
  status: number
  details?: string[]
  readonly endpoint?: string
  readonly kind: AlookApiErrorKind
  readonly code: string
  readonly domainCode?: string
  readonly serverCode?: string
  readonly params?: ApiErrorParams
  readonly isDefaultMessage: boolean
  readonly retryable: boolean
  readonly isJson: boolean
  readonly traceId?: string
  readonly retryAfterSec?: number
  constructor(message: string, status: number, details?: string[], endpoint?: string, meta?: AlookApiErrorMeta) {
    super(message)
    const defaults = defaultMetaForStatus(status)
    const resolvedDomainCode = meta?.domainCode ?? meta?.serverCode
    this.name = "ApiError"
    this.status = status
    this.details = details
    this.endpoint = endpoint
    this.kind = meta?.kind ?? defaults.kind
    this.code = meta?.code ?? defaults.code
    this.domainCode = resolvedDomainCode
    this.serverCode = meta?.serverCode ?? resolvedDomainCode
    this.params = sanitizeApiErrorParams(meta?.params)
    this.isDefaultMessage = meta?.isDefaultMessage ?? false
    this.retryable = meta?.retryable ?? defaults.retryable
    this.isJson = meta?.isJson ?? false
    this.traceId = sanitizeTraceId(meta?.traceId)
    this.retryAfterSec = meta?.retryAfterSec
  }
  get isNetworkError(): boolean { return this.status === 0 }
  get isTimeoutError(): boolean { return this.kind === "timeout" }
  get isRateLimit(): boolean { return this.status === 429 }
  get isUnauthorized(): boolean { return this.status === 401 }
  get isBlocked(): boolean { return this.kind === "network_blocked" }
  get isPermissionError(): boolean { return this.kind === "permission" }
  get isServerError(): boolean { return this.kind === "server" }
}

export class AlookCommunityError extends AlookApiError {
  override readonly code: CommunityApiErrorPayload["code"]
  override readonly retryable: CommunityApiErrorPayload["retryable"]
  constructor(
    error: CommunityApiErrorPayload,
    status: number,
    message = error.message,
    endpoint?: string,
    meta?: Omit<AlookApiErrorMeta, "code" | "retryable">,
  ) {
    const resolvedDomainCode = meta?.domainCode ?? meta?.serverCode ?? error.domainCode
    super(message, status, error.details, endpoint, {
      ...meta,
      code: error.code,
      ...(resolvedDomainCode ? { domainCode: resolvedDomainCode, serverCode: resolvedDomainCode } : {}),
      ...(meta?.params ?? error.params ? { params: meta?.params ?? error.params } : {}),
      retryable: error.retryable,
      isJson: meta?.isJson ?? true,
    })
    this.code = error.code
    this.retryable = error.retryable
  }
}

export class AlookUnauthorizedError extends AlookApiError {
  constructor(endpoint?: string, meta?: Pick<AlookApiErrorMeta, "isJson" | "traceId">) {
    super("Sign in again to continue.", 401, undefined, endpoint, {
      kind: "unauthorized",
      code: "unauthenticated",
      isDefaultMessage: true,
      retryable: false,
      isJson: meta?.isJson ?? false,
      traceId: meta?.traceId,
    })
  }
}

export class AlookResourceError extends Error {
  constructor(cause: unknown, public readonly status?: number, public readonly endpoint?: string) {
    super("Couldn't load this content. Try again.", { cause })
    this.name = "CommunityResourceError"
  }
}

export class AlookSchemaMismatchError extends Error {
  constructor(public readonly expectedVersion: number, message = "This page needs an update") {
    super(message)
    this.name = "AlookSchemaMismatchError"
  }
}

function matchesErrorCode(candidate: unknown, normalizedTarget: string): boolean {
  return typeof candidate === "string" && candidate.trim().toLowerCase() === normalizedTarget
}

export function isApiErrorCode(error: unknown, code: string): boolean {
  const target = code.trim().toLowerCase()
  if (!target) return false
  if (error instanceof AlookApiError) {
    return (
      matchesErrorCode(error.domainCode, target)
      || matchesErrorCode(error.serverCode, target)
      || matchesErrorCode(error.code, target)
      || matchesErrorCode(error.message, target)
    )
  }
  if (typeof error === "object" && error !== null) {
    const rec = error as { domainCode?: unknown; code?: unknown; serverCode?: unknown; message?: unknown }
    return (
      matchesErrorCode(rec.domainCode, target)
      || matchesErrorCode(rec.serverCode, target)
      || matchesErrorCode(rec.code, target)
      || matchesErrorCode(rec.message, target)
    )
  }
  return false
}

export type ClassifyApiErrorInput = {
  status: number
  isJson: boolean
  serverError?: string
  domainCode?: string
  serverCode?: string
  communityCode?: CommunityApiErrorPayload["code"]
  params?: ApiErrorParams
  details?: string[]
  traceId?: string
  retryAfterSec?: number
  isTimeout?: boolean
}

export type ClassifiedApiError = {
  message: string
  meta: Required<Pick<AlookApiErrorMeta, "kind" | "code" | "retryable" | "isJson" | "isDefaultMessage">> &
    Pick<AlookApiErrorMeta, "domainCode" | "serverCode" | "params" | "traceId" | "retryAfterSec">
}

export function classifyApiError(input: ClassifyApiErrorInput): ClassifiedApiError {
  const traceId = sanitizeTraceId(input.traceId)
  const domainCode =
    extractExplicitDomainCode(input.domainCode)
    ?? extractExplicitDomainCode(input.serverCode)
    ?? extractEmbeddedDomainCode(input.serverError)
  const params = sanitizeApiErrorParams(input.params)
  const shared = {
    isJson: input.isJson,
    ...(domainCode ? { domainCode, serverCode: domainCode } : {}),
    ...(params ? { params } : {}),
    ...(traceId ? { traceId } : {}),
    ...(input.retryAfterSec !== undefined ? { retryAfterSec: input.retryAfterSec } : {}),
  }

  if (input.status === 0) {
    if (input.isTimeout) {
      return {
        message: "Request timed out.",
        meta: { ...shared, kind: "timeout", code: "timeout", retryable: true, isJson: false, isDefaultMessage: true },
      }
    }
    return {
      message: "You're offline. Try again.",
      meta: {
        ...shared,
        kind: "network",
        code: "network_error",
        retryable: true,
        isJson: false,
        isDefaultMessage: true,
      },
    }
  }
  if (input.status === 401) {
    return {
      message: "Sign in again to continue.",
      meta: { ...shared, kind: "unauthorized", code: "unauthenticated", retryable: false, isDefaultMessage: true },
    }
  }
  if (input.status === 403 && !input.isJson) {
    return {
      message: "Couldn't connect. Try another network.",
      meta: {
        ...shared,
        kind: "network_blocked",
        code: "network_blocked",
        retryable: true,
        isJson: false,
        isDefaultMessage: true,
      },
    }
  }
  if (input.status === 429) {
    return {
      message: "Too many requests. Try again shortly.",
      meta: { ...shared, kind: "rate_limited", code: "rate_limited", retryable: true, isDefaultMessage: true },
    }
  }
  if (input.status >= 500) {
    const code = input.communityCode ?? (input.status === 503 ? "temporarily_unavailable" : "server_error")
    return {
      message: "Something went wrong.",
      meta: { ...shared, kind: "server", code, retryable: true, isDefaultMessage: true },
    }
  }

  const readable = getReadableErrorMessage(input.serverError, input.details)?.trim()
  const safeMsg = isSafeServerMessage(readable) ? readable! : undefined
  const isDefaultMessage = safeMsg === undefined

  if (input.status === 403) {
    const code = input.communityCode ?? domainCode ?? "not_allowed"
    return {
      message: safeMsg ?? "You don't have permission.",
      meta: { ...shared, kind: "permission", code, retryable: false, isDefaultMessage },
    }
  }
  if (input.status === 400 || input.status === 422) {
    const code = input.communityCode ?? domainCode ?? "invalid_input"
    return {
      message: safeMsg ?? "Check your input and try again.",
      meta: { ...shared, kind: "validation", code, retryable: false, isDefaultMessage },
    }
  }
  if (input.status === 404 || input.status === 410) {
    return {
      message: safeMsg ?? "Not found.",
      meta: {
        ...shared,
        kind: "not_found",
        code: input.communityCode ?? domainCode ?? "not_found",
        retryable: false,
        isDefaultMessage,
      },
    }
  }
  if (input.status === 409) {
    return {
      message: safeMsg ?? "Couldn't complete due to a conflict.",
      meta: {
        ...shared,
        kind: "conflict",
        code: input.communityCode ?? domainCode ?? "conflict",
        retryable: false,
        isDefaultMessage,
      },
    }
  }
  return {
    message: safeMsg ?? "Something went wrong.",
    meta: {
      ...shared,
      kind: "unknown",
      code: input.communityCode ?? domainCode ?? "request_failed",
      retryable: false,
      isDefaultMessage,
    },
  }
}

function validateWireParams(raw: unknown): ApiErrorParams {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error("Invalid community error params")
  }
  const entries = Object.entries(raw as Record<string, unknown>)
  if (entries.length > MAX_ERROR_PARAMS) {
    throw new Error("Invalid community error params")
  }
  const out: Record<string, string | number | boolean> = {}
  for (const [key, value] of entries) {
    if (!PARAM_KEY_RE.test(key)) throw new Error("Invalid community error params")
    if (typeof value === "boolean") {
      out[key] = value
    } else if (typeof value === "number" && Number.isFinite(value)) {
      out[key] = value
    } else if (typeof value === "string" && value.length <= MAX_PARAM_STRING_LEN) {
      out[key] = value
    } else {
      throw new Error("Invalid community error params")
    }
  }
  return out
}

export function parseCommunityReadError(body: unknown, contractVersion: number): CommunityApiErrorPayload {
  const isRec = (v: unknown): v is Record<string, unknown> =>
    typeof v === "object" && v !== null && !Array.isArray(v)
  const top = isRec(body) ? body : null
  const err = top?.contractVersion === contractVersion && isRec(top.error) ? top.error : null
  if (!err || typeof err.code !== "string" || !ERROR_CODES.has(err.code)) {
    throw new Error("Invalid community error response")
  }
  if (typeof err.message !== "string" || typeof err.retryable !== "boolean") {
    throw new Error("Invalid community error payload")
  }
  if (err.details !== undefined && (!Array.isArray(err.details) || !err.details.every((i) => typeof i === "string"))) {
    throw new Error("Invalid community error details")
  }
  let domainCode: string | undefined
  if (err.domainCode !== undefined) {
    if (typeof err.domainCode !== "string") throw new Error("Invalid community error domainCode")
    domainCode = extractExplicitDomainCode(err.domainCode)
    if (!domainCode) throw new Error("Invalid community error domainCode")
  }
  const params = err.params !== undefined ? validateWireParams(err.params) : undefined
  return {
    code: err.code as CommunityApiErrorPayload["code"],
    message: err.message,
    retryable: err.retryable,
    ...(err.details !== undefined ? { details: err.details as string[] } : {}),
    ...(domainCode !== undefined ? { domainCode } : {}),
    ...(params !== undefined ? { params } : {}),
  }
}

function humanizeValidationDetail(detail: string): string {
  const [rawField, ...rest] = detail.split(":")
  const rawMessage = rest.join(":").trim()
  if (!rawMessage) return detail
  const field = rawField.trim()
  const label = field.replace(/[_-]+/g, " ").replace(/\b\w/g, (c) => c.toUpperCase())
  let message = rawMessage.replace(/^required$/i, "is required")
  const normField = field.toLowerCase().replace(/[_-]+/g, " ")
  if (normField && message.toLowerCase().replace(/[_-]+/g, " ").startsWith(`${normField} `)) {
    message = message.slice(field.length).trimStart()
  }
  return label ? `${label} ${message}` : message
}

export const getReadableErrorMessage = (error: string | undefined, details: string[] | undefined) =>
  error === "validation error" && details?.length ? humanizeValidationDetail(details[0]!) : error
