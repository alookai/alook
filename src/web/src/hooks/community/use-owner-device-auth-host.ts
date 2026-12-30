"use client"

import { useEffect, useRef, useState } from "react"
import { useQueryClient, type QueryClient } from "@tanstack/react-query"
import * as m from "#paraglide/messages"
import {
  OWNER_ALL_DELEGATABLE_SCOPES,
  type OwnerDeviceWsFrame,
} from "@alook/shared/owner-auth"
import { toast } from "sonner"
import { trackAnalyticsEvent } from "@/lib/analytics-foundation"
import { signOut } from "@/lib/auth-client"
import { openExternalLink } from "@/lib/external-link"
import * as deviceAuth from "@/lib/owner-auth/device-auth"
import {
  getActiveOwnerWsSender,
  getDesktopRole,
  hasAuthorizedDeviceCertHint,
  onOwnerAuthRequired,
  type OwnerAuthRequiredEvent,
} from "@/lib/owner-auth/egress-stub"
import * as ownerSigner from "@/lib/owner-auth/owner-signer"
import { communityKeys } from "@/lib/query-keys"
import { useCommunityWsStore } from "@/stores/community/ws"
import * as inv from "./use-owner-security-inventory"

type PairReqFrame = Extract<OwnerDeviceWsFrame, { type: "owner_device:request" }>
type RejectReason = Extract<OwnerDeviceWsFrame, { type: "owner_device:reject" }>["reason"]

export type RequesterState = {
  phase: inv.DeviceApprovalRequestPhase
  mainComputerName: string
  codeError: string | null
  submittingCode: boolean
  desktopSecondary: boolean
  failureReason?: "too_many_attempts" | "expired" | null
}

export type DesktopPromptState = {
  requestId: string
  deviceLabel: string
  code: string
}

type ActivePairSession = {
  requestId: string
  deviceLabel: string
  ownerRootPubKey: string
  rootKeyId: string
}

const PAIR_PROMPT_TTL_MS = 180_000
const CRL_CHECK_INTERVAL_MS = 6 * 3_600_000
const invQuery = () => ({ queryKey: communityKeys.ownerSecurityInventory() })

const makeRuntime = (viewerId: string | null | undefined) => ({
  req: null as RequesterState | null,
  activePair: null as ActivePairSession | null,
  timer: null as ReturnType<typeof setTimeout> | null,
  handle: null as deviceAuth.DeviceApprovalHandle | null,
  checkingRole: false,
  finishing: false,
  renewedFor: null as string | null,
  lastCrlIssuedAt: null as number | null,
  crlRefreshing: false,
  switchedDesktopFor: null as string | null,
  lastAuthEvent: null as OwnerAuthRequiredEvent | null,
  viewerId,
})
type HostRuntime = ReturnType<typeof makeRuntime>

const getPrimaryLabel = (qc: QueryClient, viewerId?: string | null, fallback?: string): string =>
  fallback || inv.getCachedOwnerSecurityServer(qc, viewerId)?.inventory?.primaryDeviceLabel?.trim()
    || m.community_machines_device_default_computer()

const track = (
  name: string, outcome?: "ok" | "error" | "timeout" | "cancelled", target?: string, errorCode?: string,
) => trackAnalyticsEvent({
  kind: "interaction", name, surface: "device_approval", outcome, target, ...(errorCode ? { errorCode } : {}),
})

const safe = <T>(p: Promise<T>, fb: T, name: string, code: string): Promise<T> =>
  p.catch(() => {
    track(name, "error", code, code)
    return fb
  })

function abortPairing(
  requestId: string, reason?: RejectReason, cancelOnDesktop = true, attemptsLeft?: number,
): void {
  if (cancelOnDesktop) {
    void safe(
      ownerSigner.cancelDeviceChallengeOnDesktop(requestId),
      false, "owner_security.desktop_challenge", "cancel_failed",
    )
  }
  if (!reason) return
  try {
    ownerSigner.sendDeviceReject({
      requestId, reason, ...(attemptsLeft !== undefined ? { attemptsLeft } : {}),
    })
  } catch {
    track("owner_security.desktop_challenge", "error", "send_reject_failed", "send_reject_failed")
  }
}

