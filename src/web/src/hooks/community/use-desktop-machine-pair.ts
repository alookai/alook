"use client"

import { useCallback, useRef, useState } from "react"
import { useMutation, useQuery } from "@tanstack/react-query"
import { toast } from "sonner"
import { webSdk } from "@/lib/alook-sdk"
import { isApiErrorCode } from "@/lib/errors"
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

function nativeErrorMessage(error: unknown, fallback: string): string {
  if (typeof error === "string" && error.trim()) return error.trim()
  if (error instanceof Error && error.message) return error.message
  return fallback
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
  toastErrorFallback: string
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
  toastErrorFallback,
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

  const runtimeCapability = capability.data ?? (capability.error ? {
    available: false,
    reason: nativeErrorMessage(capability.error, "Alook couldn't check automatic setup on this computer."),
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
      if (!result.success) throw new Error(result.message || "Couldn't connect this computer.")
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
        : nativeErrorMessage(launch.error, errorFallback))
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
      if (isMachineLimitReachedError(error)) {
        if (onLimitReached) {
          onLimitReached()
          return null
        }
        if (!silent) toast.error(toastErrorFallback)
        return null
      }
      if (!(error instanceof DOMException && error.name === "AbortError")) {
        if (!silent) toast.error(nativeErrorMessage(error, toastErrorFallback))
      }
      return null
    }
  }

  return {
    runtimeCapability,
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
