"use client"

import { auth_mobile_device_fallback } from "#paraglide/messages/auth_mobile_device_fallback"
import { isMobile } from "@alook/shared/mode"
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react"
import {
  CROSS_DEVICE_QR_TICK_MS,
  remainingSeconds,
  startSerializedQrPoll,
} from "@/hooks/use-cross-device-qr-poll"
import {
  claimMobileHandoff, consumeMobileHandoffFragment, createMobileHandoff, createMobileHandoffPkce,
  decideMobileHandoff, exchangeMobileHandoff, getMobileHandoffStatus, listenNativeMobileHandoff,
  takeNativeMobileHandoffToken, type MobileHandoffApiErrorCode,
} from "@/lib/mobile-handoff-client"

const APPROVED = new Set(["approved", "exchanging", "consumed"])
const REJECTED = new Set(["rejected", "cancelled", "replaced", "failed"])

export type DesktopHandoffState =
  | { phase: "loading" }
  | { phase: "waiting"; sessionId: string; qrUrl: string; code: string; expiresAt: number; remainingSec: number }
  | {
      phase: "confirm"; sessionId: string; deviceHint: string
      expiresAt: number; remainingSec: number; approving: boolean
    }
  | { phase: "approved" }
  | { phase: "terminal"; reason: "expired" | "rejected" | "error"; code?: MobileHandoffApiErrorCode }

export type MobileClaimState =
  | { phase: "idle"; error?: "invalid_code" | "rate_limited" | "generic" }
  | { phase: "submitting" }
  | { phase: "waiting"; claimId: string; claimVerifier: string; expiresAt: number }
  | { phase: "authenticated"; redirectPath: string }
  | { phase: "terminal"; reason: "expired" | "rejected" | "error"; code?: MobileHandoffApiErrorCode }

export function useDesktopMobileSignIn(open: boolean, previewState?: DesktopHandoffState) {
  const [runNonce, setRunNonce] = useState(0)
  const [entry, setEntry] = useState<{ key: string; state: DesktopHandoffState } | null>(null)
  const abortRef = useRef<AbortController | null>(null)
  const runKey = `${open ? 1 : 0}:${runNonce}`
  const state: DesktopHandoffState =
    previewState ?? (open && entry?.key === runKey ? entry.state : { phase: "loading" })

  const updateCurrent = useCallback((updater: (cur: DesktopHandoffState) => DesktopHandoffState) => {
    setEntry((prev) => {
      const cur = prev?.key === runKey ? prev.state : { phase: "loading" as const }
      const next = updater(cur)
      return prev?.key === runKey && next === cur ? prev : { key: runKey, state: next }
    })
  }, [runKey])

  const refresh = useCallback(() => { if (!previewState) setRunNonce((n) => n + 1) }, [previewState])
  useEffect(() => {
    if (previewState || !open) {
      abortRef.current?.abort()
      abortRef.current = null
      return
    }
    const controller = new AbortController()
    abortRef.current = controller
    void createMobileHandoff(controller.signal).then((res) => {
      if (controller.signal.aborted) return
      setEntry({
        key: runKey,
        state: res.ok
          ? { phase: "waiting", ...res.data, remainingSec: remainingSeconds(res.data.expiresAt) }
          : { phase: "terminal", reason: "error", code: res.code },
      })
    }).catch(() => {})
    return () => { controller.abort() }
  }, [open, runKey, previewState])
  const active = !previewState && open && (state.phase === "waiting" || state.phase === "confirm")
  const activeSessionId = active ? state.sessionId : null
  const activeExpiresAt = active ? state.expiresAt : null
  useEffect(() => {
    if (!activeSessionId || activeExpiresAt === null) return
    const controller = new AbortController()
    const tick = setInterval(() => {
      const next = remainingSeconds(activeExpiresAt)
      updateCurrent((cur) => {
        if (cur.phase !== "waiting" && cur.phase !== "confirm") return cur
        if (next <= 0) return { phase: "terminal", reason: "expired" }
        return cur.remainingSec === next ? cur : { ...cur, remainingSec: next }
      })
    }, CROSS_DEVICE_QR_TICK_MS)
    const stopPoll = startSerializedQrPoll(controller.signal, async () => {
      const res = await getMobileHandoffStatus(activeSessionId, controller.signal)
      if (controller.signal.aborted) return false
      if (!res.ok) return true
      const { status, deviceHint, expiresAt, confirmExpiresAt } = res.data
      if (status === "scanned") {
        const deadline = confirmExpiresAt ?? expiresAt
        updateCurrent((cur) => (cur.phase === "confirm" && cur.sessionId === activeSessionId ? cur : {
          phase: "confirm", sessionId: activeSessionId, deviceHint: deviceHint || auth_mobile_device_fallback(),
          expiresAt: deadline, remainingSec: remainingSeconds(deadline), approving: false,
        }))
        return true
      }
      if (APPROVED.has(status)) updateCurrent(() => ({ phase: "approved" }))
      else if (status === "expired") updateCurrent(() => ({ phase: "terminal", reason: "expired" }))
      else if (REJECTED.has(status)) updateCurrent(() => ({ phase: "terminal", reason: "rejected" }))
      else return true
      return false
    })
    return () => {
      controller.abort()
      clearInterval(tick)
      stopPoll()
    }
  }, [activeSessionId, activeExpiresAt, updateCurrent])
  const confirmSessionId = !previewState && state.phase === "confirm" ? state.sessionId : null
  const decide = useCallback(async (action: "approve" | "reject") => {
    if (!confirmSessionId) return
    if (action === "approve") updateCurrent((cur) => (cur.phase === "confirm" ? { ...cur, approving: true } : cur))
    try {
      const res = await decideMobileHandoff(confirmSessionId, action, abortRef.current?.signal)
      updateCurrent(() => !res.ok
        ? { phase: "terminal", reason: res.code === "invalid_state" ? "expired" : "error", code: res.code }
        : res.data.status === "approved" ? { phase: "approved" } : { phase: "terminal", reason: "rejected" })
    } catch { /* Aborted by dialog close or unmount. */ }
  }, [confirmSessionId, updateCurrent])
  return { state, refresh, approve: () => { void decide("approve") }, reject: () => { void decide("reject") } }
}

