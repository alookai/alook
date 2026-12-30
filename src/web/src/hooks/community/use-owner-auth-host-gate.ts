"use client"

import { useEffect, useState } from "react"
import { useQueryClient } from "@tanstack/react-query"
import { webInternalTransport } from "@/lib/alook-sdk"
import {
  emitOwnerAuthRequired,
  getAccountProtectionEnabled,
  hasAuthorizedDeviceCertHint,
  onOwnerAuthRequired,
  rememberActiveOwnerUserId,
  setAccountProtectionEnabled,
  setDeviceCertHint,
  type OwnerAuthRequiredEvent,
} from "@/lib/owner-auth/egress-stub"
import { communityKeys } from "@/lib/query-keys"

async function ensureWebDevicePairedOnProtectedBoot(
  viewerId: string,
  isActive: () => boolean,
  onHydratedCert: () => void,
): Promise<void> {
  if (hasAuthorizedDeviceCertHint(viewerId)) return
  const deviceAuthMod = await import("@/lib/owner-auth/device-auth").catch(() => null)
  if (!isActive()) return
  const local = await deviceAuthMod?.getStoredDeviceAuth(viewerId).catch(() => null)
  if (!isActive()) return
  const nowMs = Date.now()
  const hasValidCert = Boolean(
    local?.cert
    && local.ownerRootPubKey
    && local.cert.expiresAt > nowMs
    && local.cert.maxLifetimeExp > nowMs,
  )
  if (hasValidCert) {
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
    if (!onlineAccount) return () => { active = false }
    void qc.query<{ inventory?: { rootKeyId?: string | null } }>({
      queryKey: [...communityKeys.ownerSecurityInventory(), "server", viewerId.trim()],
      queryFn: async () => {
        const res = await webInternalTransport.getOwnerSecurityInventory<{
          inventory?: { rootKeyId?: string | null }
        }>()
        setAccountProtectionEnabled(viewerId, Boolean(res?.inventory?.rootKeyId))
        return res
      },
      staleTime: 60_000,
    }).then((res) => {
      if (!active || !res || typeof res !== "object") return
      const enabled = Boolean(res.inventory?.rootKeyId)
      setAccountProtectionEnabled(viewerId, enabled)
      if (enabled && !hasAuthorizedDeviceCertHint(viewerId)) {
        void ensureWebDevicePairedOnProtectedBoot(viewerId, isActive, markHydrated)
      }
    }).catch(() => {})
    return () => { active = false }
  }, [desktopHostEnabled, onlineAccount, qc, viewerId])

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
