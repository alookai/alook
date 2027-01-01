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
import { parseTauriCommandError } from "@/lib/community/native-error"
import { openExternalLink } from "@/lib/external-link"
import * as deviceAuth from "@/lib/owner-auth/device-auth"
import {
  OWNER_DEVICE_CERT_HINT_PREFIX,
  getActiveOwnerWsSender,
  getDesktopRole,
  hasAuthorizedDeviceCertHint,
  onOwnerAuthRequired,
  onOwnerSecurityChanged,
  onOwnerTrustedDevicesChanged,
  setDesktopRole,
  syncCrossTabDeviceCertHint,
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
const SILENT_RENEW_RETRY_COOLDOWN_MS = 5 * 60_000
const invQuery = () => ({ queryKey: communityKeys.ownerSecurityInventory() })

const makeRuntime = (viewerId: string | null | undefined) => ({
  req: null as RequesterState | null,
  activePair: null as ActivePairSession | null,
  timer: null as ReturnType<typeof setTimeout> | null,
  handle: null as deviceAuth.DeviceApprovalHandle | null,
  checkingRole: false,
  finishing: false,
  renewedFor: null as string | null,
  renewInFlight: false,
  renewRetryAfter: 0,
  lastCrlIssuedAt: null as number | null,
  crlRefreshing: false,
  switchedDesktopFor: null as string | null,
  lastAuthEvent: null as OwnerAuthRequiredEvent | null,
  viewerId,
})
type HostRuntime = ReturnType<typeof makeRuntime>

const makeRequesterState = (
  phase: inv.DeviceApprovalRequestPhase,
  mainComputerName: string,
  desktopSecondary: boolean,
  extra?: Partial<Pick<RequesterState, "codeError" | "submittingCode" | "failureReason">>,
): RequesterState => ({
  phase,
  mainComputerName,
  codeError: null,
  submittingCode: false,
  desktopSecondary,
  ...extra,
})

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

function syncDesktopRoleWs(role: "main_computer" | "secondary_desktop" | undefined): void {
  if (!role) return
  try { getActiveOwnerWsSender()?.({ type: "client.desktop_role", role }) } catch { /* best-effort */ }
}

function triggerSecondaryBotSync(viewerId: string): void {
  void safe(
    ownerSigner.syncSecondaryDesktopBotCertIfNeeded(viewerId),
    "skipped" as const,
    "owner_security.secondary_bot_sync",
    "sync_failed",
  )
}

function triggerSilentRenew(
  cur: HostRuntime,
  viewerId: string,
  send: ((frame: OwnerDeviceWsFrame) => void) | null | undefined,
) {
  if (!send || cur.renewedFor === viewerId || cur.renewInFlight || !hasAuthorizedDeviceCertHint(viewerId)) return
  if (Date.now() < cur.renewRetryAfter) return
  cur.renewInFlight = true
  void safe(
    deviceAuth.maybeSilentRenewCert((frame) => send(frame), { ownerUserId: viewerId }),
    null, "owner_security.silent_renew", "silent_renew_failed",
  ).then((res) => {
    if (cur.viewerId !== viewerId) return
    if (res?.status === "renewed") {
      cur.renewedFor = viewerId
      cur.renewRetryAfter = 0
    } else if (!res || res.reason === "not_due" || res.reason === "fresh") {
      cur.renewRetryAfter = Date.now() + SILENT_RENEW_RETRY_COOLDOWN_MS
    }
  }).finally(() => {
    if (cur.viewerId === viewerId) cur.renewInFlight = false
  })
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
  let renewed: Awaited<ReturnType<typeof ownerSigner.renewDeviceCertOnDesktop>> = null
  let revoked = false
  try {
    renewed = await ownerSigner.renewDeviceCertOnDesktop({
      currentCert: frame.currentCert, renewPopSig: frame.renewPopSig, iat: frame.iat, nonce: frame.nonce,
    })
  } catch (error) {
    const parsed = parseTauriCommandError(error)
    revoked = parsed.code === "device_revoked" || parsed.message.includes("[device_revoked]")
    const code = revoked ? "device_revoked" : "renew_failed"
    track("owner_security.silent_renew", "error", code, code)
  }
  if (!isLive()) return
  if (!renewed) return void abortPairing(frame.requestId, revoked ? "revoked" : "invalid", false)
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
  onlineAccount = true,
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
      const knownRole = desktop ? getDesktopRole(viewerId) : undefined
      if ((desktop && knownRole === "main_computer") || cur.req !== null) return
      if (cur.lastAuthEvent === event) return
      cur.lastAuthEvent = event
      void Promise.all([
        inv.fetchOwnerSecurityServer(qc, viewerId),
        safe(deviceAuth.isWebCryptoEd25519Supported(), true, "owner_security.approval_prompt", "webcrypto_failed"),
        desktop && knownRole === undefined
          ? safe(ownerSigner.getDesktopOwnerState(), null, "owner_security.approval_prompt", "state_failed")
          : Promise.resolve(null),
      ]).then(async ([server, ok, desktopState]) => {
        if (!isLive() || cur.req !== null || !server?.inventory?.rootKeyId) return
        if (desktop && knownRole === undefined) {
          const role = await inv.resolveDesktopViewerRole(desktopState, server.inventory)
          if (!isLive() || cur.req !== null) return
          if (role === "main_computer" || role === "secondary_desktop") setDesktopRole(viewerId, role)
          if (role !== "secondary_desktop") return
        }
        const main = server.inventory.primaryDeviceLabel?.trim() || getPrimaryLabel(qc, viewerId)
        track("owner_security.approval_prompt", undefined, event.kind)
        setRequester(makeRequesterState(ok ? "confirm" : "upgrade_needed", main, desktop))
      })
    }

    const syncFromSiblingTab = () => {
      if (!isLive()) return
      syncCrossTabDeviceCertHint(viewerId)
      deviceAuth.invalidateStoredDeviceAuthCache(viewerId)
      if (!hasAuthorizedDeviceCertHint(viewerId)) return
      void deviceAuth.getStoredDeviceAuth(viewerId).then((local) => {
        if (!isLive() || !deviceAuth.isStoredDeviceCertUnexpired(local)) return
        cur.handle?.cancel()
        cur.handle = null
        setRequester(null)
        void qc.invalidateQueries(invQuery())
      }).catch(() => {})
    }
    const onStorage = (ev: StorageEvent) => {
      if (ev.key === null || ev.key === `${OWNER_DEVICE_CERT_HINT_PREFIX}${viewerId}`) {
        syncFromSiblingTab()
      }
    }
    let bc: BroadcastChannel | null = null
    if (typeof window !== "undefined") window.addEventListener("storage", onStorage)
    if (typeof BroadcastChannel !== "undefined") {
      try {
        bc = new BroadcastChannel(deviceAuth.OWNER_DEVICE_AUTH_BROADCAST_CHANNEL)
        bc.onmessage = (ev: MessageEvent<{ type?: unknown; ownerUserId?: unknown }>) => {
          if (ev.data?.type === "cert_updated" && ev.data.ownerUserId === viewerId) {
            syncFromSiblingTab()
          }
        }
      } catch { bc = null }
    }

    const unsubs = [
      onOwnerAuthRequired(promptAuth),
      onOwnerSecurityChanged((event) => {
        if (!isLive()) return
        if (!event.protectionEnabled) {
          cur.handle?.cancel()
          cur.handle = null
          setRequester(null)
          return
        }
        if (ownerSigner.isDesktopOwnerAuthAvailable()) {
          cur.switchedDesktopFor = null
          setDesktopRole(viewerId, null)
          void inv.refreshDesktopPrimaryAndCrl(
            qc,
            isLive,
            (main) => {
              if (cur.switchedDesktopFor !== cur.viewerId && !cur.req) {
                setRequester(makeRequesterState("confirm", main, true))
              }
            },
            inv.syncDesktopInventorySnapshot,
            viewerId,
            { forceFresh: true },
          )
        }
      }),
      onOwnerTrustedDevicesChanged(() => {
        void safe(inv.syncDesktopInventorySnapshot(), null, "owner_security.inventory_sync", "sync_failed")
          .finally(() => { if (isLive()) void qc.invalidateQueries(invQuery()) })
      }),
      ownerSigner.subscribeOwnerDeviceFrames((frame) => {
        if (!ownerSigner.isDesktopOwnerAuthAvailable()) return
        if (frame.type === "owner_device:reject") {
          if (cur.activePair?.requestId === frame.requestId) {
            clearDesktopPairing(cur, true)
            if (isLive()) setDesktopPrompt(null)
          }
          return
        }
        if (frame.type === "owner_device:submit") {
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
          return
        }
        if (frame.kind === "renew") return void handleSilentRenewal(frame, qc, viewerId, isLive)
        if (cur.activePair || cur.finishing) return void abortPairing(frame.requestId, "denied", false)
        if (cur.checkingRole) {
          if (getDesktopRole(viewerId) === "main_computer") abortPairing(frame.requestId, "denied", false)
          return
        }
        cur.checkingRole = true
        void (async () => {
          const isMain = await isMainComputerForPairing(qc, viewerId, isLive)
          if (!isMain || !isLive()) return
          if (cur.activePair) return void abortPairing(frame.requestId, "denied", false)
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
    ]

    promptRef.current = promptAuth
    return () => {
      active = false
      promptRef.current = null
      if (typeof window !== "undefined") window.removeEventListener("storage", onStorage)
      bc?.close()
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
    if (!viewerId || !onlineAccount) return
    const cur = ref.current
    let active = true
    const isLive = () => active && cur.viewerId === viewerId
    const isDesktopMode = ownerSigner.isDesktopOwnerAuthAvailable()
    const check = () => {
      if (cur.crlRefreshing) return
      if (typeof navigator !== "undefined" && navigator.onLine === false) return
      if (isDesktopMode) {
        const isMain = getDesktopRole(viewerId) === "main_computer"
        if (
          isMain
          && cur.lastCrlIssuedAt !== null
          && Date.now() - cur.lastCrlIssuedAt < inv.OWNER_CRL_RENEW_THRESHOLD_MS
        ) {
          if (accessConnected) syncDesktopRoleWs("main_computer")
          return
        }
        cur.crlRefreshing = true
        void inv.refreshDesktopPrimaryAndCrl(
          qc,
          isLive,
          (main) => {
            if (cur.switchedDesktopFor !== cur.viewerId && !cur.req) {
              setRequester(makeRequesterState("confirm", main, true))
            }
          },
          inv.syncDesktopInventorySnapshot,
          viewerId,
          { forceFresh: !isMain },
        ).then((ts) => {
          const role = getDesktopRole(viewerId)
          if (ts !== null && role === "main_computer") cur.lastCrlIssuedAt = ts
          if (active && accessConnected) {
            syncDesktopRoleWs(role)
            if (role === "secondary_desktop") {
              triggerSilentRenew(cur, viewerId, getActiveOwnerWsSender())
              triggerSecondaryBotSync(viewerId)
            }
          }
        }).finally(() => { cur.crlRefreshing = false })
        return
      }
      cur.crlRefreshing = true
      void inv.checkLocalCertRevocation(qc, viewerId, isLive, { forceFresh: true })
        .then((revoked) => {
          if (!revoked && active && accessConnected) triggerSilentRenew(cur, viewerId, getActiveOwnerWsSender())
        })
        .finally(() => { cur.crlRefreshing = false })
    }
    check()
    const timer = isDesktopMode ? setInterval(check, CRL_CHECK_INTERVAL_MS) : null
    const onVis = () => { if (typeof document !== "undefined" && document.visibilityState === "visible") check() }
    if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVis)
    if (typeof window !== "undefined") window.addEventListener("online", check)
    return () => {
      active = false
      cur.crlRefreshing = false
      cur.renewedFor = null
      cur.renewRetryAfter = 0
      if (timer !== null) clearInterval(timer)
      if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVis)
      if (typeof window !== "undefined") window.removeEventListener("online", check)
    }
  }, [accessConnected, onlineAccount, qc, viewerId])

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
    setRequester(makeRequesterState("waiting", main, desktopSecondary))
    track("owner_security.approval_request", undefined, isRetry ? "retry" : "initial")
    const startViewer = ref.current.viewerId
    const isCurrent = () => ref.current.handle === handle && ref.current.viewerId === startViewer
    const handle = deviceAuth.requestDeviceApproval((frame) => send(frame), {
      deviceLabel: inv.detectDeviceLabel(),
      ownerUserId: startViewer ?? undefined,
      onChallenge: (info) => isCurrent() && setRequester((prev) => makeRequesterState(
        "enter_code",
        info.desktopLabel?.trim() || prev?.mainComputerName || main,
        prev?.desktopSecondary === true,
      )),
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
      onStatus: (status) => {
        if (!isCurrent() || status !== "desktop_offline") return
        setRequester(makeRequesterState("desktop_offline", main, desktopSecondary))
        track("owner_security.approval_complete", "error", "desktop_offline", "desktop_offline")
      },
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
        if (desktopSecondary && startViewer) triggerSecondaryBotSync(startViewer)
        return void qc.invalidateQueries(invQuery())
      }
      const isTooMany = msg.includes("too_many_attempts")
      const isTimeout = msg.includes("timed out") || msg.includes("(expired)") || msg.includes(": expired")
      if (isTooMany || isTimeout) {
        setRequester(makeRequesterState("code_failed", main, desktopSecondary, {
          failureReason: isTooMany ? "too_many_attempts" : "expired",
        }))
        track(
          "owner_security.approval_complete",
          isTimeout ? "timeout" : "error",
          undefined,
          isTooMany ? "too_many_attempts" : "timed_out",
        )
        return
      }
      setRequester(makeRequesterState("confirm", main, desktopSecondary))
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
      await inv.executeDesktopPrimarySetup(qc, {
        mode: "rebind",
        viewerId: startViewer,
        isLive: () => ref.current.viewerId === startViewer,
        surface: "device_approval",
        onCommitted: () => {
          ref.current.handle?.cancel()
          ref.current.handle = null
          ref.current.switchedDesktopFor = startViewer ?? null
          syncDesktopRoleWs("main_computer")
          setRequester(null)
        },
      })
    } catch {
      if (ref.current.viewerId !== startViewer) return
      track("owner_security.sign_out", "error", undefined, "sign_out_failed")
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