export function useMobileCodeSignIn({ onAuthenticated, previewState, autoClaimQrToken }: {
  onAuthenticated?: (redirectPath: string) => void
  previewState?: MobileClaimState
  autoClaimQrToken?: string | null
} = {}) {
  const [state, setState] = useState<MobileClaimState>(previewState ?? { phase: "idle" })
  const onAuthRef = useRef(onAuthenticated)
  const claimSeqRef = useRef(0)
  const claimAbortRef = useRef<AbortController | null>(null)
  const lastAutoClaimedRef = useRef<string | null>(null)
  useEffect(() => { onAuthRef.current = onAuthenticated }, [onAuthenticated])
  useEffect(() => () => {
    claimSeqRef.current += 1
    claimAbortRef.current?.abort()
    claimAbortRef.current = null
    lastAutoClaimedRef.current = null
  }, [])
  const claim = useCallback(async (input: { code: string } | { qrToken: string }) => {
    if (previewState) return
    const seq = ++claimSeqRef.current
    claimAbortRef.current?.abort()
    const controller = new AbortController()
    claimAbortRef.current = controller
    setState({ phase: "submitting" })
    try {
      const { verifier, challenge } = await createMobileHandoffPkce()
      if (seq !== claimSeqRef.current || controller.signal.aborted) return
      const res = await claimMobileHandoff(
        "code" in input
          ? { code: input.code, claimChallenge: challenge }
          : { qrToken: input.qrToken, claimChallenge: challenge },
        controller.signal,
      )
      if (seq !== claimSeqRef.current || controller.signal.aborted) return
      if (!res.ok) {
        const codeErr = res.code === "rate_limited"
          ? "rate_limited" : res.code === "invalid_or_expired" ? "invalid_code" : "generic"
        setState("code" in input
          ? { phase: "idle", error: codeErr }
          : { phase: "terminal", reason: res.code === "invalid_or_expired" ? "expired" : "error", code: res.code })
        return
      }
      setState({ phase: "waiting", claimId: res.data.claimId, claimVerifier: verifier, expiresAt: res.data.expiresAt })
    } catch {
      if (seq !== claimSeqRef.current || controller.signal.aborted) return
      setState("code" in input ? { phase: "idle", error: "generic" } : { phase: "terminal", reason: "error" })
    } finally {
      if (claimAbortRef.current === controller) claimAbortRef.current = null
    }
  }, [previewState])
  useEffect(() => {
    if (previewState || !autoClaimQrToken || lastAutoClaimedRef.current === autoClaimQrToken) return
    lastAutoClaimedRef.current = autoClaimQrToken
    void claim({ qrToken: autoClaimQrToken })
  }, [autoClaimQrToken, claim, previewState])
  const waiting = !previewState && state.phase === "waiting" ? state : null
  useEffect(() => {
    if (!waiting) return
    const controller = new AbortController()
    const stopPoll = startSerializedQrPoll(controller.signal, async () => {
      if (Date.now() >= waiting.expiresAt) {
        setState({ phase: "terminal", reason: "expired" })
        return false
      }
      const res = await exchangeMobileHandoff(waiting.claimId, waiting.claimVerifier, controller.signal)
      if (controller.signal.aborted) return false
      if (!res.ok) {
        setState({ phase: "terminal", reason: "error", code: res.code })
        return false
      }
      if (res.data.status === "authenticated") {
        setState({ phase: "authenticated", redirectPath: res.data.redirectPath })
        onAuthRef.current?.(res.data.redirectPath)
        return false
      }
      if (res.data.status === "expired" || res.data.status === "rejected") {
        setState({ phase: "terminal", reason: res.data.status })
        return false
      }
      return true
    })
    return () => {
      controller.abort()
      stopPoll()
    }
  }, [waiting])
  return {
    state: previewState ?? state,
    submitCode: (code: string) => { void claim({ code }) },
    submitQrToken: (qrToken: string) => { void claim({ qrToken }) },
    reset: useCallback(() => { if (!previewState) setState({ phase: "idle" }) }, [previewState]),
  }
}

