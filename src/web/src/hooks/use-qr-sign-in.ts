"use client"

import type {
  QrSigninClientType,
  QrSigninDeviceHint,
} from "@alook/shared/cross-device-qr-auth-values"
import { isMobile, isTauri } from "@alook/shared/mode"
import { useCallback, useEffect, useRef, useState } from "react"
import {
  CROSS_DEVICE_QR_TICK_MS,
  remainingSeconds,
  startSerializedQrPoll,
} from "@/hooks/use-cross-device-qr-poll"
import {
  cancelAnalyticsTimer,
  finishAnalyticsTimer,
  startAnalyticsTimer,
  trackAnalyticsEvent,
} from "@/lib/analytics-foundation"
import {
  cancelQrSignin,
  createCrossDeviceQrPkce,
  createQrSignin,
  decideQrSignin,
  pollQrSignin,
  scanQrSignin,
  type QrAuthApiErrorCode,
} from "@/lib/cross-device-qr-client"

const MAX_AUTO_REFRESHES = 3
const PANE_OPEN_TIMER_KEY = "qr_auth.pane_open"

export type QrSignInRequesterState =
  | { phase: "loading" }
  | { phase: "waiting"; sessionId: string; qrUrl: string; expiresAt: number; remainingSec: number }
  | {
      phase: "scanned"
      sessionId: string
      expiresAt: number
      remainingSec: number
      requireNumberMatch: boolean
      challengeCode?: string
    }
  | { phase: "authenticated"; redirectPath: string }
  | {
      phase: "terminal"
      reason: "expired" | "rejected" | "failed" | "error"
      code?: QrAuthApiErrorCode
    }

export type QrSignInApprovalState =
  | { phase: "scanning" }
  | {
      phase: "confirm"
      sessionId: string
      clientType: QrSigninClientType
      deviceHint: QrSigninDeviceHint
      locationHint: string | null
      expiresAt: number
      remainingSec: number
      requireNumberMatch: boolean
      numberChoices?: readonly [string, string, string]
      submitting: boolean
    }
  | { phase: "approved" }
  | { phase: "killed" }
  | { phase: "rejected" }
  | { phase: "expired" }
  | { phase: "error"; code?: QrAuthApiErrorCode }

function isDocumentVisible(): boolean {
  return typeof document === "undefined" || document.visibilityState === "visible"
}

