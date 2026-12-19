"use client"

import { useCallback, useEffect, useRef } from "react"
import type { QueryClient } from "@tanstack/react-query"
import { parseReleaseVersion, releaseVersionGte } from "@alook/shared"
import type { MachineSummary } from "@/hooks/community/use-machines"
import { useLatestRef } from "@/hooks/use-latest-ref"
import {
  formatDaemonUpdateStatusMessage,
  subscribeMachineUpdateStatus,
} from "@/lib/community/ws/machine-update-status-events"

const MACHINE_UPDATE_PENDING_TIMEOUT_MS = 180_000

export function useMachineUpdateFailureSubscription(
  queryClient: QueryClient,
  onFailure: (machineId: string, reason: string) => void,
): void {
  const onFailureRef = useLatestRef(onFailure)
  useEffect(() => subscribeMachineUpdateStatus(queryClient, (event) => {
    if (event.phase !== "failed" && event.phase !== "rolled_back") return
    onFailureRef.current(event.machineId, formatDaemonUpdateStatusMessage(event.code))
  }), [onFailureRef, queryClient])
}

export function useMachinePendingUpdateSync({
  queryClient,
  machines,
  latestVersion,
  pendingCommands,
  isUpdatePending,
  onClearPendingUpdate,
  onTimeout,
  onFailure,
}: {
  queryClient: QueryClient
  machines: readonly MachineSummary[]
  latestVersion: string | null
  pendingCommands: ReadonlyMap<string, "stop" | "refresh" | "update">
  isUpdatePending: (machineId: string) => boolean
  onClearPendingUpdate: (machineId: string) => void
  onTimeout: (machineId: string) => void
  onFailure: (machineId: string, reason: string) => void
}) {
  const baselineVersionsRef = useRef<Map<string, string>>(new Map())
  const timersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map())
  const onClearRef = useLatestRef(onClearPendingUpdate)
  const onTimeoutRef = useLatestRef(onTimeout)
  const onFailureRef = useLatestRef(onFailure)
  const isUpdatePendingRef = useLatestRef(isUpdatePending)

  const clearPendingUpdate = useCallback((machineId: string) => {
    const timer = timersRef.current.get(machineId)
    if (timer) {
      clearTimeout(timer)
      timersRef.current.delete(machineId)
    }
    baselineVersionsRef.current.delete(machineId)
    onClearRef.current(machineId)
  }, [onClearRef])

  const beginPendingUpdate = useCallback((machine: Pick<MachineSummary, "id" | "daemonVersion">) => {
    if (machine.daemonVersion) baselineVersionsRef.current.set(machine.id, machine.daemonVersion)
    const existingTimer = timersRef.current.get(machine.id)
    if (existingTimer) clearTimeout(existingTimer)
    timersRef.current.set(machine.id, setTimeout(() => {
      timersRef.current.delete(machine.id)
      baselineVersionsRef.current.delete(machine.id)
      onClearRef.current(machine.id)
      onTimeoutRef.current(machine.id)
    }, MACHINE_UPDATE_PENDING_TIMEOUT_MS))
  }, [onClearRef, onTimeoutRef])

  useEffect(() => () => {
    for (const timer of timersRef.current.values()) clearTimeout(timer)
    timersRef.current.clear()
    baselineVersionsRef.current.clear()
  }, [])

  useEffect(() => {
    for (const [machineId, command] of pendingCommands) {
      if (command !== "update") continue
      const current = machines.find((m) => m.id === machineId)
      if (!current) {
        clearPendingUpdate(machineId)
        continue
      }
      const currentVersion = current.daemonVersion
      if (!currentVersion || !parseReleaseVersion(currentVersion)) continue
      const baseline = baselineVersionsRef.current.get(machineId)
      const reachedLatest = Boolean(latestVersion && parseReleaseVersion(latestVersion) && releaseVersionGte(currentVersion, latestVersion))
      const bumpedFromBaseline = Boolean(baseline && currentVersion !== baseline && releaseVersionGte(currentVersion, baseline))
      if (reachedLatest || bumpedFromBaseline) {
        clearPendingUpdate(machineId)
      }
    }
  }, [clearPendingUpdate, latestVersion, machines, pendingCommands])

  useMachineUpdateFailureSubscription(queryClient, (machineId, reason) => {
    if (!isUpdatePendingRef.current(machineId)) return
    clearPendingUpdate(machineId)
    onFailureRef.current(machineId, reason)
  })

  return { beginPendingUpdate, clearPendingUpdate }
}