type FragmentSnapshot = { checked: boolean; token: string | null }
const SERVER_FRAGMENT: FragmentSnapshot = { checked: false, token: null }

export function useMobileHandoffFragmentToken(overrideToken?: string | null): FragmentSnapshot {
  const [store] = useState(() => {
    let snap = SERVER_FRAGMENT
    const subs = new Set<() => void>()
    const set = (next: FragmentSnapshot) => {
      if (snap.checked === next.checked && snap.token === next.token) return
      snap = next
      subs.forEach((fn) => fn())
    }
    return {
      subscribe: (fn: () => void) => {
        subs.add(fn)
        return () => {
          subs.delete(fn)
        }
      },
      get: () => snap,
      set,
    }
  })
  const snap = useSyncExternalStore(store.subscribe, store.get, () => SERVER_FRAGMENT)
  useEffect(() => {
    if (overrideToken !== undefined) return
    const fragmentToken = consumeMobileHandoffFragment()
    if (!isMobile()) {
      store.set({ checked: true, token: fragmentToken })
      return
    }
    if (fragmentToken) store.set({ checked: true, token: fragmentToken })
    let cancelled = false
    let cleanup: (() => void) | null = null
    const pullNative = (markChecked: boolean) => {
      void takeNativeMobileHandoffToken().then((nativeToken) => {
        if (cancelled) return
        if (nativeToken) store.set({ checked: true, token: nativeToken })
        else if (markChecked) store.set({ checked: true, token: fragmentToken })
      })
    }
    pullNative(!fragmentToken)
    void listenNativeMobileHandoff(() => { pullNative(false) }).then((stop) => {
      if (cancelled) stop()
      else cleanup = stop
    })
    return () => {
      cancelled = true
      cleanup?.()
    }
  }, [overrideToken, store])
  return overrideToken !== undefined ? { checked: true, token: overrideToken } : snap
}
