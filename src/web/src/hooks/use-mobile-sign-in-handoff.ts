"use client"

import { auth_mobile_device_fallback } from "#paraglide/messages/auth_mobile_device_fallback"
import type { QrAuthDeviceCertRequest } from "@alook/shared"
import { isDesktop, isMobile, isTauri } from "@alook/shared/mode"
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react"
import {
  CROSS_DEVICE_QR_TICK_MS,
  remainingSeconds,
  startSerializedQrPoll,
} from "@/hooks/use-cross-device-qr-poll"
import { buildCrossDeviceQrDisplayUrl } from "@/lib/cross-device-qr-client"
import {
  claimMobileHandoff, consumeMobileHandoffFragment, createMobileHandoff, createMobileHandoffPkce,
  decideMobileHandoff, exchangeMobileHandoff, getMobileHandoffStatus, listenNativeMobileHandoff,
  parseMobileHandoffPayload, takeNativeMobileHandoffToken, type MobileHandoffApiErrorCode,
} from "@/lib/mobile-handoff-client"

const loadQrDeviceCert = () => import("@/lib/owner-auth/qr-device-cert")

const APPROVED = new Set(["approved", "exchanging", "consumed"])
const REJECTED = new Set(["rejected", "cancelled", "replaced", "failed"])

export type DesktopHandoffState =
  | { phase: "loading" }
  | { phase: "waiting"; sessionId: string; qrUrl: string; code: string; expiresAt: number; remainingSec: number }
  | {
      phase: "confirm"; sessionId: string; deviceHint: string
      deviceCertRequest?: QrAuthDeviceCertRequest
      expiresAt: number; remainingSec: number; approving: boolean
    }
  | { phase: "approved" }
  | { phase: "terminal"; reason: "expired" | "rejected" | "error"; code?: MobileHandoffApiErrorCode }

export type MobileClaimState =
  | { phase: "idle"; error?: "invalid_code" | "rate_limited" | "generic" }
  | { phase: "submitting" }
  | {
      phase: "waiting"; claimId: string; claimVerifier: string; expiresAt: number
      qrToken?: string; qrSecret?: string; deviceKeyId?: string; devicePubKey?: string
    }
  | { phase: "authenticated"; redirectPath: string }
  | { phase: "terminal"; reason: "expired" | "rejected" | "error"; code?: MobileHandoffApiErrorCode }

