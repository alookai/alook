"use client"

import { useCallback, useEffect, useRef, useState, type RefObject } from "react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import {
  community_shell_feedback_error_fallback,
} from "#paraglide/messages/community_shell_feedback_error_fallback"
import {
  community_shell_feedback_error_rate_limit,
} from "#paraglide/messages/community_shell_feedback_error_rate_limit"
import {
  community_shell_feedback_error_too_long,
} from "#paraglide/messages/community_shell_feedback_error_too_long"
import { USER_FEEDBACK_MAX_BYTES, type UserFeedbackReply } from "@alook/shared"
import { scheduleIdleTask } from "@/hooks/use-service-worker-entry-warm"
import { webInternalTransport } from "@/lib/alook-sdk"
import {
  analyticsNowMs,
  classifyOperationError,
  trackAnalyticsEvent,
} from "@/lib/analytics-foundation"
import { useOptionalCommunityDbRegistry } from "@/lib/community-db/projections"
import { ApiError, getErrorMessage, type FeatureErrorMap } from "@/lib/errors"
import { communityKeys } from "@/lib/query-keys"

export type FeedbackChargeTier = 0 | 1 | 2 | 3

export const FEEDBACK_MATRIX_COLS = 7
export const FEEDBACK_MATRIX_ROWS = 4
export const FEEDBACK_MATRIX_TOTAL_DOTS = FEEDBACK_MATRIX_COLS * FEEDBACK_MATRIX_ROWS
export const FEEDBACK_AUTO_CLOSE_MS = 1_500

const utf8Encoder = new TextEncoder()

export function resolveFeedbackLitDots(text: string): number {
  const len = text.trim().length
  return len <= 0 ? 0 : Math.min(FEEDBACK_MATRIX_TOTAL_DOTS, Math.ceil(len / 2.4))
}

export function resolveFeedbackChargeTier(litDots: number): FeedbackChargeTier {
  if (litDots <= 0) return 0
  if (litDots <= 9) return 1
  return litDots <= 21 ? 2 : 3
}

export function isFeedbackTooLong(text: string): boolean {
  return utf8Encoder.encode(text).byteLength > USER_FEEDBACK_MAX_BYTES
}

const FEEDBACK_ERROR_MAP: FeatureErrorMap = {
  feedback_too_large: () => community_shell_feedback_error_too_long(),
  request_too_large: () => community_shell_feedback_error_too_long(),
  rate_limit_exceeded: () => community_shell_feedback_error_rate_limit(),
  rate_limited: () => community_shell_feedback_error_rate_limit(),
}

export function resolveFeedbackErrorMessage(error: unknown): string {
  if (error instanceof ApiError && error.status === 413) {
    return community_shell_feedback_error_too_long()
  }
  return getErrorMessage(error, community_shell_feedback_error_fallback(), FEEDBACK_ERROR_MAP)
}

export function toastFeedbackError(message: string): void {
  void import("sonner").then(({ toast }) => { toast.error(message) }).catch(() => {})
}

export function trackFeedbackOpened(): void {
  trackAnalyticsEvent({
    kind: "feature",
    name: "feedback.open",
    surface: "server_rail",
    target: "user_feedback",
  })
}

function trackFeedbackReplyAction(action: "read" | "dismiss"): void {
  try {
    trackAnalyticsEvent({
      kind: "interaction",
      name: action === "read" ? "feedback.reply_read" : "feedback.reply_dismiss",
      surface: "server_rail",
      target: "user_feedback",
    })
  } catch {}
}

type SubmitOutcome = "ok" | ReturnType<typeof classifyOperationError>["outcome"]

function trackFeedbackSubmit(startedAt: number, outcome: SubmitOutcome, errorCode?: string): void {
  trackAnalyticsEvent({
    kind: "operation",
    name: "feedback.submit",
    surface: "server_rail",
    target: "user_feedback",
    outcome,
    ...(errorCode ? { errorCode } : {}),
    durationMs: Math.max(0, analyticsNowMs() - startedAt),
  })
}

export function useFeedbackAutoFocus(ref: RefObject<HTMLTextAreaElement | null>, active: boolean): void {
  useEffect(() => {
    if (!active || !ref.current) return
    ref.current.focus({ preventScroll: true })
    const end = ref.current.value.length
    ref.current.setSelectionRange(end, end)
  }, [active, ref])
}

export function useFeedbackAutoClose(active: boolean, onClose?: () => void): void {
  useEffect(() => {
    if (!active || !onClose) return
    const timer = window.setTimeout(onClose, FEEDBACK_AUTO_CLOSE_MS)
    return () => window.clearTimeout(timer)
  }, [active, onClose])
}

