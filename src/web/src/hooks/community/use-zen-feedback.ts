"use client"

import { useEffect, type RefObject } from "react"
import {
  community_shell_feedback_error_fallback,
} from "#paraglide/messages/community_shell_feedback_error_fallback"
import {
  community_shell_feedback_error_rate_limit,
} from "#paraglide/messages/community_shell_feedback_error_rate_limit"
import {
  community_shell_feedback_error_too_long,
} from "#paraglide/messages/community_shell_feedback_error_too_long"
import { USER_FEEDBACK_MAX_BYTES } from "@alook/shared"
import { webInternalTransport } from "@/lib/alook-sdk"
import {
  analyticsNowMs,
  classifyOperationError,
  trackAnalyticsEvent,
} from "@/lib/analytics-foundation"
import { ApiError, getErrorMessage, type FeatureErrorMap } from "@/lib/errors"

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
