import {
  AlookApiError,
  AlookResourceError,
  isSchemaMismatchError,
  sanitizeApiErrorParams,
  type AlookApiErrorKind,
  type ApiErrorParams,
} from "@alook/sdk/errors"
import {
  community_channels_header_something_went_wrong,
} from "#paraglide/messages/community_channels_header_something_went_wrong"
import { errors_core_blocked } from "#paraglide/messages/errors_core_blocked"
import { errors_core_load_failed } from "#paraglide/messages/errors_core_load_failed"
import { errors_core_network_blocked } from "#paraglide/messages/errors_core_network_blocked"
import { errors_core_no_permission } from "#paraglide/messages/errors_core_no_permission"
import { errors_core_offline } from "#paraglide/messages/errors_core_offline"
import { errors_core_rate_limited } from "#paraglide/messages/errors_core_rate_limited"
import { errors_core_sign_in_again } from "#paraglide/messages/errors_core_sign_in_again"
import { errors_core_timeout } from "#paraglide/messages/errors_core_timeout"
import { errors_page_needs_update } from "#paraglide/messages/errors_page_needs_update"
import { OwnerEgressDeniedError } from "@/lib/owner-auth/sign-context"
import { reportUnmappedErrorCode } from "./unmapped-error-telemetry"

export {
  AlookApiError as ApiError,
  AlookCommunityError as CommunityApiError,
  AlookResourceError as CommunityResourceError,
  AlookUnauthorizedError as UnauthorizedError,
  isAbortError,
  isApiErrorCode,
  type AlookApiErrorKind as ApiErrorKind,
} from "@alook/sdk/errors"

export type FeatureErrorMap = Readonly<Record<string, (params?: ApiErrorParams) => string>>

export type FormattedApiError = {
  message: string
  retryable: boolean
  kind: AlookApiErrorKind
  code: string
  domainCode?: string
  params?: ApiErrorParams
  traceId?: string
}

const SNAKE_CODE_RE = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/

function normalizeDomainCode(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined
  const lower = raw.trim().toLowerCase()
  return lower.length >= 2 && lower.length <= 64 && SNAKE_CODE_RE.test(lower) ? lower : undefined
}

export function getErrorDomainCode(err: unknown): string | undefined {
  if (err instanceof AlookApiError) {
    return normalizeDomainCode(err.domainCode ?? err.serverCode) ?? normalizeDomainCode(err.code)
  }
  if (typeof err === "object" && err !== null) {
    const rec = err as { domainCode?: unknown; serverCode?: unknown; code?: unknown }
    return (
      normalizeDomainCode(rec.domainCode)
      ?? normalizeDomainCode(rec.serverCode)
      ?? normalizeDomainCode(rec.code)
    )
  }
  return undefined
}

function resolveCoreApiErrorMessage(err: AlookApiError): string | undefined {
  if (err.kind === "timeout") return errors_core_timeout()
  if (err.kind === "network") return errors_core_offline()
  if (err.kind === "unauthorized") return errors_core_sign_in_again()
  if (err.kind === "network_blocked") return errors_core_network_blocked()
  if (err.kind === "rate_limited") return errors_core_rate_limited()
  if (err.kind === "server") return community_channels_header_something_went_wrong()
  if (err.code === "blocked" || normalizeDomainCode(err.domainCode) === "blocked") {
    return errors_core_blocked()
  }
  if (err.kind === "permission") return errors_core_no_permission()
  return undefined
}

function resolveFeatureErrorMessage(
  err: AlookApiError,
  map?: FeatureErrorMap,
): string | undefined {
  if (!map) return undefined
  const domainCode = normalizeDomainCode(err.domainCode ?? err.serverCode)
  if (domainCode && Object.hasOwn(map, domainCode)) {
    return map[domainCode]!(err.params)
  }
  const coarseCode = normalizeDomainCode(err.code)
  if (coarseCode && Object.hasOwn(map, coarseCode)) {
    return map[coarseCode]!(err.params)
  }
  return undefined
}

export function formatApiError(
  err: unknown,
  fallback: string,
  map?: FeatureErrorMap,
): FormattedApiError {
  if (err instanceof AlookApiError) {
    const domainCode = normalizeDomainCode(err.domainCode ?? err.serverCode)
    const resolved =
      resolveFeatureErrorMessage(err, map)
      ?? resolveCoreApiErrorMessage(err)
    if (resolved === undefined && domainCode) {
      reportUnmappedErrorCode("api", domainCode)
    }
    const message = resolved ?? fallback
    return {
      message,
      retryable: err.retryable,
      kind: err.kind,
      code: err.code,
      ...(domainCode ? { domainCode } : {}),
      ...(err.params ? { params: err.params } : {}),
      ...(err.traceId ? { traceId: err.traceId } : {}),
    }
  }
  if (err instanceof AlookResourceError) {
    return {
      message: errors_core_load_failed(),
      retryable: true,
      kind: "unknown",
      code: "resource_error",
    }
  }
  if (isSchemaMismatchError(err) && err instanceof Error) {
    return {
      message: errors_page_needs_update(),
      retryable: true,
      kind: "unknown",
      code: "schema_mismatch",
    }
  }
  if (typeof err === "object" && err !== null && (err as { name?: unknown }).name === "TimeoutError") {
    return {
      message: errors_core_timeout(),
      retryable: true,
      kind: "timeout",
      code: "timeout",
    }
  }
  if (err instanceof OwnerEgressDeniedError && err.userFacing) {
    return { message: err.message || fallback, retryable: true, kind: "unknown", code: err.code }
  }
  if (map) {
    const code = getErrorDomainCode(err)
    if (code && Object.hasOwn(map, code)) {
      const params = sanitizeApiErrorParams((err as { params?: unknown }).params)
      return {
        message: map[code]!(params),
        retryable: false,
        kind: "unknown",
        code,
        domainCode: code,
        ...(params ? { params } : {}),
      }
    }
  }
  return { message: fallback, retryable: true, kind: "unknown", code: "unknown" }
}

export const getErrorMessage = (
  err: unknown,
  fallback: string,
  map?: FeatureErrorMap,
): string => formatApiError(err, fallback, map).message