export function useFeedbackReplyAutoRead(
  active: boolean,
  replyKey: string | null,
  onMarkRead: () => void,
): void {
  const lastKeyRef = useRef<string | null>(null)
  useEffect(() => {
    if (!active || !replyKey || lastKeyRef.current === replyKey) return
    lastKeyRef.current = replyKey
    onMarkRead()
  }, [active, onMarkRead, replyKey])
}

export function submitUserFeedbackInBackground({
  text,
  onError,
}: {
  text: string
  onError?: (text: string) => void
}): void {
  const startedAt = analyticsNowMs()
  void webInternalTransport.submitUserFeedback({ text }).then(
    () => { trackFeedbackSubmit(startedAt, "ok") },
    (error: unknown) => {
      onError?.(text)
      const { outcome, errorCode } = classifyOperationError(error)
      trackFeedbackSubmit(startedAt, outcome, errorCode)
      toastFeedbackError(resolveFeedbackErrorMessage(error))
    },
  )
}

const FEEDBACK_REPLY_BOOT_DEFER_MS = 4_000
const FEEDBACK_REPLY_IDLE_TIMEOUT_MS = 1_500

export async function fetchLatestUserFeedbackReply(
  signal?: AbortSignal,
): Promise<{ reply: UserFeedbackReply | null }> {
  try {
    return (await webInternalTransport.getLatestUserFeedbackReply({ signal })) ?? { reply: null }
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) return { reply: null }
    throw error
  }
}

export function useLatestUserFeedbackReply(enabled = true) {
  const registry = useOptionalCommunityDbRegistry()
  const queryClient = useQueryClient()
  const accountId = enabled ? (registry?.accountId ?? null) : null
  const active = Boolean(accountId)
  const [armedForAccountId, setArmedForAccountId] = useState<string | null>(
    () => (accountId && queryClient.getQueryData(communityKeys.userFeedbackLatestReply()) !== undefined
      ? accountId
      : null),
  )
  const armed = Boolean(accountId && armedForAccountId === accountId)

  useEffect(() => {
    if (!accountId || armed || typeof window === "undefined") return
    let cancelIdle: (() => void) | undefined
    const timer = window.setTimeout(() => {
      cancelIdle = scheduleIdleTask(
        () => { setArmedForAccountId(accountId) },
        FEEDBACK_REPLY_IDLE_TIMEOUT_MS,
      )
    }, FEEDBACK_REPLY_BOOT_DEFER_MS)
    return () => {
      window.clearTimeout(timer)
      cancelIdle?.()
    }
  }, [accountId, armed])

  const ensureLoaded = useCallback(() => {
    if (accountId) setArmedForAccountId(accountId)
  }, [accountId])

  const query = useQuery<{ reply: UserFeedbackReply | null }>({
    enabled: active && armed,
    queryKey: communityKeys.userFeedbackLatestReply(),
    queryFn: ({ signal }) => fetchLatestUserFeedbackReply(signal),
    staleTime: Infinity,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    retry: false,
  })

  const markRead = useCallback((id: string) => {
    const key = communityKeys.userFeedbackLatestReply()
    trackFeedbackReplyAction("read")
    void queryClient.cancelQueries({ queryKey: key }).then(() => {
      queryClient.setQueryData<{ reply: UserFeedbackReply | null }>(key, (prev) =>
        prev?.reply?.id === id ? { reply: { ...prev.reply, unread: false } } : prev,
      )
      return webInternalTransport.updateUserFeedbackReplyState({ id, action: "read" })
    }).catch(() => undefined)
  }, [queryClient])

  const dismiss = useCallback((id: string) => {
    const key = communityKeys.userFeedbackLatestReply()
    trackFeedbackReplyAction("dismiss")
    void queryClient.cancelQueries({ queryKey: key }).then(() => {
      const previous = queryClient.getQueryData<{ reply: UserFeedbackReply | null }>(key)
      queryClient.setQueryData<{ reply: UserFeedbackReply | null }>(key, { reply: null })
      return webInternalTransport
        .updateUserFeedbackReplyState({ id, action: "dismiss" })
        .catch((error: unknown) => {
          queryClient.setQueryData<{ reply: UserFeedbackReply | null }>(key, (cur) => (cur?.reply ? cur : previous))
          toastFeedbackError(resolveFeedbackErrorMessage(error))
        })
    })
  }, [queryClient])

  return {
    latestReply: active ? (query.data?.reply ?? null) : null,
    ensureLoaded,
    markRead,
    dismiss,
  }
}
