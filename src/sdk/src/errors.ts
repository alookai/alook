import type { CommunityReadErrorSchema } from "@alook/shared/community-resources"

export type CommunityApiErrorPayload = ReturnType<(typeof CommunityReadErrorSchema)["parse"]>["error"]
const ERROR_CODES = new Set<string>([
  "invalid_input", "invalid_reply_target", "unauthenticated", "not_found",
  "not_allowed", "blocked", "idempotency_conflict", "rate_limited", "temporarily_unavailable",
])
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
  constructor(message: string, status: number, details?: string[], endpoint?: string) {
    super(message)
    this.name = "ApiError"
    this.status = status
    this.details = details
    this.endpoint = endpoint
  }
  get isNetworkError(): boolean { return this.status === 0 }
  get isRateLimit(): boolean { return this.status === 429 }
  get isUnauthorized(): boolean { return this.status === 401 }
}
export class AlookCommunityError extends AlookApiError {
  readonly code: CommunityApiErrorPayload["code"]
  readonly retryable: CommunityApiErrorPayload["retryable"]
  constructor(error: CommunityApiErrorPayload, status: number, message = error.message, endpoint?: string) {
    super(message, status, error.details, endpoint)
    this.code = error.code
    this.retryable = error.retryable
  }
}
export class AlookUnauthorizedError extends AlookApiError {
  constructor(endpoint?: string) { super("Unauthorized", 401, undefined, endpoint) }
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
export function parseCommunityReadError(body: unknown, contractVersion: number): CommunityApiErrorPayload {
  const top = typeof body === "object" && body !== null && !Array.isArray(body) ? (body as Record<string, unknown>) : null
  const err = top?.contractVersion === contractVersion && typeof top.error === "object" && top.error !== null && !Array.isArray(top.error)
    ? (top.error as Record<string, unknown>) : null
  if (!err || typeof err.code !== "string" || !ERROR_CODES.has(err.code)) throw new Error("Invalid community error response")
  if (typeof err.message !== "string" || typeof err.retryable !== "boolean") throw new Error("Invalid community error payload")
  if (err.details !== undefined && (!Array.isArray(err.details) || !err.details.every((item) => typeof item === "string"))) {
    throw new Error("Invalid community error details")
  }
  return {
    code: err.code as CommunityApiErrorPayload["code"],
    message: err.message,
    retryable: err.retryable,
    ...(err.details !== undefined ? { details: err.details as string[] } : {}),
  }
}
export function humanizeValidationDetail(detail: string): string {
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
export const getReadableErrorMessage = (error: string | undefined, details: string[] | undefined): string | undefined =>
  error === "validation error" && details?.length ? humanizeValidationDetail(details[0]!) : error
