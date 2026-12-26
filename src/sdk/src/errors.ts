import type { CommunityReadErrorSchema } from "@alook/shared/community-resources"

export type CommunityApiErrorPayload = ReturnType<(typeof CommunityReadErrorSchema)["parse"]>["error"]

const COMMUNITY_READ_ERROR_CODES = new Set<string>([
  "invalid_input",
  "invalid_reply_target",
  "unauthenticated",
  "not_found",
  "not_allowed",
  "blocked",
  "idempotency_conflict",
  "rate_limited",
  "temporarily_unavailable",
])

export function isAbortError(error: unknown): error is { name: "AbortError" } {
  return typeof error === "object" && error !== null && "name" in error && error.name === "AbortError"
}

export function isSchemaMismatchError(error: unknown): error is { expectedVersion: number } {
  return (
    error instanceof AlookSchemaMismatchError
    || (
      error instanceof Error
      && "expectedVersion" in error
      && typeof (error as { expectedVersion?: unknown }).expectedVersion === "number"
      && Number.isSafeInteger((error as { expectedVersion: number }).expectedVersion)
    )
  )
}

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

  get isNetworkError(): boolean {
    return this.status === 0
  }

  get isRateLimit(): boolean {
    return this.status === 429
  }

  get isUnauthorized(): boolean {
    return this.status === 401
  }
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
  constructor(endpoint?: string) {
    super("Unauthorized", 401, undefined, endpoint)
  }
}

export class AlookResourceError extends Error {
  constructor(
    cause: unknown,
    public readonly status?: number,
    public readonly endpoint?: string,
  ) {
    super("Couldn't load this content. Try again.", { cause })
    this.name = "CommunityResourceError"
  }
}

export class AlookSchemaMismatchError extends Error {
  constructor(
    public readonly expectedVersion: number,
    message = "This page needs an update",
  ) {
    super(message)
    this.name = "AlookSchemaMismatchError"
  }
}

export function parseCommunityReadError(body: unknown, contractVersion: number): CommunityApiErrorPayload {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new Error("Invalid community error response")
  }
  const top = body as Record<string, unknown>
  if (
    top.contractVersion !== contractVersion
    || typeof top.error !== "object"
    || top.error === null
    || Array.isArray(top.error)
  ) {
    throw new Error("Invalid community error response")
  }
  const err = top.error as Record<string, unknown>
  if (typeof err.code !== "string" || !COMMUNITY_READ_ERROR_CODES.has(err.code)) {
    throw new Error("Invalid community error code")
  }
  if (typeof err.message !== "string" || typeof err.retryable !== "boolean") {
    throw new Error("Invalid community error payload")
  }
  if (
    err.details !== undefined
    && (!Array.isArray(err.details) || !err.details.every((item) => typeof item === "string"))
  ) {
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
  const label = field
    .trim()
    .replace(/[_-]+/g, " ")
    .replace(/\b\w/g, (char) => char.toUpperCase())
  let message = rawMessage.replace(/^required$/i, "is required")

  const normalizedMessage = message.toLowerCase().replace(/[_-]+/g, " ")
  const normalizedField = field.toLowerCase().replace(/[_-]+/g, " ")
  if (normalizedField && normalizedMessage.startsWith(`${normalizedField} `)) {
    message = message.slice(field.length).trimStart()
  }

  return label ? `${label} ${message}` : message
}

export function getReadableErrorMessage(
  error: string | undefined,
  details: string[] | undefined,
): string | undefined {
  if (error === "validation error" && details?.length) {
    return humanizeValidationDetail(details[0]!)
  }
  return error
}
