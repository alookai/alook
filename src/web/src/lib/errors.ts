import type { AlookApiErrorKind } from "@alook/sdk/errors"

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
  refText?: string
}
