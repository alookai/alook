import { COMMUNITY_CONVERSATION_ANCHOR_MISSING } from "@alook/shared"
import { CommunityApiError, CommunityResourceError, isAbortError } from "@/lib/errors"

export const CONVERSATION_READ_TIMEOUT_MS = 15_000

export class ConversationReadTimeoutError extends Error {
  constructor() {
    super("Conversation read timed out")
    this.name = "ConversationReadTimeoutError"
  }
}

export function isConversationAccessError(error: unknown): boolean {
  return typeof error === "object" && error !== null && "status" in error
    && !isConversationAnchorMissingError(error)
    && [401, 403, 404].includes(Number(error.status))
}

export function isConversationAnchorMissingError(error: unknown): boolean {
  return typeof error === "object" && error !== null && "status" in error && Number(error.status) === 404
    && "details" in error && Array.isArray(error.details) && error.details.includes(COMMUNITY_CONVERSATION_ANCHOR_MISSING)
}

export function isNonRetriableCommunityReadError(error: unknown): boolean {
  if (isAbortError(error) || isConversationAccessError(error) || isConversationAnchorMissingError(error)) return true
  if (error instanceof CommunityApiError && error.retryable === false) return true
  if (error instanceof CommunityResourceError && error.status === undefined) return true
  if (typeof error === "object" && error !== null && "status" in error) {
    const status = Number(error.status)
    if (status >= 400 && status < 500) return true
  }
  return false
}

export function shouldRefetchCommunityQueryOnReconnect(query: { state: { status: string; error: Error | null } }): boolean {
  return !(query.state.status === "error" && isNonRetriableCommunityReadError(query.state.error))
}

export function retryConversationRead(failureCount: number, error: Error): boolean {
  return !(error instanceof ConversationReadTimeoutError)
    && error.name !== "AbortError"
    && !isConversationAccessError(error)
    && !isConversationAnchorMissingError(error)
    && failureCount < 1
}

export async function withConversationReadDeadline<T>(
  signal: AbortSignal | undefined,
  read: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController()
  const readSignal = signal && typeof AbortSignal.any === "function"
    ? AbortSignal.any([signal, controller.signal]) : controller.signal
  let rejectAborted!: (error: unknown) => void
  const aborted = new Promise<never>((_, reject) => { rejectAborted = reject })
  const cancel = (reason: unknown) => {
    controller.abort(reason)
    rejectAborted(reason)
  }
  const onAbort = () => cancel(signal?.reason ?? new DOMException("Retired conversation read", "AbortError"))
  signal?.addEventListener("abort", onAbort, { once: true })
  const timer = setTimeout(() => cancel(new ConversationReadTimeoutError()), CONVERSATION_READ_TIMEOUT_MS)
  try {
    if (signal?.aborted) onAbort()
    if (readSignal.aborted) return await aborted
    const result = await Promise.race([read(readSignal), aborted])
    controller.signal.throwIfAborted()
    return result
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener("abort", onAbort)
  }
}

export function isNavigatorOffline(): boolean {
  return typeof navigator !== "undefined" && navigator.onLine === false
}

const OFFLINE_ERROR_BACKOFF_BASE_MS = 5_000
const OFFLINE_ERROR_BACKOFF_MAX_MS = 60_000

type ErrorBackoffState = {
  consecutiveErrors: number
  lastErrorUpdatedAt: number
  lastDataUpdatedAt: number
}

const errorBackoffStates = new WeakMap<object, ErrorBackoffState>()

export function resetOfflineAwareErrorBackoff(query: object | undefined): void {
  if (!query) return
  errorBackoffStates.delete(query)
}

export function getOfflineAwareErrorBackoffInterval(
  query: {
    state: {
      status: string
      error: unknown
      errorUpdatedAt: number
      dataUpdatedAt: number
    }
  },
  shouldPollError: (error: unknown) => boolean,
): number | false {
  const { status, error, errorUpdatedAt, dataUpdatedAt } = query.state
  if (status !== "error" || !shouldPollError(error)) {
    errorBackoffStates.delete(query)
    return false
  }
  if (isNavigatorOffline()) return false
  let state = errorBackoffStates.get(query)
  if (!state || dataUpdatedAt > state.lastDataUpdatedAt) {
    state = { consecutiveErrors: 0, lastErrorUpdatedAt: 0, lastDataUpdatedAt: dataUpdatedAt }
    errorBackoffStates.set(query, state)
  }
  if (errorUpdatedAt > state.lastErrorUpdatedAt || state.consecutiveErrors === 0) {
    state.consecutiveErrors += 1
    state.lastErrorUpdatedAt = errorUpdatedAt
  }
  const exponent = Math.min(Math.max(0, state.consecutiveErrors - 1), 4)
  return Math.min(OFFLINE_ERROR_BACKOFF_BASE_MS * 2 ** exponent, OFFLINE_ERROR_BACKOFF_MAX_MS)
}

export function subscribeOnlineErrorRecovery(
  queryClient: {
    getQueryCache: () => {
      find: (filter: { queryKey: readonly unknown[]; exact: true }) =>
        | { state: { status: string; error: unknown } }
        | undefined
    }
    refetchQueries: (
      filter: { queryKey: readonly unknown[]; exact: true },
      options: { cancelRefetch: false },
    ) => Promise<unknown>
  },
  queryKey: readonly unknown[],
  shouldPollError: (error: unknown) => boolean,
): (() => void) | undefined {
  if (typeof window === "undefined") return undefined
  const handleOnline = () => {
    const cached = queryClient.getQueryCache().find({ queryKey, exact: true })
    resetOfflineAwareErrorBackoff(cached)
    if (cached && cached.state.status === "error" && shouldPollError(cached.state.error)) {
      void queryClient.refetchQueries({ queryKey, exact: true }, { cancelRefetch: false })
    }
  }
  window.addEventListener("online", handleOnline)
  return () => window.removeEventListener("online", handleOnline)
}

export function conversationReadRetryPolicy(
  policy: boolean | number | ((failureCount: number, error: Error) => boolean) = 3,
) {
  return (failureCount: number, error: Error): boolean => {
    if (isNavigatorOffline()) return false
    if (error instanceof ConversationReadTimeoutError || error.name === "AbortError" || isConversationAccessError(error) || isConversationAnchorMissingError(error)) return false
    if (typeof policy === "function") return policy(failureCount, error)
    return policy === true || (policy !== false && failureCount < policy)
  }
}
