"use client"

import * as m from "#paraglide/messages"
import { useCallback, useRef, useState, useSyncExternalStore } from "react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { toast } from "sonner"
import { webSdk } from "@/lib/alook-sdk"
import { getErrorMessage } from "@/lib/api/client"
import { formatTauriCommandError } from "@/lib/community/native-error-messages"
import { isApiErrorCode } from "@/lib/errors"
import { fetchOwnerSecurityServer } from "@/hooks/community/use-owner-security-inventory"
import {
  getAccountProtectionEnabled,
  subscribeAccountProtection,
} from "@/lib/owner-auth/egress-stub"
import type { useCommunityMutationOrigin } from "@/hooks/community/community-origin"
import type { useCommunityViewSource } from "@/hooks/community/use-community-view-source"
import { useCancelTimerOnConnected } from "@/hooks/community/use-desktop-pair-sync"
import {
  fetchDaemonRuntimeCapability,
  pairLocalDaemon,
  type DaemonRuntimeCapability,
} from "@/lib/community/desktop-local-daemon"

export type { DaemonRuntimeCapability }

export const DESKTOP_CONNECT_TIMEOUT_MS = 30_000

class DesktopDaemonPairError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "DesktopDaemonPairError"
  }
}

function resolveDesktopPairError(error: unknown, fallback: string): string {
  if (error instanceof DesktopDaemonPairError && error.message) return error.message
  const localized = formatTauriCommandError(error)
  if (localized) return localized
  if (typeof error === "string" && error.trim()) return error.trim()
  return getErrorMessage(error, fallback)
}

function isMachineLimitReachedError(error: unknown): boolean {
  return isApiErrorCode(error, "MACHINE_LIMIT_REACHED")
}

type UseDesktopMachinePairOptions = {
  enabled: boolean
  mutationKey: readonly unknown[]
  origin: ReturnType<typeof useCommunityMutationOrigin>
  source: ReturnType<typeof useCommunityViewSource>
  machineId?: string | null
  /** Pass a pre-generated token (or `null` while generating). Omit to mint `/api/community/machines/pair` on click. */
  pendingTokenId?: string | null
  connectedHostname?: string | null
  successMessage: string
  errorFallback: string
  silent?: boolean
  blockedByAutoPairGuard?: boolean
  onLimitReached?: () => void
}