function clearDesktopPairing(cur: HostRuntime, cancelOnDesktop = false, reason?: RejectReason) {
  const activeId = cur.activePair?.requestId ?? null
  clearTimeout(cur.timer ?? undefined)
  cur.timer = null
  cur.activePair = null
  if (activeId && (cancelOnDesktop || reason)) {
    abortPairing(activeId, reason, cancelOnDesktop)
  }
}

function triggerSilentRenew(
  cur: HostRuntime,
  viewerId: string,
  send: ((frame: OwnerDeviceWsFrame) => void) | null | undefined,
) {
  if (!send || cur.renewedFor === viewerId || !hasAuthorizedDeviceCertHint(viewerId)) return
  cur.renewedFor = viewerId
  void safe(
    deviceAuth.maybeSilentRenewCert((frame) => send(frame), { ownerUserId: viewerId }),
    null, "owner_security.silent_renew", "silent_renew_failed",
  )
}

async function handleSilentRenewal(
  frame: PairReqFrame, qc: QueryClient, viewerId: string, isLive: () => boolean,
) {
  const server = await inv.fetchOwnerSecurityServer(qc, viewerId)
  if (!isLive() || !server?.inventory?.rootKeyId) return
  const state = await safe(ownerSigner.getDesktopOwnerState(), null, "owner_security.silent_renew", "state_failed")
  if (!isLive() || !state || !frame.currentCert || state.rootKeyId !== frame.currentCert.issuerKeyId) return
  if (!frame.renewPopSig || frame.iat === undefined || !frame.nonce) {
    abortPairing(frame.requestId, "invalid", false)
    return
  }
  const renewed = await safe(
    ownerSigner.renewDeviceCertOnDesktop({
      currentCert: frame.currentCert, renewPopSig: frame.renewPopSig, iat: frame.iat, nonce: frame.nonce,
    }),
    null, "owner_security.silent_renew", "renew_failed",
  )
  if (!isLive()) return
  if (!renewed) return void abortPairing(frame.requestId, "revoked", false)
  ownerSigner.sendDeviceApprove({ requestId: frame.requestId, ownerRootPubKey: state.rootPubKey, ...renewed })
}

async function isMainComputerForPairing(
  qc: QueryClient, viewerId: string, isLive: () => boolean,
): Promise<boolean> {
  const server = await inv.fetchOwnerSecurityServer(qc, viewerId)
  if (!isLive() || !server?.inventory?.rootKeyId) return false
  const state = await safe(
    ownerSigner.getDesktopOwnerState(), null, "owner_security.desktop_challenge", "state_failed",
  )
  if (!state || !isLive()) return false
  return (await inv.resolveDesktopViewerRole(state, server.inventory)) === "main_computer"
}

