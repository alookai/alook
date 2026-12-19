"use client"

import { useCallback, useEffect, useRef, useSyncExternalStore } from "react"
import { isDesktop, isPresenceOnline, isTauri, tauriInvoke } from "@alook/shared"
import { toast } from "sonner"
import type { useCommunityMutationOrigin } from "@/hooks/community/community-origin"
import type { useCommunityViewSource } from "@/hooks/community/use-community-view-source"
import type { DaemonRuntimeCapability } from "@/hooks/community/use-desktop-machine-pair"
import { useMachines } from "@/hooks/community/use-machines"
import {
  beginLocalMachineReconnect,
  clearSuppressedLocalAutoRestart,
  findLocalMachineForAccount,
  getLocalDaemonStateSnapshot,
  isDesktopLocalDaemonSupported,
  isLocalAutoRestartSuppressed,
  isLocalMachineReconnecting,
  listLocalDaemonMachines,
  LOCAL_RECONNECT_SETTLE_MS,
  markLocalMachineOnline,
  probeDesktopRuntimeCapability,
  startLocalDaemon,
  subscribeLocalDaemonState,
  type LocalDaemonStateSnapshot,
} from "@/lib/community/desktop-local-daemon"
import { refreshLocalBridgeStatus } from "@/lib/community/notifications/desktop-local-bridge"

const AUTO_RESTART_MAX_ATTEMPTS = 2
export const AUTO_RESTART_COOLDOWN_MS = 30_000

export type LocalReconnectOutcome =
  | { status: "started" }
  | { status: "already_in_progress" }
  | { status: "not_local" }
  | { status: "limit_reached" }
  | { status: "fallback"; reason?: string }

export function useLocalDaemonState(): LocalDaemonStateSnapshot {
  return useSyncExternalStore(
    subscribeLocalDaemonState,
    getLocalDaemonStateSnapshot,
    getLocalDaemonStateSnapshot,
  )
}

export function useDesktopLocalDaemonAutoRestart({ accountId }: { accountId: string }) {
  const enabled = isTauri() && isDesktop()
  const { machines, data: machinesData, isSuccess } = useMachines({ enabled })
  const ready = Boolean(enabled && isSuccess && machinesData?.complete !== false && machinesData?.observed !== false)
  const latestRef = useRef({ machines, ready })

  const inFlightRef = useRef(false)
  const capabilityRef = useRef<DaemonRuntimeCapability | null>(null)
  const attemptsRef = useRef(new Map<string, { attempts: number; lastAttemptAt: number }>())
  const cancelledRef = useRef(false)

  const evaluate = useCallback(async () => {
    const current = latestRef.current
    if (cancelledRef.current || !current.ready || !isDesktopLocalDaemonSupported()) return
    if ((typeof navigator !== "undefined" && navigator.onLine === false) || inFlightRef.current) return

    inFlightRef.current = true
    try {
      const localMachines = await listLocalDaemonMachines()
      if (cancelledRef.current || localMachines.length === 0) return

      const now = Date.now()
      const candidates = latestRef.current.machines.filter((machine) => {
        if (machine.status === undefined || isPresenceOnline(machine.status)) return false
        if (isLocalAutoRestartSuppressed(machine.id) || isLocalMachineReconnecting(machine.id)) return false
        const local = findLocalMachineForAccount(localMachines, machine.id, accountId)
        if (!local || local.running || local.busy || !local.hasLaunchRecord) return false
        const tracker = attemptsRef.current.get(machine.id)
        return !tracker || (tracker.attempts < AUTO_RESTART_MAX_ATTEMPTS && now - tracker.lastAttemptAt >= AUTO_RESTART_COOLDOWN_MS)
      })
      if (candidates.length === 0) return

      capabilityRef.current ??= await probeDesktopRuntimeCapability()
      if (cancelledRef.current || !capabilityRef.current?.available) return

      for (const machine of candidates) {
        if (cancelledRef.current || !isDesktopLocalDaemonSupported()) break
        if (isLocalAutoRestartSuppressed(machine.id) || isLocalMachineReconnecting(machine.id)) continue
        const prev = attemptsRef.current.get(machine.id)
        attemptsRef.current.set(machine.id, { attempts: (prev?.attempts ?? 0) + 1, lastAttemptAt: Date.now() })
        const finish = beginLocalMachineReconnect(machine.id)
        const result = await startLocalDaemon(machine.id)
        if (cancelledRef.current) {
          finish()
          break
        }
        if (result.alreadyRunning && !result.success) {
          if (prev) attemptsRef.current.set(machine.id, prev)
          else attemptsRef.current.delete(machine.id)
          finish()
          continue
        }
        if (result.success) {
          finish({ keepUntilOnlineMs: result.alreadyRunning ? 0 : LOCAL_RECONNECT_SETTLE_MS })
          void refreshLocalBridgeStatus()
        } else {
          finish()
        }
      }
    } finally {
      inFlightRef.current = false
    }
  }, [accountId])

  useEffect(() => {
    cancelledRef.current = false
    const attempts = attemptsRef.current
    if (!enabled || typeof window === "undefined") {
      return () => {
        cancelledRef.current = true
        attempts.clear()
        capabilityRef.current = null
      }
    }
    const onWake = () => {
      if (capabilityRef.current && !capabilityRef.current.available) capabilityRef.current = null
      void evaluate()
    }
    window.addEventListener("focus", onWake)
    window.addEventListener("online", onWake)
    return () => {
      cancelledRef.current = true
      attempts.clear()
      capabilityRef.current = null
      window.removeEventListener("focus", onWake)
      window.removeEventListener("online", onWake)
    }
  }, [accountId, enabled, evaluate])

  useEffect(() => {
    latestRef.current = { machines, ready }
    if (!enabled) return
    for (const machine of machines) {
      if (isPresenceOnline(machine.status)) {
        attemptsRef.current.delete(machine.id)
        markLocalMachineOnline(machine.id)
      }
    }
    if (ready) void evaluate()
  }, [enabled, evaluate, machines, ready])
}

