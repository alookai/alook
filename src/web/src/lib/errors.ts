import {
  AlookApiError,
  AlookResourceError,
  isSchemaMismatchError,
  type AlookApiErrorKind,
} from "@alook/sdk/errors"

export {
  AlookApiError as ApiError,
  AlookCommunityError as CommunityApiError,
  AlookResourceError as CommunityResourceError,
  AlookUnauthorizedError as UnauthorizedError,
  isAbortError,
  isApiErrorCode,
  type AlookApiErrorKind as ApiErrorKind,
} from "@alook/sdk/errors"

export type FormattedApiError = {
  message: string
  retryable: boolean
  kind: AlookApiErrorKind
  code: string
  traceId?: string
}

export function formatApiError(err: unknown, fallback: string): FormattedApiError {
  if (err instanceof AlookApiError) {
    return {
      message: err.message || fallback,
      retryable: err.retryable,
      kind: err.kind,
      code: err.code,
      ...(err.traceId ? { traceId: err.traceId } : {}),
    }
  }
  if (err instanceof AlookResourceError || (isSchemaMismatchError(err) && err instanceof Error)) {
    return { message: err.message || fallback, retryable: true, kind: "unknown", code: "resource_error" }
  }
  return { message: fallback, retryable: true, kind: "unknown", code: "unknown" }
}

export const getErrorMessage = (err: unknown, fallback: string): string =>
  formatApiError(err, fallback).message