export function useOwnerDeviceAuthHost(
  viewerId: string | null | undefined,
  initialAuthEvent?: OwnerAuthRequiredEvent | null,
) {
  const qc = useQueryClient()
  const accessConnected = useCommunityWsStore((s) => s.accessConnected)
  const canRequestApproval = accessConnected && Boolean(getActiveOwnerWsSender())
  const [requester, setRequesterState] = useState<RequesterState | null>(null)
  const [desktopPrompt, setDesktopPrompt] = useState<DesktopPromptState | null>(null)
  const [busyAction, setBusyAction] = useState<"sign_out" | "switch" | null>(null)
  const ref = useRef<HostRuntime>(makeRuntime(viewerId))
  const promptRef = useRef<((event: OwnerAuthRequiredEvent) => void) | null>(null)

  const setRequester = (next: RequesterState | null | ((prev: RequesterState | null) => RequesterState | null)) => {
    const req = typeof next === "function" ? next(ref.current.req) : next
    ref.current.req = req
    setRequesterState(req)
  }

  useEffect(() => {
    const cur = ref.current
    if (cur.viewerId !== viewerId) {
      clearDesktopPairing(cur, true, "cancelled")
      cur.handle?.cancel()
      Object.assign(cur, makeRuntime(viewerId))
      setRequesterState(null)
      setDesktopPrompt(null)
      setBusyAction(null)
    }
    if (!viewerId) return

    let active = true
    const isLive = () => active && cur.viewerId === viewerId
    const promptAuth = (event: OwnerAuthRequiredEvent) => {
      const desktop = ownerSigner.isDesktopOwnerAuthAvailable()
      if ((desktop && getDesktopRole(viewerId) !== "secondary_desktop") || cur.req !== null) return
      if (cur.lastAuthEvent === event) return
      cur.lastAuthEvent = event
      void Promise.all([
        inv.fetchOwnerSecurityServer(qc, viewerId),
        safe(deviceAuth.isWebCryptoEd25519Supported(), true, "owner_security.approval_prompt", "webcrypto_failed"),
      ]).then(([server, ok]) => {
        if (!isLive() || cur.req !== null || !server?.inventory?.rootKeyId) return
        const main = server.inventory.primaryDeviceLabel?.trim() || getPrimaryLabel(qc, viewerId)
        track("owner_security.approval_prompt", undefined, event.kind)
        setRequester({
          phase: ok ? "confirm" : "upgrade_needed",
          mainComputerName: main,
          codeError: null,
          submittingCode: false,
          desktopSecondary: desktop,
        })
      })
    }

    const unsubs = [
      onOwnerAuthRequired(promptAuth),
      ownerSigner.subscribeOwnerDeviceRequests((frame) => {
        if (!ownerSigner.isDesktopOwnerAuthAvailable()) return
        if (frame.kind === "renew") return void handleSilentRenewal(frame, qc, viewerId, isLive)
        if (cur.checkingRole || cur.activePair) return
        if (cur.finishing) return void abortPairing(frame.requestId, "denied", false)
        cur.checkingRole = true
        void (async () => {
          const isMain = await isMainComputerForPairing(qc, viewerId, isLive)
          if (!isMain || !isLive() || cur.activePair) return
          const res = await ownerSigner.startDevicePairingOnDesktop({
            requestId: frame.requestId,
            deviceLabel: frame.deviceLabel,
            requestedScopes: frame.requestedScopes ?? OWNER_ALL_DELEGATABLE_SCOPES,
            desktopLabel: inv.detectDeviceLabel(true),
          })
          if (!isLive() || cur.activePair) {
            if (res?.status === "started") abortPairing(frame.requestId, "cancelled", true)
            return
          }
          if (!res || res.status === "cancelled") {
            abortPairing(frame.requestId, "denied", false)
            track("owner_security.desktop_approve", "cancelled")
            return
          }
          const sent = ownerSigner.sendDeviceChallenge({
            requestId: res.requestId,
            ownerRootPubKey: res.ownerRootPubKey,
            rootKeyId: res.rootKeyId,
            pakeA: res.pakeA,
            desktopLabel: res.desktopLabel,
          })
          if (!sent) {
            abortPairing(res.requestId, "cancelled", true)
            return
          }
          cur.activePair = {
            requestId: res.requestId,
            deviceLabel: frame.deviceLabel,
            ownerRootPubKey: res.ownerRootPubKey,
            rootKeyId: res.rootKeyId,
          }
          cur.timer = setTimeout(() => {
            if (cur.activePair?.requestId === res.requestId) {
              clearDesktopPairing(cur, true, "expired")
              if (isLive()) setDesktopPrompt(null)
            }
          }, PAIR_PROMPT_TTL_MS)
          setDesktopPrompt({
            requestId: res.requestId,
            deviceLabel: frame.deviceLabel,
            code: res.code,
          })
        })().catch(() => {
          abortPairing(frame.requestId, "invalid", true)
          if (isLive()) {
            setDesktopPrompt(null)
            track("owner_security.desktop_approve", "error", undefined, "desktop_approval_failed")
            toast.error(m.community_machines_approve_err_desktop())
          }
        }).finally(() => { if (isLive()) cur.checkingRole = false })
      }),
      ownerSigner.subscribeOwnerDeviceSubmits((frame) => {
        const pair = cur.activePair
        if (!pair || pair.requestId !== frame.requestId || cur.finishing) return
        cur.finishing = true
        void ownerSigner.finishDevicePairingOnDesktop({
          requestId: frame.requestId,
          devicePubKey: frame.devicePubKey,
          deviceLabel: frame.deviceLabel || pair.deviceLabel,
          pakeB: frame.pakeB,
          confirmB: frame.confirmB,
        }).then((res) => {
          if (!isLive()) return void clearDesktopPairing(cur, true, "cancelled")
          if (!res) {
            clearDesktopPairing(cur, true, "invalid")
            setDesktopPrompt(null)
            toast.error(m.community_machines_approve_err_desktop())
            return
          }
          if (res.status === "wrong_code") {
            ownerSigner.sendDeviceReject({
              requestId: frame.requestId, reason: "wrong_code", attemptsLeft: res.attemptsLeft,
            })
            return
          }
          if (res.status === "too_many_attempts") {
            clearDesktopPairing(cur, false)
            setDesktopPrompt(null)
            ownerSigner.sendDeviceReject({
              requestId: frame.requestId, reason: "too_many_attempts", attemptsLeft: 0,
            })
            return
          }
          if (res.status !== "approved") return
          clearDesktopPairing(cur, false)
          setDesktopPrompt(null)
          ownerSigner.sendDeviceApprove({
            requestId: frame.requestId,
            ownerRootPubKey: pair.ownerRootPubKey,
            cert: res.cert,
            minRevocationRev: res.minRevocationRev,
            confirmA: res.confirmA,
          })
          track("owner_security.desktop_approve", "ok")
          toast.success(m.community_machines_approve_toast_ok())
          void safe(inv.syncDesktopInventorySnapshot(), null, "owner_security.inventory_sync", "sync_failed")
            .finally(() => { if (isLive()) void qc.invalidateQueries(invQuery()) })
        }).catch(() => {
          clearDesktopPairing(cur, true, "invalid")
          if (isLive()) {
            setDesktopPrompt(null)
            track("owner_security.desktop_approve", "error", undefined, "desktop_approval_failed")
            toast.error(m.community_machines_approve_err_desktop())
          }
        }).finally(() => { if (isLive()) cur.finishing = false })
      }),
      ownerSigner.subscribeOwnerDeviceRejects((frame) => {
        if (!ownerSigner.isDesktopOwnerAuthAvailable()) return
        if (cur.activePair?.requestId === frame.requestId) {
          clearDesktopPairing(cur, true)
          if (isLive()) setDesktopPrompt(null)
        }
      }),
    ]

    promptRef.current = promptAuth
    return () => {
      active = false
      promptRef.current = null
      unsubs.forEach((fn) => fn())
      cur.handle?.cancel()
      cur.handle = null
      clearDesktopPairing(cur, true, "cancelled")
      setDesktopPrompt(null)
      cur.checkingRole = false
      cur.finishing = false
      cur.lastAuthEvent = null
    }
  }, [qc, viewerId])

  useEffect(() => { if (initialAuthEvent) promptRef.current?.(initialAuthEvent) }, [initialAuthEvent, viewerId])

  useEffect(() => {
    if (!viewerId) return
    const cur = ref.current
    let active = true
    const isLive = () => active && cur.viewerId === viewerId
    if (ownerSigner.isDesktopOwnerAuthAvailable()) {
      const check = () => {
        if (cur.crlRefreshing) return
        const isMain = getDesktopRole(viewerId) === "main_computer"
        if (
          isMain
          && cur.lastCrlIssuedAt !== null
          && Date.now() - cur.lastCrlIssuedAt < inv.OWNER_CRL_RENEW_THRESHOLD_MS
        ) {
          return
        }
        cur.crlRefreshing = true
        void inv.refreshDesktopPrimaryAndCrl(
          qc,
          isLive,
          (main) => {
            if (cur.switchedDesktopFor !== cur.viewerId && !cur.req) {
              setRequester({
                phase: "confirm", mainComputerName: main,
                codeError: null, submittingCode: false, desktopSecondary: true,
              })
            }
          },
          inv.syncDesktopInventorySnapshot,
          viewerId,
          { forceFresh: !isMain },
        ).then((ts) => {
          if (ts !== null && getDesktopRole(viewerId) === "main_computer") {
            cur.lastCrlIssuedAt = ts
          }
          if (active && accessConnected && getDesktopRole(viewerId) === "secondary_desktop") {
            triggerSilentRenew(cur, viewerId, getActiveOwnerWsSender())
          }
        }).finally(() => { cur.crlRefreshing = false })
      }
      check()
      const timer = setInterval(check, CRL_CHECK_INTERVAL_MS)
      const onVis = () => { if (typeof document !== "undefined" && document.visibilityState === "visible") check() }
      if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVis)
      return () => {
        active = false
        cur.crlRefreshing = false
        cur.renewedFor = null
        clearInterval(timer)
        if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVis)
      }
    }
    const checkWebCert = () => {
      if (cur.crlRefreshing) return
      cur.crlRefreshing = true
      void inv.checkLocalCertRevocation(qc, viewerId, isLive, { forceFresh: true })
        .then((revoked) => {
          if (!revoked && active && accessConnected) {
            triggerSilentRenew(cur, viewerId, getActiveOwnerWsSender())
          }
        })
        .finally(() => { cur.crlRefreshing = false })
    }
    checkWebCert()
    const onVis = () => {
      if (typeof document !== "undefined" && document.visibilityState === "visible") checkWebCert()
    }
    if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVis)
    return () => {
      active = false
      cur.crlRefreshing = false
      cur.renewedFor = null
      if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVis)
    }
  }, [accessConnected, qc, viewerId])

  const handleDesktopCancel = () => {
    clearDesktopPairing(ref.current, true, "cancelled")
    setDesktopPrompt(null)
    track("owner_security.desktop_approve", "cancelled")
  }

  const startApprovalRequest = (isRetry = false) => {
    const send = accessConnected ? getActiveOwnerWsSender() : null
    if (!send) return
    ref.current.handle?.cancel()
    ref.current.handle = null
    const desktopSecondary = ref.current.req?.desktopSecondary === true
    const main = getPrimaryLabel(qc, ref.current.viewerId, ref.current.req?.mainComputerName)
    const markOffline = () => {
      setRequester({
        phase: "desktop_offline", mainComputerName: main,
        codeError: null, submittingCode: false, desktopSecondary,
      })
      track("owner_security.approval_complete", "error", "desktop_offline", "desktop_offline")
    }
    setRequester({
      phase: "waiting", mainComputerName: main,
      codeError: null, submittingCode: false, desktopSecondary,
    })
    track("owner_security.approval_request", undefined, isRetry ? "retry" : "initial")
    const startViewer = ref.current.viewerId
    const isCurrent = () => ref.current.handle === handle && ref.current.viewerId === startViewer
    const handle = deviceAuth.requestDeviceApproval((frame) => send(frame), {
      deviceLabel: inv.detectDeviceLabel(),
      ownerUserId: startViewer ?? undefined,
      onChallenge: (info) => isCurrent() && setRequester((prev) => ({
        phase: "enter_code",
        mainComputerName: info.desktopLabel?.trim() || prev?.mainComputerName || main,
        codeError: null,
        submittingCode: false,
        desktopSecondary: prev?.desktopSecondary === true,
      })),
      onWrongCode: (attemptsLeft) => isCurrent() && setRequester((prev) => (prev ? {
        ...prev,
        phase: "enter_code",
        codeError: attemptsLeft === 1
          ? m.community_machines_approve_err_wrong_code_one()
          : attemptsLeft > 1
            ? m.community_machines_approve_err_wrong_code_other({ count: attemptsLeft })
            : m.community_machines_approve_err_wrong_code(),
        submittingCode: false,
      } : prev)),
      onStatus: (status) => { if (isCurrent() && status === "desktop_offline") markOffline() },
    })
    ref.current.handle = handle
    const settle = (err?: unknown) => {
      if (!isCurrent()) return
      ref.current.handle = null
      const msg = err instanceof Error ? err.message : ""
      if (err && (msg.includes("desktop_offline") || msg.includes("cancelled"))) return
      if (!err) {
        setRequester(null)
        track("owner_security.approval_complete", "ok")
        toast.success(m.community_machines_approve_toast_ok())
        return void qc.invalidateQueries(invQuery())
      }
      const isTooMany = msg.includes("too_many_attempts")
      const isTimeout = msg.includes("timed out") || msg.includes("(expired)") || msg.includes(": expired")
      if (isTooMany || isTimeout) {
        setRequester({
          phase: "code_failed",
          mainComputerName: main,
          codeError: null,
          submittingCode: false,
          desktopSecondary,
          failureReason: isTooMany ? "too_many_attempts" : "expired",
        })
        track(
          "owner_security.approval_complete",
          isTimeout ? "timeout" : "error",
          undefined,
          isTooMany ? "too_many_attempts" : "timed_out",
        )
        return
      }
      setRequester({
        phase: "confirm", mainComputerName: main,
        codeError: null, submittingCode: false, desktopSecondary,
      })
      const code = msg.includes("rejected") ? "rejected" : "approval_failed"
      track("owner_security.approval_complete", "error", undefined, code)
      toast.error(
        code === "rejected"
          ? m.community_machines_approve_err_declined()
          : m.community_machines_approve_err_failed(),
      )
    }
    void handle.promise.then(() => settle(), settle)
  }

  const submitPairingCode = (code: string) => {
    const handle = ref.current.handle
    if (!handle || ref.current.req?.submittingCode) return
    setRequester((prev) => (prev ? { ...prev, submittingCode: true, codeError: null } : prev))
    void handle.submitCode(code).catch(() => {
      if (ref.current.handle !== handle) return
      setRequester((prev) => (prev ? {
        ...prev,
        submittingCode: false,
        codeError: m.community_machines_approve_err_wrong_code(),
      } : prev))
    })
  }

  const runBusyAction = async (kind: "sign_out" | "switch") => {
    if (busyAction || (kind === "switch" && !ownerSigner.isDesktopOwnerAuthAvailable())) return
    const startViewer = ref.current.viewerId
    setBusyAction(kind)
    try {
      if (kind === "sign_out") {
        ref.current.handle?.cancel()
        ref.current.handle = null
        track("owner_security.sign_out", "ok")
        await signOut()
        return
      }
      const outcome = await inv.performDesktopPrimarySetup({
        mode: "rebind",
        viewerId: startViewer,
        isLive: () => ref.current.viewerId === startViewer,
        syncSnapshot: inv.syncDesktopInventorySnapshot,
      })
      if (outcome === "aborted") return
      track("owner_security.switch_primary", outcome === "ok_sync_pending" ? "ok" : outcome)
      if (outcome === "ok" || outcome === "ok_sync_pending") {
        ref.current.handle?.cancel()
        ref.current.handle = null
        ref.current.switchedDesktopFor = startViewer ?? null
        setRequester(null)
        if (outcome === "ok_sync_pending") {
          toast.warning(m.community_machines_trusted_switch_sync_pending())
        } else {
          toast.success(m.community_machines_trusted_switch_ok())
        }
        void qc.invalidateQueries(invQuery())
        void qc.invalidateQueries({ queryKey: communityKeys.machines(), exact: true })
      }
    } catch {
      if (ref.current.viewerId !== startViewer) return
      track(
        kind === "sign_out" ? "owner_security.sign_out" : "owner_security.switch_primary",
        "error", undefined, kind === "sign_out" ? "sign_out_failed" : "switch_failed",
      )
      if (kind === "switch") toast.error(m.community_machines_trusted_switch_err())
    } finally {
      if (ref.current.viewerId === startViewer) setBusyAction(null)
    }
  }

  return {
    requester,
    desktopPrompt,
    canRequestApproval,
    signingOut: busyAction === "sign_out",
    switchingComputer: busyAction === "switch",
    startApprovalRequest,
    submitPairingCode,
    handleDesktopCancel,
    handleSignOut: () => { void runBusyAction("sign_out") },
    handleSwitchToThisComputer: requester?.desktopSecondary ? () => { void runBusyAction("switch") } : undefined,
    handleUpdateApp: () => { void openExternalLink("/download") },
  }
}