function errorMessage(error: unknown): string {
  if (typeof error === "string" && error.trim()) return error.trim()
  if (error instanceof Error && error.message) return error.message
  return "Couldn't start the local connector."
}

export function useDesktopLocalReconnect({
  accountId,
  origin,
  source,
}: {
  accountId: string | null | undefined
  origin: ReturnType<typeof useCommunityMutationOrigin>
  source: ReturnType<typeof useCommunityViewSource>
}) {
  const reconnectIfLocal = useCallback(
    async (machineId: string): Promise<LocalReconnectOutcome> => {
      if (!isDesktopLocalDaemonSupported()) return { status: "not_local" }
      if (isLocalMachineReconnecting(machineId)) return { status: "already_in_progress" }

      const localMachines = await listLocalDaemonMachines()
      if (!findLocalMachineForAccount(localMachines, machineId, accountId)) return { status: "not_local" }

      clearSuppressedLocalAutoRestart(machineId)
      const capability = await probeDesktopRuntimeCapability()
      if (!capability?.available) {
        return {
          status: "fallback",
          reason: capability?.reason ?? "Node.js 22.12+ and npm 10+ are required to reconnect.",
        }
      }

      const assert = source.tryCapture()
      if (!assert) return { status: "fallback" }

      const finish = beginLocalMachineReconnect(machineId)
      try {
        const token = origin.begin().token
        assert()
        const { tokenId } = await origin.request<{ tokenId: string }>(
          token,
          `/api/community/machines/${machineId}/reconnect`,
          { method: "POST", signal: assert.signal, assertActive: assert },
        )
        assert()
        const result = await tauriInvoke<{ success: boolean; message: string }>("daemon_pair", {
          machineKey: tokenId,
          machineId,
        })
        assert()
        if (!result.success) {
          finish()
          const reason = result.message || "Couldn't start the local connector."
          toast.error(reason)
          return { status: "fallback", reason }
        }
        finish({ keepUntilOnlineMs: LOCAL_RECONNECT_SETTLE_MS })
        void refreshLocalBridgeStatus()
        toast.success("Reconnecting machine…")
        return { status: "started" }
      } catch (error) {
        finish()
        if (error instanceof DOMException && error.name === "AbortError") return { status: "already_in_progress" }
        if (error instanceof Error && error.message === "MACHINE_LIMIT_REACHED") return { status: "limit_reached" }
        const reason = errorMessage(error)
        toast.error(reason)
        return { status: "fallback", reason }
      }
    },
    [accountId, origin, source],
  )

  return { reconnectIfLocal }
}