export function useDesktopMobileSignIn(open: boolean, previewState?: DesktopHandoffState) {
  const [runNonce, setRunNonce] = useState(0)
  const [entry, setEntry] = useState<{ key: string; state: DesktopHandoffState } | null>(null)
  const abortRef = useRef<AbortController | null>(null)
  const sessionSecretRef = useRef<{ sessionId: string; qrToken: string; qrSecret: string } | null>(null)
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
      sessionSecretRef.current = null
      return
    }
    const controller = new AbortController()
    abortRef.current = controller
    sessionSecretRef.current = null
    const qrSecretPromise = isTauri() && isDesktop()
      ? loadQrDeviceCert()
          .then((mod) => (mod.isMobileHandoffQrCertEmitEnabled() ? mod.createPrimaryDesktopQrSecret() : null))
          .catch(() => null)
      : Promise.resolve(null)
    void Promise.all([createMobileHandoff(controller.signal), qrSecretPromise]).then(([res, qrSecret]) => {
      if (controller.signal.aborted) return
      if (!res.ok) {
        setEntry({ key: runKey, state: { phase: "terminal", reason: "error", code: res.code } })
        return
      }
      const hashIdx = res.data.qrUrl.indexOf("#")
      const qrToken = hashIdx >= 0 ? parseMobileHandoffPayload(res.data.qrUrl.slice(hashIdx))?.token : undefined
      let displayQrUrl = res.data.qrUrl
      if (qrSecret && qrToken) {
        sessionSecretRef.current = { sessionId: res.data.sessionId, qrToken, qrSecret }
        displayQrUrl = buildCrossDeviceQrDisplayUrl(res.data.qrUrl, { token: qrToken, secret: qrSecret })
      }
      setEntry({
        key: runKey,
        state: {
          phase: "waiting",
          ...res.data,
          qrUrl: displayQrUrl,
          remainingSec: remainingSeconds(res.data.expiresAt),
        },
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
      const { status, deviceHint, deviceCertRequest, expiresAt, confirmExpiresAt } = res.data
      if (status === "scanned") {
        const deadline = confirmExpiresAt ?? expiresAt
        updateCurrent((cur) => {
          if (cur.phase === "confirm" && cur.sessionId === activeSessionId) {
            return !cur.deviceCertRequest && deviceCertRequest
              ? { ...cur, deviceCertRequest }
              : cur
          }
          return {
            phase: "confirm",
            sessionId: activeSessionId,
            deviceHint: deviceHint || auth_mobile_device_fallback(),
            ...(deviceCertRequest ? { deviceCertRequest } : {}),
            expiresAt: deadline,
            remainingSec: remainingSeconds(deadline),
            approving: false,
          }
        })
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
  const confirmCertReq = !previewState && state.phase === "confirm" ? state.deviceCertRequest : undefined
  const decide = useCallback(async (action: "approve" | "reject") => {
    const controller = abortRef.current
    if (!confirmSessionId || !controller || controller.signal.aborted) return
    if (action === "approve") updateCurrent((cur) => (cur.phase === "confirm" ? { ...cur, approving: true } : cur))
    try {
      const secretCtx = sessionSecretRef.current?.sessionId === confirmSessionId ? sessionSecretRef.current : null
      let res: Awaited<ReturnType<typeof decideMobileHandoff>>
      if (action === "approve" && confirmCertReq && secretCtx) {
        const mod = await loadQrDeviceCert()
        const wrapped = await mod.approveWithQrDeviceCert({
          qrToken: secretCtx.qrToken,
          qrSecret: secretCtx.qrSecret,
          devicePubKey: confirmCertReq.devicePubKey,
          deviceLabel: confirmCertReq.deviceLabel,
          reqMac: confirmCertReq.reqMac,
          isAborted: () => controller.signal.aborted,
          sendDecision: async (bundle) => {
            const signal = bundle ? undefined : controller.signal
            const r = await decideMobileHandoff(confirmSessionId, "approve", signal, bundle)
            return {
              ok: r.ok,
              approved: r.ok && r.data.status === "approved",
              status: r.ok ? 200 : r.status,
              code: r.ok ? undefined : r.code,
              res: r,
            }
          },
        })
        if (!wrapped || controller.signal.aborted) return
        res = wrapped.res
      } else {
        res = await decideMobileHandoff(confirmSessionId, action, controller.signal)
        if (controller.signal.aborted) return
      }
      updateCurrent(() => !res.ok
        ? { phase: "terminal", reason: res.code === "invalid_state" ? "expired" : "error", code: res.code }
        : res.data.status === "approved" ? { phase: "approved" } : { phase: "terminal", reason: "rejected" })
    } catch { /* Aborted by dialog close or unmount. */ }
  }, [confirmCertReq, confirmSessionId, updateCurrent])
  return { state, refresh, approve: () => { void decide("approve") }, reject: () => { void decide("reject") } }
}

export function useMobileCodeSignIn({ onAuthenticated, previewState, autoClaimQrToken, autoClaimQrSecret }: {
  onAuthenticated?: (redirectPath: string) => void
  previewState?: MobileClaimState
  autoClaimQrToken?: string | null
  autoClaimQrSecret?: string | null
} = {}) {
  const [state, setState] = useState<MobileClaimState>(previewState ?? { phase: "idle" })
  const onAuthRef = useRef(onAuthenticated)
  const claimSeqRef = useRef(0)
  const claimAbortRef = useRef<AbortController | null>(null)
  const pendingKeyIdRef = useRef<string | undefined>(undefined)
  const lastAutoClaimedRef = useRef<string | null>(null)
  const discardPending = useCallback(() => {
    const keyId = pendingKeyIdRef.current
    if (!keyId) return
    pendingKeyIdRef.current = undefined
    void loadQrDeviceCert().then((mod) => mod.discardPendingQrDeviceKey(keyId)).catch(() => {})
  }, [])
  useEffect(() => { onAuthRef.current = onAuthenticated }, [onAuthenticated])
  useEffect(() => () => {
    claimSeqRef.current += 1
    claimAbortRef.current?.abort()
    claimAbortRef.current = null
    lastAutoClaimedRef.current = null
    discardPending()
  }, [discardPending])
  const claim = useCallback(async (input: { code: string } | { qrToken: string; qrSecret?: string }) => {
    if (previewState) return
    const seq = ++claimSeqRef.current
    claimAbortRef.current?.abort()
    discardPending()
    const controller = new AbortController()
    claimAbortRef.current = controller
    setState({ phase: "submitting" })
    try {
      const certPrepPromise = "qrToken" in input && input.qrSecret
        ? loadQrDeviceCert()
            .then((mod) => mod.prepareForwardQrClaimCert(input.qrToken, input.qrSecret))
            .catch(() => null)
        : Promise.resolve(null)
      const [{ verifier, challenge }, certPrep] = await Promise.all([
        createMobileHandoffPkce(),
        certPrepPromise,
      ])
      if (seq !== claimSeqRef.current || controller.signal.aborted) {
        if (certPrep) {
          void loadQrDeviceCert().then((m) => m.discardPendingQrDeviceKey(certPrep.deviceKeyId)).catch(() => {})
        }
        return
      }
      let activeCertPrep = certPrep
      if (activeCertPrep) pendingKeyIdRef.current = activeCertPrep.deviceKeyId
      let res = await claimMobileHandoff(
        "code" in input
          ? { code: input.code, claimChallenge: challenge }
          : {
              qrToken: input.qrToken,
              claimChallenge: challenge,
              ...(activeCertPrep
                ? {
                    devicePubKey: activeCertPrep.devicePubKey,
                    deviceLabel: activeCertPrep.deviceLabel,
                    reqMac: activeCertPrep.reqMac,
                  }
                : {}),
            },
        controller.signal,
      )
      if (seq !== claimSeqRef.current || controller.signal.aborted) return
      if (
        "qrToken" in input
        && activeCertPrep
        && !res.ok
        && res.status === 400
        && res.code === "temporarily_unavailable"
      ) {
        discardPending()
        activeCertPrep = null
        res = await claimMobileHandoff({ qrToken: input.qrToken, claimChallenge: challenge }, controller.signal)
        if (seq !== claimSeqRef.current || controller.signal.aborted) return
      }
      if (!res.ok) {
        discardPending()
        const codeErr = res.code === "rate_limited"
          ? "rate_limited" : res.code === "invalid_or_expired" ? "invalid_code" : "generic"
        setState("code" in input
          ? { phase: "idle", error: codeErr }
          : { phase: "terminal", reason: res.code === "invalid_or_expired" ? "expired" : "error", code: res.code })
        return
      }
      setState({
        phase: "waiting",
        claimId: res.data.claimId,
        claimVerifier: verifier,
        expiresAt: res.data.expiresAt,
        ...("qrToken" in input && input.qrSecret && activeCertPrep
          ? {
              qrToken: input.qrToken,
              qrSecret: input.qrSecret,
              deviceKeyId: activeCertPrep.deviceKeyId,
              devicePubKey: activeCertPrep.devicePubKey,
            }
          : {}),
      })
    } catch {
      if (seq !== claimSeqRef.current || controller.signal.aborted) return
      discardPending()
      setState("code" in input ? { phase: "idle", error: "generic" } : { phase: "terminal", reason: "error" })
    } finally {
      if (claimAbortRef.current === controller) claimAbortRef.current = null
    }
  }, [discardPending, previewState])
  useEffect(() => {
    if (previewState || !autoClaimQrToken || lastAutoClaimedRef.current === autoClaimQrToken) return
    lastAutoClaimedRef.current = autoClaimQrToken
    void claim({ qrToken: autoClaimQrToken, ...(autoClaimQrSecret ? { qrSecret: autoClaimQrSecret } : {}) })
  }, [autoClaimQrSecret, autoClaimQrToken, claim, previewState])
  const waiting = !previewState && state.phase === "waiting" ? state : null
  useEffect(() => {
    if (!waiting) return
    const controller = new AbortController()
    const stopPoll = startSerializedQrPoll(controller.signal, async () => {
      if (Date.now() >= waiting.expiresAt) {
        discardPending()
        setState({ phase: "terminal", reason: "expired" })
        return false
      }
      const res = await exchangeMobileHandoff(waiting.claimId, waiting.claimVerifier, controller.signal)
      if (controller.signal.aborted) return false
      if (!res.ok) {
        discardPending()
        setState({ phase: "terminal", reason: "error", code: res.code })
        return false
      }
      if (res.data.status === "authenticated") {
        const bundle = res.data.deviceCertBundle
        const sessionUserId = res.data.userId
        if (waiting.deviceKeyId) {
          pendingKeyIdRef.current = undefined
          await loadQrDeviceCert()
            .then((mod) =>
              mod.persistQrDeviceCertBundle({
                bundle,
                sessionUserId,
                qrSecret: waiting.qrSecret,
                qrToken: waiting.qrToken,
                deviceKeyId: waiting.deviceKeyId,
                devicePubKey: waiting.devicePubKey,
              }),
            )
            .catch(() => {})
          if (controller.signal.aborted) return false
        }
        setState({ phase: "authenticated", redirectPath: res.data.redirectPath })
        onAuthRef.current?.(res.data.redirectPath)
        return false
      }
      if (res.data.status === "expired" || res.data.status === "rejected") {
        discardPending()
        setState({ phase: "terminal", reason: res.data.status })
        return false
      }
      return true
    })
    return () => {
      controller.abort()
      stopPoll()
    }
  }, [discardPending, waiting])
  return {
    state: previewState ?? state,
    submitCode: (code: string) => { void claim({ code }) },
    submitQrToken: (qrToken: string, qrSecret?: string) => {
      void claim({ qrToken, ...(qrSecret ? { qrSecret } : {}) })
    },
    reset: useCallback(() => {
      if (!previewState) {
        discardPending()
        setState({ phase: "idle" })
      }
    }, [discardPending, previewState]),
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
