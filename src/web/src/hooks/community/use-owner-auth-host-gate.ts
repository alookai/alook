"use client"

import { useEffect, useState } from "react"
import { useQueryClient, type QueryClient } from "@tanstack/react-query"
import { webInternalTransport } from "@/lib/alook-sdk"
import {
  emitOwnerAuthRequired,
  getAccountProtectionEnabled,
  getActiveOwnerUserId,
  getPersistedAccountProtectionHint,
  hasAuthorizedDeviceCertHint,
  onOwnerAuthRequired,
  onOwnerSecurityChanged,
  rememberActiveOwnerUserId,
  setAccountProtectionEnabled,
  setDeviceCertHint,
  type OwnerAuthRequiredEvent,
} from "@/lib/owner-auth/egress-stub"
import { communityKeys } from "@/lib/query-keys"

export function ownerSecurityServerQueryOptions<
  T = { inventory?: { rootKeyId?: string | null } },
>(viewerId?: string | null) {
  const cleanId = viewerId?.trim() || ""
  return {
    queryKey: [...communityKeys.ownerSecurityInventory(), "server", cleanId] as const,
    queryFn: async () => {
      const res = await webInternalTransport.getOwnerSecurityInventory<T>()
      const inv = res && typeof res === "object" && "inventory" in res
        ? (res as { inventory?: { rootKeyId?: string | null } | null }).inventory
        : null
      setAccountProtectionEnabled(viewerId, Boolean(inv?.rootKeyId))
      return res
    },
    staleTime: 60_000,
  }
}

export function getCachedOwnerSecurityServer<
  T = { inventory?: { rootKeyId?: string | null; primaryDeviceLabel?: string | null } | null },
>(
  qc: QueryClient,
  viewerId?: string | null,
): T | undefined {
  const key = ownerSecurityServerQueryOptions(viewerId?.trim() || getActiveOwnerUserId() || "").queryKey
  return qc.getQueryData<T>(key)
    ?? qc.getQueryData<{ server?: T }>(communityKeys.ownerSecurityInventory())?.server
}

async function ensureWebDevicePairedOnProtectedBoot(
  viewerId: string,
  isActive: () => boolean,
  onHydratedCert: () => void,
  expectedRootKeyId?: string | null,
): Promise<void> {
  if (!expectedRootKeyId && hasAuthorizedDeviceCertHint(viewerId)) return
  const deviceAuthMod = await import("@/lib/owner-auth/device-auth").catch(() => null)
  if (!isActive() || !deviceAuthMod) return
  const local = await deviceAuthMod.getStoredDeviceAuth(viewerId).catch(() => null)
  if (!isActive()) return
  const rootMismatch = Boolean(
    expectedRootKeyId && local?.cert?.issuerKeyId && local.cert.issuerKeyId !== expectedRootKeyId,
  )
  if (rootMismatch) {
    await deviceAuthMod.clearStoredDeviceCert(viewerId).catch(() => {})
    if (!isActive()) return
  } else if (deviceAuthMod.isStoredDeviceCertUnexpired(local)) {
    setDeviceCertHint(viewerId, true)
    onHydratedCert()
    return
  }
  emitOwnerAuthRequired({ kind: "control", scope: "owner:inventory", pathname: "/c" })
}

export function useOwnerAuthHostGate(
  viewerId: string,
  desktopHostEnabled: boolean,
  onlineAccount = true,
) {
  const qc = useQueryClient()
  const [hydratedCertViewer, setHydratedCertViewer] = useState<string | null>(null)
  const [pendingAuth, setPendingAuth] = useState<{
    viewerId: string
    event: OwnerAuthRequiredEvent
  } | null>(null)

  useEffect(() => {
    if (!viewerId) return
    rememberActiveOwnerUserId(viewerId)
    if (desktopHostEnabled) return
    const cached = getAccountProtectionEnabled(viewerId)
    if (cached === false) return
    let active = true
    const isActive = () => active
    const markHydrated = () => {
      if (active) setHydratedCertViewer(viewerId)
    }
    if (cached === true) {
      if (!hasAuthorizedDeviceCertHint(viewerId)) {
        void ensureWebDevicePairedOnProtectedBoot(viewerId, isActive, markHydrated)
      }
      return () => { active = false }
    }
    if (getPersistedAccountProtectionHint(viewerId) === true && !hasAuthorizedDeviceCertHint(viewerId)) {
      void ensureWebDevicePairedOnProtectedBoot(viewerId, isActive, markHydrated)
    }
    if (!onlineAccount) return () => { active = false }
    void qc.query(ownerSecurityServerQueryOptions(viewerId)).then((res) => {
      if (!active || !res || typeof res !== "object") return
      const rootKeyId = res.inventory?.rootKeyId ?? null
      const enabled = Boolean(rootKeyId)
      setAccountProtectionEnabled(viewerId, enabled)
      if (enabled) {
        void ensureWebDevicePairedOnProtectedBoot(viewerId, isActive, markHydrated, rootKeyId)
      }
    }).catch(() => {})
    return () => { active = false }
  }, [desktopHostEnabled, onlineAccount, qc, viewerId])

  useEffect(() => {
    if (!viewerId) return
    let active = true
    const isActive = () => active
    const markHydrated = () => {
      if (active) setHydratedCertViewer(viewerId)
    }
    const unsub = onOwnerSecurityChanged((event) => {
      setAccountProtectionEnabled(viewerId, event.protectionEnabled)
      void qc.invalidateQueries({ queryKey: communityKeys.ownerSecurityInventory() })
      if (!event.protectionEnabled) {
        setPendingAuth((prev) => (prev?.viewerId === viewerId ? null : prev))
        return
      }
      if (!desktopHostEnabled) {
        void ensureWebDevicePairedOnProtectedBoot(viewerId, isActive, markHydrated, event.rootKeyId)
      }
    })
    return () => {
      active = false
      unsub()
    }
  }, [desktopHostEnabled, qc, viewerId])

  useEffect(() => {
    if (desktopHostEnabled) return
    return onOwnerAuthRequired((event) => {
      setPendingAuth((prev) => (prev?.viewerId === viewerId ? prev : { viewerId, event }))
    })
  }, [desktopHostEnabled, viewerId])

  const initialAuthEvent = pendingAuth?.viewerId === viewerId ? pendingAuth.event : null
  const shouldMount =
    desktopHostEnabled
    || hasAuthorizedDeviceCertHint(viewerId)
    || hydratedCertViewer === viewerId
    || initialAuthEvent !== null

  return { shouldMount, initialAuthEvent }
}