export function useQrSignIn({
  redirectPath,
  onAuthenticated,
  previewState,
}: {
  redirectPath?: string
  onAuthenticated?: (redirectPath: string) => void
  previewState?: QrSignInRequesterState
} = {}) {
  const [runNonce, setRunNonce] = useState(0)
  const [entry, setEntry] = useState<{ nonce: number; state: QrSignInRequesterState } | null>(null)
  const activeSessionRef = useRef<{ sessionId: string; verifier: string } | null>(null)
  const autoRefreshCountRef = useRef(0)
  const onAuthRef = useRef(onAuthenticated)
  const paneSurface = isTauri() ? "qr_signin_desktop" : "qr_signin_web"
  const state: QrSignInRequesterState =
    previewState ?? (entry?.nonce === runNonce ? entry.state : { phase: "loading" })

  useEffect(() => {
    onAuthRef.current = onAuthenticated
  }, [onAuthenticated])

  const updateCurrent = useCallback(
    (updater: (cur: QrSignInRequesterState) => QrSignInRequesterState) => {
      setEntry((prev) => {
        const cur = prev?.nonce === runNonce ? prev.state : { phase: "loading" as const }
        const next = updater(cur)
        return prev?.nonce === runNonce && next === cur ? prev : { nonce: runNonce, state: next }
      })
    },
    [runNonce],
  )

  const sendBestEffortCancel = useCallback(() => {
    const active = activeSessionRef.current
    if (!active) return
    activeSessionRef.current = null
    void cancelQrSignin(active.sessionId, active.verifier, { keepalive: true }).catch(() => {})
  }, [])

  const triggerAutoRefreshOrExpire = useCallback(
    (fromPhase: "waiting" | "scanned") => {
      activeSessionRef.current = null
      if (fromPhase === "waiting" && isDocumentVisible() && autoRefreshCountRef.current < MAX_AUTO_REFRESHES) {
        autoRefreshCountRef.current += 1
        trackAnalyticsEvent({
          kind: "operation",
          name: "qr_auth.auto_refresh",
          surface: paneSurface,
          target: "visible",
          outcome: "ok",
          value: autoRefreshCountRef.current,
        })
        setRunNonce((n) => n + 1)
        return
      }
      updateCurrent(() => ({ phase: "terminal", reason: "expired" }))
    },
    [paneSurface, updateCurrent],
  )

  const refresh = useCallback(() => {
    if (previewState) return
    sendBestEffortCancel()
    autoRefreshCountRef.current = 0
    setRunNonce((n) => n + 1)
  }, [previewState, sendBestEffortCancel])

  const cancel = useCallback(() => {
    if (previewState) return
    sendBestEffortCancel()
  }, [previewState, sendBestEffortCancel])

  useEffect(() => {
    if (previewState) return
    const controller = new AbortController()
    const clientType: QrSigninClientType = isTauri() ? "desktop" : "web"
    const isInitialOpen = runNonce === 0
    if (isInitialOpen) {
      startAnalyticsTimer(PANE_OPEN_TIMER_KEY, PANE_OPEN_TIMER_KEY, {
        surface: paneSurface,
        target: "qr",
      })
    }

    void (async () => {
      try {
        const { verifier, challenge } = await createCrossDeviceQrPkce()
        if (controller.signal.aborted) return
        const res = await createQrSignin(
          {
            pkceChallenge: challenge,
            clientType,
            ...(redirectPath ? { redirectPath } : {}),
          },
          controller.signal,
        )
        if (controller.signal.aborted) return
        if (!res.ok) {
          if (isInitialOpen) {
            finishAnalyticsTimer(PANE_OPEN_TIMER_KEY, { outcome: "error", errorCode: res.code })
          }
          setEntry({
            nonce: runNonce,
            state: { phase: "terminal", reason: "error", code: res.code },
          })
          return
        }
        activeSessionRef.current = { sessionId: res.data.sessionId, verifier }
        setEntry({
          nonce: runNonce,
          state: {
            phase: "waiting",
            sessionId: res.data.sessionId,
            qrUrl: res.data.qrUrl,
            expiresAt: res.data.expiresAt,
            remainingSec: remainingSeconds(res.data.expiresAt),
          },
        })
        if (isInitialOpen) {
          finishAnalyticsTimer(PANE_OPEN_TIMER_KEY, { outcome: "ok", afterPaint: true })
        }
      } catch {
        if (controller.signal.aborted) return
        if (isInitialOpen) {
          finishAnalyticsTimer(PANE_OPEN_TIMER_KEY, { outcome: "error", errorCode: "network" })
        }
        setEntry({
          nonce: runNonce,
          state: { phase: "terminal", reason: "error", code: "network" },
        })
      }
    })()

    return () => {
      controller.abort()
      if (isInitialOpen) cancelAnalyticsTimer(PANE_OPEN_TIMER_KEY)
    }
  }, [paneSurface, previewState, redirectPath, runNonce])

  useEffect(() => {
    if (previewState) return
    return () => {
      sendBestEffortCancel()
    }
  }, [previewState, sendBestEffortCancel])

  const activePhase = !previewState && (state.phase === "waiting" || state.phase === "scanned")
    ? state.phase
    : null
  const activeSessionId = activePhase && (state.phase === "waiting" || state.phase === "scanned")
    ? state.sessionId
    : null
  const activeExpiresAt = activePhase && (state.phase === "waiting" || state.phase === "scanned")
    ? state.expiresAt
    : null

  useEffect(() => {
    if (!activePhase || !activeSessionId || activeExpiresAt === null) return
    const controller = new AbortController()
    const tick = setInterval(() => {
      const next = remainingSeconds(activeExpiresAt)
      if (next <= 0) {
        triggerAutoRefreshOrExpire(activePhase)
        return
      }
      updateCurrent((cur) => {
        if (cur.phase !== "waiting" && cur.phase !== "scanned") return cur
        return cur.remainingSec === next ? cur : { ...cur, remainingSec: next }
      })
    }, CROSS_DEVICE_QR_TICK_MS)

    const stopPoll = startSerializedQrPoll(controller.signal, async () => {
      const creds = activeSessionRef.current
      if (!creds || creds.sessionId !== activeSessionId) return false
      const res = await pollQrSignin(creds.sessionId, creds.verifier, controller.signal)
      if (controller.signal.aborted) return false
      if (!res.ok) {
        if (res.code === "rate_limited") return true
        activeSessionRef.current = null
        updateCurrent(() => ({ phase: "terminal", reason: "error", code: res.code }))
        return false
      }
      const data = res.data
      if (data.status === "pending") return true
      if (data.status === "scanned") {
        updateCurrent(() => ({
          phase: "scanned",
          sessionId: activeSessionId,
          expiresAt: data.expiresAt,
          remainingSec: remainingSeconds(data.expiresAt),
          requireNumberMatch: data.requireNumberMatch,
          ...(data.challengeCode ? { challengeCode: data.challengeCode } : {}),
        }))
        return true
      }
      if (data.status === "exchanging") return true
      if (data.status === "authenticated") {
        activeSessionRef.current = null
        updateCurrent(() => ({ phase: "authenticated", redirectPath: data.redirectPath }))
        onAuthRef.current?.(data.redirectPath)
        return false
      }
      if (data.status === "expired") {
        triggerAutoRefreshOrExpire(activePhase)
        return false
      }
      activeSessionRef.current = null
      if (data.status === "failed") {
        updateCurrent(() => ({ phase: "terminal", reason: "failed" }))
      } else {
        updateCurrent(() => ({ phase: "terminal", reason: "rejected" }))
      }
      return false
    })

    return () => {
      controller.abort()
      clearInterval(tick)
      stopPoll()
    }
  }, [activeExpiresAt, activePhase, activeSessionId, triggerAutoRefreshOrExpire, updateCurrent])

  return { state, refresh, cancel }
}