export function useDesktopMachinePair({
  enabled,
  mutationKey,
  origin,
  source,
  machineId = null,
  pendingTokenId,
  connectedHostname = null,
  successMessage,
  errorFallback,
  silent = false,
  blockedByAutoPairGuard = false,
  onLimitReached,
}: UseDesktopMachinePairOptions) {
  const capability = useQuery({
    queryKey: ["community", "daemon-runtime-capability"],
    enabled: enabled && source.online,
    subscribed: enabled,
    gcTime: 0,
    retry: false,
    queryFn: async ({ signal }) => {
      const token = origin.begin().token
      origin.assert(token)
      try {
        const result = await fetchDaemonRuntimeCapability()
        origin.assert(token)
        if (signal.aborted) throw new DOMException("Cancelled native runtime check", "AbortError")
        return result
      } catch (error) {
        origin.assert(token)
        if (signal.aborted) throw new DOMException("Cancelled native runtime check", "AbortError")
        throw error
      }
    },
  })

  const queryClient = useQueryClient()
  const protectionEnabled = useSyncExternalStore(
    subscribeAccountProtection,
    () => getAccountProtectionEnabled() === true,
    () => false,
  )
  const ownerKeyQuery = useQuery({
    queryKey: ["community", "desktop-owner-public-key", protectionEnabled],
    enabled: enabled && source.online && !machineId && protectionEnabled,
    subscribed: enabled && protectionEnabled,
    gcTime: 0,
    retry: false,
    queryFn: async ({ signal }) => {
      const token = origin.begin().token
      origin.assert(token)
      const server = await fetchOwnerSecurityServer(queryClient, token.viewerId)
      origin.assert(token)
      if (signal.aborted) throw new DOMException("Cancelled owner key lookup", "AbortError")
      const rootPubKey = server?.inventory?.rootKeyId ? (server.inventory.rootPubKey ?? null) : null
      if (!rootPubKey) return { pubKey: null, ownerHandle: null }
      const [signerMod, deviceMod] = await Promise.all([
        import("@/lib/owner-auth/owner-signer"),
        import("@/lib/owner-auth/device-auth"),
      ])
      origin.assert(token)
      if (signal.aborted) throw new DOMException("Cancelled owner key lookup", "AbortError")
      const [desktopState, storedDevice] = await Promise.all([
        signerMod.getDesktopOwnerState().catch(() => null),
        deviceMod.getStoredDeviceAuth(token.viewerId).catch(() => null),
      ])
      origin.assert(token)
      if (signal.aborted) throw new DOMException("Cancelled owner key lookup", "AbortError")
      const verifiedRootPubKey =
        desktopState?.isPrimary && desktopState.rootPubKey === rootPubKey
          ? desktopState.rootPubKey
          : storedDevice?.cert && storedDevice.ownerRootPubKey === rootPubKey
            ? storedDevice.ownerRootPubKey
            : null
      if (!verifiedRootPubKey) return { pubKey: null, ownerHandle: null }
      return {
        pubKey: verifiedRootPubKey,
        ownerHandle: signerMod.resolveCurrentOwnerHandle(token.viewerId) ?? null,
      }
    },
  })

  const runtimeCapability = capability.data ?? (capability.error ? {
    available: false,
    reason: resolveDesktopPairError(capability.error, m.community_machines_pair_check_auto_error()),
    nodeVersion: null,
  } : null)
  const checkingRuntime = enabled && capability.isPending
  const fetchingRuntime = enabled && capability.isFetching
  const refetchRuntimeCapability = useCallback(async (): Promise<DaemonRuntimeCapability | null> => {
    const result = await capability.refetch()
    return result.data ?? null
  }, [capability])

  const launch = useMutation({
    gcTime: 0,
    mutationKey,
    mutationFn: async ({
      key,
      token,
      assert,
    }: {
      key: string | null
      token: ReturnType<typeof origin.begin>["token"] | null
      assert: ReturnType<typeof source.capture>
    }) => {
      assert()
      let machineKey = key
      if (!machineKey) {
        if (!token) throw new Error("Missing pairing origin token")
        const pair = await origin.runWith(
          token,
          (options) => webSdk.machines.pair(options),
          { signal: assert.signal, assertActive: assert },
        )
        assert()
        machineKey = pair.tokenId
      }
      const result = await pairLocalDaemon(machineKey, machineId)
      assert()
      if (!result.success) {
        throw new DesktopDaemonPairError(result.message || m.community_machines_pair_connect_failed())
      }
      return { key: machineKey }
    },
  })

  const [connectTimedOut, setConnectTimedOut] = useState(false)
  const connectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const clearConnectTimer = useCallback(() => {
    if (connectTimerRef.current !== null) {
      clearTimeout(connectTimerRef.current)
      connectTimerRef.current = null
    }
  }, [])

  const currentLaunch = launch.variables?.assert.signal === source.signal
  const connecting = currentLaunch && launch.isPending
  const started = currentLaunch && launch.isSuccess
    && (pendingTokenId === undefined || launch.data.key === pendingTokenId)
  useCancelTimerOnConnected(Boolean(connectedHostname), started, clearConnectTimer)
  const connectTimedOutActive = connectTimedOut && started && !connectedHostname
  const launchError = currentLaunch
    && launch.error
    && !(launch.error instanceof DOMException && launch.error.name === "AbortError")
    && !(onLimitReached && isMachineLimitReachedError(launch.error))
    ? (isMachineLimitReachedError(launch.error)
        ? errorFallback
        : resolveDesktopPairError(launch.error, errorFallback))
    : null

  const connect = async (
    options?: { ignoreCapabilityCheck?: boolean },
  ): Promise<{ key: string } | null> => {
    const requiresExistingToken = pendingTokenId !== undefined
    if (
      blockedByAutoPairGuard
      || (requiresExistingToken && !pendingTokenId)
      || connecting
      || (!options?.ignoreCapabilityCheck && !runtimeCapability?.available)
    ) {
      return null
    }
    clearConnectTimer()
    setConnectTimedOut(false)
    const assert = source.tryCapture()
    if (!assert) return null
    try {
      const token = requiresExistingToken ? null : origin.begin().token
      assert()
      const launched = await launch.mutateAsync({
        key: requiresExistingToken ? pendingTokenId : null,
        token,
        assert,
      })
      assert()
      if (!silent) toast.success(successMessage)
      const timer = setTimeout(() => {
        connectTimerRef.current = null
        try {
          assert()
          setConnectTimedOut(true)
        } catch {}
      }, DESKTOP_CONNECT_TIMEOUT_MS)
      connectTimerRef.current = timer
      assert.signal.addEventListener("abort", () => {
        clearTimeout(timer)
        if (connectTimerRef.current === timer) connectTimerRef.current = null
      }, { once: true })
      return launched
    } catch (error) {
      try { assert() } catch { return null }
      if (isMachineLimitReachedError(error) && onLimitReached) {
        onLimitReached()
      }
      return null
    }
  }

  return {
    runtimeCapability,
    ownerPubKey: ownerKeyQuery.data?.pubKey ?? null,
    ownerHandle: ownerKeyQuery.data?.ownerHandle ?? null,
    checkingRuntime,
    fetchingRuntime,
    refetchRuntimeCapability,
    connecting,
    started,
    connectTimedOut: connectTimedOutActive,
    launchError,
    connect,
  }
}
