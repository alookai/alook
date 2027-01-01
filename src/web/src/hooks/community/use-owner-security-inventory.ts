"use client"

import { useEffect, useRef, useState, useSyncExternalStore } from "react"
import { CancelledError, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query"
import * as m from "#paraglide/messages"
import { isDesktop, isTauri } from "@alook/shared/mode"
import type { OwnerRevocationList, OwnerSecurityInventory } from "@alook/shared/owner-auth"
import { toast } from "sonner"
import { trackAnalyticsEvent } from "@/lib/analytics-foundation"
import { webInternalTransport } from "@/lib/alook-sdk"
import { isAbortError } from "@/lib/errors"
import {
  emitOwnerAuthRequired,
  getAccountProtectionEnabled,
  getActiveOwnerUserId,
  setAccountProtectionEnabled,
  setDesktopRole,
  setDeviceCertHint,
  subscribeAccountProtection,
} from "@/lib/owner-auth/egress-stub"
import type { StoredDeviceAuthSummary } from "@/lib/owner-auth/device-auth"
import type { DesktopOwnerStateSnapshot } from "@/lib/owner-auth/owner-signer"
import { communityKeys } from "@/lib/query-keys"
import { timeAgo } from "@/lib/time"
import { ownerSecurityServerQueryOptions } from "./use-owner-auth-host-gate"

export type DeviceKind = "phone" | "browser" | "computer"
export type DeviceApprovalRequestPhase =
  | "confirm"
  | "waiting"
  | "enter_code"
  | "code_failed"
  | "desktop_offline"
  | "upgrade_needed"
export type TrustedDevicesViewerRole = "main_computer" | "secondary_desktop" | "mobile_or_web"

export type TrustedDeviceItem = {
  readonly deviceKeyId: string
  readonly deviceLabel: string
  readonly kind: DeviceKind
  readonly lastUsedLabel: string
  readonly current?: boolean
  readonly needsUpdate?: boolean
}

export type OwnerSecurityInventoryResponse = {
  readonly inventory: OwnerSecurityInventory
  readonly revocationList: OwnerRevocationList | null
}

export const OWNER_CRL_RENEW_THRESHOLD_MS = 3.5 * 86_400_000
const loadOwnerSigner = () => import("@/lib/owner-auth/owner-signer")
const loadDeviceAuth = () => import("@/lib/owner-auth/device-auth")

const ownerSecurityServerQueryKey = (viewerId?: string | null) =>
  ownerSecurityServerQueryOptions(viewerId?.trim() || getActiveOwnerUserId() || "").queryKey

async function isLocalCertRevokedOrMismatched(
  local: StoredDeviceAuthSummary | null,
  server: OwnerSecurityInventoryResponse | null | undefined,
): Promise<boolean> {
  if (!local?.cert || !local.ownerRootPubKey || !server?.inventory) return false
  if (server.inventory.rootPubKey && local.ownerRootPubKey !== server.inventory.rootPubKey) return true
  const crl = server.revocationList
  if (!crl || !crl.revokedKeyIds.includes(local.deviceKeyId)) return false
  const { verifyOwnerRevocationListSignature } = await import("@alook/shared/owner-auth")
  return verifyOwnerRevocationListSignature(crl, local.ownerRootPubKey).catch(() => false)
}

async function validateOrClearLocalCert(
  local: StoredDeviceAuthSummary | null,
  server: OwnerSecurityInventoryResponse | null | undefined,
  ownerKey: string | null | undefined,
  isLive: () => boolean,
  deviceAuthMod: Awaited<ReturnType<typeof loadDeviceAuth>>,
): Promise<boolean> {
  if (!local?.cert) return false
  const revokedOrMismatch = await isLocalCertRevokedOrMismatched(local, server)
  if (!isLive()) return false
  if (!revokedOrMismatch && deviceAuthMod.isStoredDeviceCertUnexpired(local)) return true
  await deviceAuthMod.clearStoredDeviceCert(ownerKey ?? local.ownerUserId).catch(() => {})
  return false
}

const ids = (list: ReadonlyArray<{ deviceKeyId: string }>) =>
  list.map((d) => d.deviceKeyId).sort().join()

function trackInventoryError(target: string, errorCode: string) {
  trackAnalyticsEvent({
    kind: "interaction",
    name: "owner_security.inventory_error",
    surface: "privacy",
    outcome: "error",
    target,
    errorCode,
  })
}

export function getCachedOwnerSecurityServer(
  qc: QueryClient,
  viewerId?: string | null,
): OwnerSecurityInventoryResponse | undefined {
  return qc.getQueryData<OwnerSecurityInventoryResponse>(ownerSecurityServerQueryKey(viewerId))
    ?? qc.getQueryData<{ server?: OwnerSecurityInventoryResponse }>(
      communityKeys.ownerSecurityInventory(),
    )?.server
}

export async function fetchOwnerSecurityServer(
  qc: QueryClient,
  viewerId?: string | null,
  opts?: { forceFresh?: boolean },
): Promise<OwnerSecurityInventoryResponse | null | undefined> {
  const effectiveId = viewerId?.trim() || getActiveOwnerUserId() || ""
  return qc.query<OwnerSecurityInventoryResponse>({
    ...ownerSecurityServerQueryOptions<OwnerSecurityInventoryResponse>(effectiveId),
    ...(opts?.forceFresh ? { staleTime: 0 } : {}),
  }).then((res) => {
    setAccountProtectionEnabled(viewerId, Boolean(res?.inventory?.rootKeyId))
    return res
  }).catch((err) => {
    const isCancel = isAbortError(err) || err instanceof CancelledError
    const isOffline = typeof navigator !== "undefined" && navigator.onLine === false
    if (!isCancel && !isOffline) {
      trackInventoryError("fetch_inventory", "inventory_fetch_failed")
    }
    return undefined
  })
}

export type VerifiedOwnerRoot = {
  readonly rootKeyId: string
  readonly rootPubKey: string
}

/**
 * Resolves the current account's owner root key pair ONLY when server inventory
 * matches a locally pinned root (Main Computer Keychain or paired device cert in IDB).
 * Prevents a compromised cloud server from injecting a forged rootPubKey into CLI commands.
 */
export async function resolveVerifiedOwnerRoot(
  qc: QueryClient,
  viewerId?: string | null,
): Promise<VerifiedOwnerRoot | null> {
  const effectiveViewerId = viewerId?.trim() || getActiveOwnerUserId() || null
  if (!effectiveViewerId) return null
  const server = await fetchOwnerSecurityServer(qc, effectiveViewerId)
  const rootKeyId = server?.inventory?.rootKeyId?.trim() || null
  const rootPubKey = server?.inventory?.rootPubKey?.trim() || null
  if (!rootKeyId || !rootPubKey) return null
  const [signerMod, deviceMod] = await Promise.all([loadOwnerSigner(), loadDeviceAuth()])
  const [desktopState, stored] = await Promise.all([
    signerMod.isDesktopOwnerAuthAvailable() ? signerMod.getDesktopOwnerState().catch(() => null) : null,
    deviceMod.getStoredDeviceAuth(effectiveViewerId).catch(() => null),
  ])
  const desktopVerified = desktopState?.isPrimary === true
    && desktopState.ownerUserId === effectiveViewerId
    && desktopState.rootKeyId === rootKeyId
    && desktopState.rootPubKey === rootPubKey
  const idbVerified = stored?.ownerUserId === effectiveViewerId
    && deviceMod.isStoredDeviceCertUnexpired(stored)
    && stored.cert?.issuerKeyId === rootKeyId
    && stored.ownerRootPubKey === rootPubKey
  return desktopVerified || idbVerified ? { rootKeyId, rootPubKey } : null
}

export function useVerifiedOwnerRoot(viewerId: string | null | undefined, enabled: boolean): VerifiedOwnerRoot | null {
  const qc = useQueryClient()
  const protectionEnabled = useSyncExternalStore(
    subscribeAccountProtection,
    () => getAccountProtectionEnabled(viewerId) === true,
    () => false,
  )
  const q = useQuery({
    queryKey: [...communityKeys.ownerSecurityInventory(), "verified-root", viewerId?.trim() || ""],
    queryFn: () => resolveVerifiedOwnerRoot(qc, viewerId),
    enabled: enabled && protectionEnabled,
    staleTime: 60_000,
    retry: false,
  })
  return enabled && protectionEnabled ? (q.data ?? null) : null
}

export async function checkLocalCertRevocation(
  qc: QueryClient,
  viewerId: string | null | undefined,
  isLive: () => boolean,
  opts?: { forceFresh?: boolean },
): Promise<boolean> {
  const deviceAuthMod = await loadDeviceAuth()
  const local = await deviceAuthMod.getStoredDeviceAuth(viewerId ?? undefined).catch(() => null)
  if (!isLive() || !local?.cert) return false
  const server = await fetchOwnerSecurityServer(qc, viewerId, opts)
  if (!isLive() || !server?.inventory?.rootKeyId) return false
  const valid = await validateOrClearLocalCert(local, server, viewerId, isLive, deviceAuthMod)
  if (valid || !isLive()) return false
  emitOwnerAuthRequired({
    kind: "control", scope: "owner:inventory", pathname: "/c/me/privacy?tab=devices",
  })
  return true
}

export function useRefocusOnError<T extends HTMLElement>(shouldFocus: boolean) {
  const ref = useRef<T | null>(null)
  useEffect(() => {
    if (shouldFocus) ref.current?.focus()
  }, [shouldFocus])
  return ref
}

export function inferTrustedDeviceKind(label: string): DeviceKind {
  if (/(iphone|android|phone|mobile|pixel|galaxy)/i.test(label)) return "phone"
  const looksComputer = /(macbook|imac|desktop|linux|windows|pc|computer|laptop)/i.test(label)
  const looksBrowser = /(chrome|safari|firefox|edge|arc|brave)/i.test(label)
  return looksComputer && !looksBrowser ? "computer" : "browser"
}

export function detectDeviceLabel(desktopOnly = false): string {
  const ua = typeof navigator === "undefined" ? "" : navigator.userAgent || ""
  if (desktopOnly) {
    if (/Mac/.test(ua)) return "Mac"
    if (/Win/.test(ua)) return m.community_machines_device_default_windows()
    if (/Linux/.test(ua)) return "Linux"
    return m.community_machines_device_default_main()
  }
  const browser = /Edg\//.test(ua)
    ? "Edge"
    : /Firefox\//.test(ua)
      ? "Firefox"
      : /Chrome\//.test(ua)
        ? "Chrome"
        : /Safari\//.test(ua)
          ? "Safari"
          : "Alook"
  const os = ua
    .match(/iPhone|iPad|Android|Macintosh|Mac OS|Windows|Linux/)?.[0]
    ?.replace(/Macintosh|Mac OS/, "Mac")
  if (!ua) return m.community_machines_trusted_badge_this()
  return os ? m.community_machines_device_browser_on_os({ browser, os }) : browser
}

/**
 * Single-primary desktop role check: an established Primary Desktop NEVER demotes itself
 * to an untrusted server key.
 */
export async function resolveDesktopViewerRole(
  state: DesktopOwnerStateSnapshot | null,
  inv?: OwnerSecurityInventory | null,
): Promise<TrustedDevicesViewerRole> {
  if (!state) return "secondary_desktop"
  if (state.isPrimary === true) return "main_computer"
  if (
    inv?.rootKeyId
    && inv.rootPubKey
    && inv.ownerAuth
    && inv.rootKeyId !== state.rootKeyId
    && inv.ownerAuth.keyId === inv.rootKeyId
  ) {
    const { verifyOwnerSecurityInventoryProof } = await import("@alook/shared/owner-auth")
    const valid = await verifyOwnerSecurityInventoryProof({
      inventory: inv,
      ownerAuth: inv.ownerAuth,
      expectedRootPubKey: inv.rootPubKey,
      expectedOwnerUserId: state.ownerUserId,
      skipTtlCheck: true,
    }).catch(() => false)
    if (valid) return "secondary_desktop"
  }
  return "main_computer"
}

function needsDesktopInventoryRefresh(
  desktopState: DesktopOwnerStateSnapshot,
  server: OwnerSecurityInventoryResponse,
): boolean {
  const inv = server.inventory
  const srvIssued = server.revocationList?.issuedAt ?? 0
  if (!inv.rootKeyId || !server.revocationList) return true
  if (Date.now() - srvIssued >= OWNER_CRL_RENEW_THRESHOLD_MS) return true
  if (desktopState.revocationRev > (inv.revocationRev ?? 0)) return true
  if (desktopState.revocationList.issuedAt > srvIssued) return true
  return ids(desktopState.trustedDevices) !== ids(inv.trustedDevices)
}

export async function syncDesktopInventorySnapshot(
  primaryLabel = detectDeviceLabel(true),
  preloadedState?: DesktopOwnerStateSnapshot | null,
  opts?: { replaceRoot?: boolean },
): Promise<number | null> {
  const ownerSigner = await loadOwnerSigner()
  if (!ownerSigner.isDesktopOwnerAuthAvailable()) return null
  const state = preloadedState?.signedInventory
    ? preloadedState
    : await ownerSigner.getDesktopOwnerState(primaryLabel).catch(() => {
      trackInventoryError("desktop_state", "desktop_state_failed")
      return null
    })
  if (!state?.signedInventory) return null
  const trustedDevices = state.trustedDevices.map((d) => ({
    deviceKeyId: d.deviceKeyId,
    deviceLabel: d.deviceLabel,
    approvedAt: d.approvedAt,
    lastActiveAt: d.lastActiveAt,
    expiresAt: d.expiresAt,
    allowedScopes: d.allowedScopes,
  }))
  await webInternalTransport.putOwnerSecurityInventory({
    rootPubKey: state.rootPubKey,
    rootKeyId: state.rootKeyId,
    primaryDeviceLabel: primaryLabel,
    revocationRev: state.revocationRev,
    trustedDevices,
    revocationList: state.revocationList,
    ownerAuth: state.signedInventory,
    ...(opts?.replaceRoot ? { replaceRoot: true } : {}),
  })
  return state.revocationList.issuedAt
}

async function performDesktopPrimarySetup(opts: {
  mode: "enable" | "rebind"
  viewerId?: string | null
  isLive: () => boolean
  syncSnapshot?: typeof syncDesktopInventorySnapshot
}): Promise<"ok" | "ok_sync_pending" | "cancelled" | "aborted"> {
  const ownerSigner = await loadOwnerSigner()
  if (!ownerSigner.isDesktopOwnerAuthAvailable()) throw new Error("unavailable")
  const primaryName = detectDeviceLabel(true)
  const prep = await ownerSigner.prepareDesktopPrimarySetup(opts.mode, primaryName)
  if (!opts.isLive()) return "aborted"
  if (!prep) throw new Error("unavailable")
  if (prep.status === "cancelled") return "cancelled"
  if (!prep.state?.signedInventory) throw new Error("desktop_state_failed")
  const syncFn = opts.syncSnapshot ?? syncDesktopInventorySnapshot
  const synced = await syncFn(
    primaryName,
    prep.state,
    opts.mode === "rebind" ? { replaceRoot: true } : undefined,
  )
  if (!opts.isLive()) return "aborted"
  if (synced === null) throw new Error("inventory_sync_failed")
  const commit = await ownerSigner.commitPrimaryOnDesktop(
    ownerSigner.resolveCurrentOwnerHandle?.(prep.state.ownerUserId),
  )
  if (!opts.isLive()) return "aborted"
  const ownerKey = opts.viewerId ?? prep.state.ownerUserId
  setAccountProtectionEnabled(ownerKey, true)
  setDesktopRole(ownerKey, "main_computer")
  return commit?.daemonSynced === false ? "ok_sync_pending" : "ok"
}

export async function executeDesktopPrimarySetup(
  qc: QueryClient,
  opts: {
    mode: "enable" | "rebind"
    viewerId?: string | null
    isLive: () => boolean
    surface: "privacy" | "device_approval"
    onCommitted?: () => void
  },
): Promise<void> {
  const isEnable = opts.mode === "enable"
  const name = isEnable ? "owner_security.enable_protection" : "owner_security.switch_primary"
  try {
    const outcome = await performDesktopPrimarySetup({
      mode: opts.mode,
      viewerId: opts.viewerId,
      isLive: opts.isLive,
    })
    if (outcome === "aborted") return
    trackAnalyticsEvent({
      kind: "interaction",
      name,
      surface: opts.surface,
      outcome: outcome === "ok_sync_pending" ? "ok" : outcome,
    })
    if (outcome === "cancelled") return
    opts.onCommitted?.()
    if (outcome === "ok_sync_pending") {
      toast.warning(m.community_machines_trusted_switch_sync_pending())
    } else {
      toast.success(
        isEnable ? m.community_machines_trusted_enable_ok() : m.community_machines_trusted_switch_ok(),
      )
    }
    void qc.invalidateQueries({ queryKey: communityKeys.ownerSecurityInventory() })
    void qc.invalidateQueries({ queryKey: communityKeys.machines(), exact: true })
  } catch (err) {
    if (!opts.isLive()) return
    const errorCode = err instanceof Error && err.message === "unavailable"
      ? "unavailable"
      : isEnable
        ? "enable_failed"
        : "switch_failed"
    trackAnalyticsEvent({
      kind: "interaction",
      name,
      surface: opts.surface,
      outcome: "error",
      errorCode,
    })
    toast.error(isEnable ? m.community_machines_trusted_enable_err() : m.community_machines_trusted_switch_err())
    if (isEnable) {
      // ARCH-P2-1: Refresh inventory so a Desktop #2 403 race updates out of the stale off-state card.
      void qc.invalidateQueries({ queryKey: communityKeys.ownerSecurityInventory() })
    }
  }
}

export async function refreshDesktopPrimaryAndCrl(
  qc: QueryClient,
  isLive: () => boolean,
  onSecondary: (mainName: string) => void,
  syncSnapshot = syncDesktopInventorySnapshot,
  viewerId?: string | null,
  opts?: { forceFresh?: boolean },
): Promise<number | null> {
  const ownerSigner = await loadOwnerSigner()
  if (!ownerSigner.isDesktopOwnerAuthAvailable()) return null
  const server = await fetchOwnerSecurityServer(qc, viewerId, opts)
  if (!isLive() || !server) return null
  // Explicit opt-in: never touch Keychain, local daemon, or PUT /inventory when protection is off.
  if (!server.inventory.rootKeyId) return null
  const primaryLabel = server.inventory.primaryDeviceLabel?.trim() || detectDeviceLabel(true)
  const state = await ownerSigner.getDesktopOwnerState(primaryLabel).catch(() => {
    trackInventoryError("crl_refresh", "state_failed")
    return null
  })
  if (!isLive()) return null
  const role = await resolveDesktopViewerRole(state, server.inventory)
  if (role === "secondary_desktop") {
    setDesktopRole(viewerId ?? state?.ownerUserId, "secondary_desktop")
    // Paired secondary Desktop with a valid, non-expired IDB cert issued by the Main Computer
    // MUST stay unlocked across reloads and sign via IDB cert (Claudette P0-2).
    const deviceAuthMod = await loadDeviceAuth()
    const local = await deviceAuthMod.getStoredDeviceAuth(viewerId ?? undefined).catch(() => null)
    if (!isLive()) return null
    if (await validateOrClearLocalCert(local, server, viewerId, isLive, deviceAuthMod)) {
      setDeviceCertHint(viewerId ?? local?.ownerUserId, true)
      return server.revocationList?.issuedAt ?? null
    }
    if (isLive()) {
      onSecondary(server.inventory.primaryDeviceLabel?.trim() || m.community_machines_device_default_computer())
    }
    return null
  }
  if (!isLive() || !state) return null
  setDesktopRole(viewerId ?? state.ownerUserId, "main_computer")
  // Periodically renew the 14-day local `bot:message` machine cert at the 7-day window.
  void ownerSigner
    .bootstrapLocalDaemonOwnerTrust?.(ownerSigner.resolveCurrentOwnerHandle?.(state.ownerUserId))
    .catch(() => {})
  if (!needsDesktopInventoryRefresh(state, server)) {
    return server.revocationList?.issuedAt ?? state.revocationList.issuedAt
  }
  const syncedAt = await syncSnapshot(primaryLabel, state).catch(() => {
    trackInventoryError("crl_refresh", "crl_sync_failed")
    return null
  })
  if (syncedAt !== null && isLive()) {
    void qc.invalidateQueries({ queryKey: communityKeys.ownerSecurityInventory() })
  }
  return syncedAt
}

async function fetchOwnerSecurity(qc: QueryClient, viewerId?: string | null, signal?: AbortSignal) {
  const ownerSigner = await loadOwnerSigner()
  const desktop = ownerSigner.isDesktopOwnerAuthAvailable()
  const server = await fetchOwnerSecurityServer(qc, viewerId)
  if (!server) throw new Error("inventory_fetch_failed")
  if (signal?.aborted) throw new DOMException("Aborted", "AbortError")
  const inv = server.inventory
  const protectionEnabled = Boolean(inv?.rootKeyId)
  if (!protectionEnabled) {
    setAccountProtectionEnabled(viewerId, false)
    return {
      server,
      protectionEnabled: false,
      viewerRole: (desktop ? "main_computer" : "mobile_or_web") as TrustedDevicesViewerRole,
      desktopState: null as DesktopOwnerStateSnapshot | null,
      inventoryUnverified: false,
      localKeyId: null as string | null,
      localVerified: false,
    }
  }

  const deviceAuthMod = await loadDeviceAuth()
  const [desktopState, local] = await Promise.all([
    desktop
      ? ownerSigner.getDesktopOwnerState().catch(() => {
        trackInventoryError("desktop_state", "desktop_state_failed")
        return null
      })
      : null,
    deviceAuthMod.getStoredDeviceAuth(viewerId ?? undefined).catch(() => {
      trackInventoryError("stored_device", "stored_device_failed")
      return null
    }),
  ])
  if (signal?.aborted) throw new DOMException("Aborted", "AbortError")
  const viewerRole: TrustedDevicesViewerRole = desktop
    ? await resolveDesktopViewerRole(desktopState, inv)
    : "mobile_or_web"
  const ownerKey = viewerId ?? desktopState?.ownerUserId ?? local?.ownerUserId
  setAccountProtectionEnabled(ownerKey, true)
  if (desktop && (viewerRole === "main_computer" || viewerRole === "secondary_desktop")) {
    setDesktopRole(ownerKey, viewerRole)
  }

  if (viewerRole === "main_computer" && desktopState && server && needsDesktopInventoryRefresh(desktopState, server)) {
    void syncDesktopInventorySnapshot(inv?.primaryDeviceLabel?.trim() || undefined).catch(() => {
      trackInventoryError("inventory_sync", "inventory_sync_failed")
    })
  }

  let inventoryUnverified = Boolean(
    desktop && desktopState?.isPrimary && inv?.rootKeyId && inv.rootKeyId !== desktopState.rootKeyId,
  )
  const localCertUnexpired = await validateOrClearLocalCert(
    local, server, ownerKey, () => !signal?.aborted, deviceAuthMod,
  )
  if (!desktop && localCertUnexpired && local?.ownerRootPubKey && inv) {
    const ownerUserId = local.ownerUserId ?? local.cert?.ownerUserId ?? ""
    const envMinRev = inv.ownerAuth?.minRevocationRev ?? 0
    if (!inv.ownerAuth || !ownerUserId || envMinRev < local.minRevocationRev) {
      inventoryUnverified = true
    } else {
      const { verifyOwnerSecurityInventoryProof } = await import("@alook/shared/owner-auth")
      const verified = await verifyOwnerSecurityInventoryProof({
        inventory: inv,
        ownerAuth: inv.ownerAuth,
        expectedRootPubKey: local.ownerRootPubKey,
        expectedOwnerUserId: ownerUserId,
        skipTtlCheck: true,
      }).catch(() => false)
      inventoryUnverified = !verified
    }
  }

  const localVerified = localCertUnexpired
  if ((!desktop || viewerRole === "secondary_desktop") && inv?.rootKeyId && !localVerified && !signal?.aborted) {
    emitOwnerAuthRequired({
      kind: "control", scope: "owner:inventory", pathname: "/c/me/privacy?tab=devices",
    })
  }

  return {
    server,
    protectionEnabled: true,
    viewerRole,
    desktopState,
    inventoryUnverified,
    localKeyId: localVerified ? (local?.deviceKeyId ?? null) : null,
    localVerified,
  }
}

export function useOwnerSecurityInventory({
  enabled,
  viewerId,
}: {
  enabled: boolean
  viewerId?: string | null
}) {
  const qc = useQueryClient()
  const [busy, setBusy] = useState<"enable" | "remove" | "switch" | null>(null)
  const viewerRef = useRef(viewerId)
  useEffect(() => {
    if (viewerRef.current !== viewerId) setBusy(null)
    viewerRef.current = viewerId
  }, [viewerId])

  const q = useQuery({
    queryKey: [...communityKeys.ownerSecurityInventory(), viewerId?.trim() || ""],
    queryFn: ({ signal }) => fetchOwnerSecurity(qc, viewerId, signal),
    enabled,
    staleTime: 60_000,
    retry: 1,
  })

  const d = q.data
  const unverified = Boolean(d?.inventoryUnverified)
  const viewerRole: TrustedDevicesViewerRole =
    d?.viewerRole ?? (isTauri() && isDesktop() ? "main_computer" : "mobile_or_web")
  const primaryLabel = unverified
    ? m.community_machines_device_default_computer()
    : d?.server?.inventory?.primaryDeviceLabel?.trim()
      || (viewerRole === "main_computer"
        ? detectDeviceLabel(true)
        : m.community_machines_device_default_computer())

  const rawDevices = !d || unverified
    ? []
    : viewerRole === "main_computer" && d.desktopState
      ? d.desktopState.trustedDevices
      : (d.server?.inventory?.trustedDevices ?? [])

  const trustedDevices: readonly TrustedDeviceItem[] = rawDevices.map((item) => ({
    deviceKeyId: item.deviceKeyId,
    deviceLabel: item.deviceLabel,
    kind: inferTrustedDeviceKind(item.deviceLabel),
    lastUsedLabel:
      Number.isFinite(item.lastActiveAt) && item.lastActiveAt > 0
        ? m.community_machines_trusted_last_used({ ago: timeAgo(new Date(item.lastActiveAt).toISOString()) })
        : m.community_machines_trusted_recently_used(),
    current: Boolean(d?.localKeyId && item.deviceKeyId === d.localKeyId),
    needsUpdate:
      Array.isArray(item.allowedScopes)
      && !(item.allowedScopes as readonly string[]).includes("message:send"),
  }))

  const runAction = async (kind: "enable" | "remove" | "switch", deviceKeyId?: string) => {
    if (busy === kind) return
    if (kind === "remove" && viewerRole !== "main_computer") {
      toast.error(m.community_machines_trusted_remove_main_only())
      return
    }
    const startViewer = viewerRef.current
    const isLive = () => viewerRef.current === startViewer
    setBusy(kind)
    try {
      if (kind !== "remove") {
        await executeDesktopPrimarySetup(qc, {
          mode: kind === "enable" ? "enable" : "rebind",
          viewerId: startViewer,
          isLive,
          surface: "privacy",
        })
        return
      }
      const ownerSigner = await loadOwnerSigner()
      const res = await ownerSigner.revokeDeviceOnDesktop(deviceKeyId!)
      if (!res) throw new Error("unavailable")
      if (!isLive()) return
      trackAnalyticsEvent({
        kind: "interaction",
        name: "owner_security.device_remove",
        surface: "privacy",
        outcome: res.status === "cancelled" ? "cancelled" : "ok",
      })
      if (res.status === "cancelled") return
      const synced = await syncDesktopInventorySnapshot(primaryLabel)
        .then((ts) => ts !== null, () => {
          trackInventoryError("inventory_sync", "inventory_sync_failed")
          return false
        })
      if (!isLive()) return
      if (synced) toast.success(m.community_machines_trusted_remove_ok())
      else toast.warning(m.community_machines_trusted_remove_sync_pending())
      void qc.invalidateQueries({ queryKey: communityKeys.ownerSecurityInventory() })
      void qc.invalidateQueries({ queryKey: communityKeys.machines(), exact: true })
    } catch (err) {
      if (!isLive()) return
      const errorCode = err instanceof Error && err.message === "unavailable" ? "unavailable" : "remove_failed"
      trackAnalyticsEvent({
        kind: "interaction",
        name: "owner_security.device_remove",
        surface: "privacy",
        outcome: "error",
        errorCode,
      })
      toast.error(m.community_machines_trusted_remove_err())
    } finally {
      if (isLive()) setBusy(null)
    }
  }

  const error = !enabled
    ? null
    : q.isError
      ? m.community_machines_trusted_load_error()
      : unverified
        ? m.community_machines_trusted_unverified_error()
        : null

  return {
    loading: enabled && q.isPending,
    error,
    onRetry: () => {
      void qc.invalidateQueries({ queryKey: ownerSecurityServerQueryKey(viewerId) })
      void q.refetch()
    },
    protectionEnabled: Boolean(d?.protectionEnabled),
    viewerRole,
    trustedDevices,
    enabling: busy === "enable",
    removing: busy === "remove",
    switchingComputer: busy === "switch",
    primaryDevice: { deviceLabel: primaryLabel, current: viewerRole === "main_computer" },
    onEnableProtection: viewerRole !== "mobile_or_web" ? () => { void runAction("enable") } : undefined,
    onRemoveDevice: (id: string) => { void runAction("remove", id) },
    onSwitchToThisComputer: () => { void runAction("switch") },
  }
}