export function useQrSignInApproval({
  token,
  enabled,
  previewState,
}: {
  token: string | null
  enabled: boolean
  previewState?: QrSignInApprovalState
}) {
  const [entry, setEntry] = useState<{ token: string; state: QrSignInApprovalState } | null>(null)
  const decisionAbortRef = useRef<AbortController | null>(null)
  const state: QrSignInApprovalState =
    previewState ?? (token && entry?.token === token ? entry.state : { phase: "scanning" })

  const updateForToken = useCallback(
    (targetToken: string, updater: (cur: QrSignInApprovalState) => QrSignInApprovalState) => {
      setEntry((prev) => {
        const cur = prev?.token === targetToken ? prev.state : { phase: "scanning" as const }
        const next = updater(cur)
        return prev?.token === targetToken && next === cur ? prev : { token: targetToken, state: next }
      })
    },
    [],
  )

  useEffect(() => {
    if (previewState || !enabled || !token) return
    decisionAbortRef.current?.abort()
    decisionAbortRef.current = null
    const controller = new AbortController()
    const scannerClientType = isMobile() ? "mobile_app" : "mobile_web"

    void scanQrSignin(token, scannerClientType, controller.signal)
      .then((res) => {
        if (controller.signal.aborted) return
        if (!res.ok) {
          setEntry({
            token,
            state:
              res.code === "invalid_or_expired"
                ? { phase: "expired" }
                : { phase: "error", code: res.code },
          })
          return
        }
        setEntry({
          token,
          state: {
            phase: "confirm",
            sessionId: res.data.sessionId,
            clientType: res.data.clientType,
            deviceHint: res.data.deviceHint,
            locationHint: res.data.locationHint,
            expiresAt: res.data.expiresAt,
            remainingSec: remainingSeconds(res.data.expiresAt),
            requireNumberMatch: res.data.requireNumberMatch,
            ...(res.data.numberChoices ? { numberChoices: res.data.numberChoices } : {}),
            submitting: false,
          },
        })
      })
      .catch(() => {})

    return () => {
      controller.abort()
    }
  }, [enabled, previewState, token])

  const confirmExpiresAt = !previewState && state.phase === "confirm" ? state.expiresAt : null
  useEffect(() => {
    if (!token || confirmExpiresAt === null) return
    const tick = setInterval(() => {
      const next = remainingSeconds(confirmExpiresAt)
      updateForToken(token, (cur) => {
        if (cur.phase !== "confirm") return cur
        if (next <= 0) return { phase: "expired" }
        return cur.remainingSec === next ? cur : { ...cur, remainingSec: next }
      })
    }, CROSS_DEVICE_QR_TICK_MS)
    return () => {
      clearInterval(tick)
    }
  }, [confirmExpiresAt, token, updateForToken])

  const confirmSessionId = !previewState && state.phase === "confirm" ? state.sessionId : null
  const decide = useCallback(
    async (action: "approve" | "reject", challengeCode?: string) => {
      if (!token || !confirmSessionId) return
      updateForToken(token, (cur) => (cur.phase === "confirm" ? { ...cur, submitting: true } : cur))
      decisionAbortRef.current?.abort()
      const controller = new AbortController()
      decisionAbortRef.current = controller
      try {
        const res = await decideQrSignin(
          action === "approve"
            ? {
                sessionId: confirmSessionId,
                action: "approve",
                ...(challengeCode ? { challengeCode } : {}),
              }
            : { sessionId: confirmSessionId, action: "reject" },
          controller.signal,
        )
        if (controller.signal.aborted) return
        if (!res.ok) {
          updateForToken(token, () =>
            res.code === "invalid_state"
              ? { phase: "expired" }
              : { phase: "error", code: res.code },
          )
          return
        }
        if (res.data.status === "approved") {
          updateForToken(token, () => ({ phase: "approved" }))
        } else if (res.data.status === "failed") {
          updateForToken(token, () => ({ phase: "killed" }))
        } else {
          updateForToken(token, () => ({ phase: "rejected" }))
        }
      } catch {
        // Aborted by token change or unmount.
      }
    },
    [confirmSessionId, token, updateForToken],
  )

  return {
    state,
    confirm: (challengeCode?: string) => {
      void decide("approve", challengeCode)
    },
    reject: () => {
      void decide("reject")
    },
  }
}
