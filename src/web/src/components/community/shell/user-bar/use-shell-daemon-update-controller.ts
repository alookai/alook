"use client"

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, type Dispatch } from "react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { useSelector } from "@tanstack/react-store"
import {
  isPresenceOnline,
  parseReleaseVersion,
  releaseVersionGte,
  SELF_UPDATE_MIN_DAEMON_VERSION,
} from "@alook/shared"
import { useCommunityMutationOrigin } from "@/hooks/community/community-origin"
import { useMachineUpdateFailureSubscription } from "@/hooks/community/use-machine-update-status-sync"
import { useMachines, type MachineSummary } from "@/hooks/community/use-machines"
import { apiFetch, getErrorMessage, type ApiRequestOptions } from "@/lib/api/client"
import { fetchLatestDaemonVersion } from "@/lib/api/config"
import { businessSchemaLifecycle, resolveLatestDaemonVersion } from "@/lib/business-schema-lifecycle"
import {
  DAEMON_UPDATE_TIMEOUT_MS,
  MACHINE_UPDATE_REQUEST_TIMEOUT_MS,
} from "@/lib/community/ws/machine-update-status-events"
import { log } from "@/lib/logger"
import { getAppMode } from "@/lib/utils"
import type {
  UserBarExtensionAction,
  UserBarExtensionState,
  UserBarUpdateState,
} from "./user-bar-extension-state"

const STORAGE_KEY_PREFIX = "alook:daemon-update-collapsed"
export const DAEMON_UPDATE_UPDATING_TIMEOUT_MS = DAEMON_UPDATE_TIMEOUT_MS

export function eligibleDaemonUpdateMachines<T extends Pick<MachineSummary, "id" | "status" | "daemonVersion">>(
  machines: readonly T[],
  latestDaemonVersion: string,
): T[] {
  if (!parseReleaseVersion(latestDaemonVersion)) return []
  return machines.filter((machine) => {
    const currentVersion = machine.daemonVersion
    if (!isPresenceOnline(machine.status) || !currentVersion || !parseReleaseVersion(currentVersion)) {
      return false
    }
    return releaseVersionGte(currentVersion, SELF_UPDATE_MIN_DAEMON_VERSION)
      && !releaseVersionGte(currentVersion, latestDaemonVersion)
  })
}

export async function requestMachineUpdate(machineId: string, options?: ApiRequestOptions): Promise<void> {
  const timeoutSignal = AbortSignal.timeout(MACHINE_UPDATE_REQUEST_TIMEOUT_MS)
  const signal = options?.signal ? AbortSignal.any([options.signal, timeoutSignal]) : timeoutSignal
  await apiFetch<{ dispatched: true }>(`/api/community/machines/${machineId}/update`, {
    ...options,
    method: "POST",
    signal,
  })
}

export function daemonUpdateCollapseStorageKey(
  userId: string,
  latestDaemonVersion: string,
): string {
  return `${STORAGE_KEY_PREFIX}:${userId}:${latestDaemonVersion}`
}

function readCollapsed(userId: string, latestDaemonVersion: string): boolean {
  try {
    return window.localStorage.getItem(
      daemonUpdateCollapseStorageKey(userId, latestDaemonVersion),
    ) === "1"
  } catch {
    return false
  }
}

function writeCollapsed(
  userId: string,
  latestDaemonVersion: string,
  collapsed: boolean,
): void {
  try {
    const key = daemonUpdateCollapseStorageKey(userId, latestDaemonVersion)
    if (collapsed) window.localStorage.setItem(key, "1")
    else window.localStorage.removeItem(key)
  } catch {}
}

function scrubFailureReason(error: unknown): string {
  const message = getErrorMessage(error, "Update didn’t start.")
    .replace(/[\r\n\x00-\x1f]+/g, " ")
    .trim()
    .slice(0, 180)
  return message || "Update didn’t start."
}

export function daemonUpdateRequestMachineIds(
  update: UserBarUpdateState,
  eligibleMachineIds: readonly string[],
): string[] {
  const eligible = new Set(eligibleMachineIds)
  if (update.phase === "retry") {
    return update.failedMachineIds.filter((machineId) => eligible.has(machineId))
  }
  const accepted = new Set(update.acceptedMachineIds)
  const pending = new Set(update.pendingMachineIds)
  return update.targetMachineIds.filter((machineId) => (
    eligible.has(machineId) && !accepted.has(machineId) && !pending.has(machineId)
  ))
}

export async function dispatchMachineUpdateRequests(
  machineIds: readonly string[],
  requestUpdate: (machineId: string) => Promise<unknown>,
  onFailure?: (machineId: string, reason: string) => void,
): Promise<{ acceptedMachineIds: string[]; failedMachineIds: string[] }> {
  const results = await Promise.allSettled(machineIds.map(async (machineId) => {
    await requestUpdate(machineId)
    return machineId
  }))
  const acceptedMachineIds: string[] = []
  const failedMachineIds: string[] = []
  results.forEach((result, index) => {
    const machineId = machineIds[index]!
    if (result.status === "fulfilled") acceptedMachineIds.push(machineId)
    else {
      failedMachineIds.push(machineId)
      onFailure?.(machineId, scrubFailureReason(result.reason))
    }
  })
  return { acceptedMachineIds, failedMachineIds }
}

export function useShellDaemonUpdateController({
  userId,
  extensionState,
  dispatch,
  hasDocumentUpdate = false,
  latestDaemonVersion: latestDaemonVersionProp,
  requestUpdate = requestMachineUpdate,
}: {
  userId: string
  extensionState: UserBarExtensionState
  dispatch: Dispatch<UserBarExtensionAction>
  hasDocumentUpdate?: boolean
  latestDaemonVersion?: string
  requestUpdate?: (machineId: string) => Promise<unknown>
}) {
  const queryClient = useQueryClient()
  const liveLatestDaemonVersion = useSelector(businessSchemaLifecycle, (state) => state.latestDaemonVersion)
  const candidateLatestVersion = latestDaemonVersionProp ?? resolveLatestDaemonVersion(liveLatestDaemonVersion)
  const origin = useCommunityMutationOrigin()
  const machines = useMachines()
  const controllerMode = getAppMode()
  const shouldCheckLiveNpm = !latestDaemonVersionProp
    && controllerMode !== "dev"
    && Boolean(candidateLatestVersion && parseReleaseVersion(candidateLatestVersion))
    && eligibleDaemonUpdateMachines(machines.machines, candidateLatestVersion!).length > 0
  const liveNpmVersionQuery = useQuery({
    queryKey: ["community", "latest-daemon-version", candidateLatestVersion],
    enabled: shouldCheckLiveNpm,
    staleTime: 60_000,
    gcTime: Infinity,
    retry: false,
    queryFn: ({ signal }) => origin.run((options) => fetchLatestDaemonVersion({ ...options, signal })),
  })
  const liveNpmVersion = liveNpmVersionQuery.data?.version
  const latestDaemonVersion = !latestDaemonVersionProp && liveNpmVersion && parseReleaseVersion(liveNpmVersion)
    ? liveNpmVersion
    : candidateLatestVersion

  const batchRef = useRef<{ machineIds: Set<string> } | null>(null)
  const updatingTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map())
  const clearUpdatingTimers = useCallback(() => {
    for (const timer of updatingTimersRef.current.values()) clearTimeout(timer)
    updatingTimersRef.current.clear()
  }, [])
  useLayoutEffect(() => () => {
    batchRef.current = null
    clearUpdatingTimers()
  }, [clearUpdatingTimers, origin.registry, userId])

  const update = extensionState.update
  const onlineEligibleMachines = useMemo(() => (
    latestDaemonVersion && parseReleaseVersion(latestDaemonVersion)
      ? eligibleDaemonUpdateMachines(machines.machines, latestDaemonVersion)
      : []
  ), [latestDaemonVersion, machines.machines])
  const onlineEligibleMachineIds = useMemo(
    () => onlineEligibleMachines.map((machine) => machine.id),
    [onlineEligibleMachines],
  )
  const eligibleMachines = useMemo(() => {
    if (!latestDaemonVersion || !parseReleaseVersion(latestDaemonVersion) || !update) {
      return onlineEligibleMachines
    }
    if (
      update.acceptedMachineIds.length === 0
      && update.pendingMachineIds.length === 0
      && update.failedMachineIds.length === 0
    ) {
      return onlineEligibleMachines
    }
    const retainedIds = new Set([
      ...update.acceptedMachineIds,
      ...update.pendingMachineIds,
      ...update.failedMachineIds,
    ])
    const seen = new Set(onlineEligibleMachines.map((machine) => machine.id))
    const preserved = machines.machines.filter((machine) => {
      if (seen.has(machine.id) || !retainedIds.has(machine.id)) return false
      const currentVersion = machine.daemonVersion
      if (!currentVersion || !parseReleaseVersion(currentVersion)) return false
      return releaseVersionGte(currentVersion, SELF_UPDATE_MIN_DAEMON_VERSION)
        && !releaseVersionGte(currentVersion, latestDaemonVersion)
    })
    return preserved.length > 0 ? [...onlineEligibleMachines, ...preserved] : onlineEligibleMachines
  }, [latestDaemonVersion, machines.machines, onlineEligibleMachines, update])
  const eligibleMachineIds = useMemo(
    () => eligibleMachines.map((machine) => machine.id),
    [eligibleMachines],
  )
  const hasInFlightUpdate = Boolean(
    update && (update.acceptedMachineIds.length > 0 || update.pendingMachineIds.length > 0),
  )
  const hasInFlightUpdateRef = useRef(hasInFlightUpdate)
  useLayoutEffect(() => {
    hasInFlightUpdateRef.current = hasInFlightUpdate
    const eligible = new Set(eligibleMachineIds)
    for (const id of batchRef.current?.machineIds ?? []) {
      if (!eligible.has(id)) batchRef.current?.machineIds.delete(id)
    }
  }, [eligibleMachineIds, hasInFlightUpdate])
  const accountScope = useMemo(() => ({ registry: origin.registry, userId }), [origin.registry, userId])
  const previousAccountScope = useRef(accountScope)
  const previousVersion = useRef(latestDaemonVersion)
  useEffect(() => {
    const accountChanged = previousAccountScope.current !== accountScope
    const versionChanged = previousVersion.current !== latestDaemonVersion
    previousAccountScope.current = accountScope
    previousVersion.current = latestDaemonVersion
    if (!accountChanged && !versionChanged) return
    if (accountChanged) {
      dispatch({ type: "update.clear" })
      return
    }
    if (!hasInFlightUpdateRef.current) {
      dispatch({ type: "update.clear", preserveActive: hasDocumentUpdate })
    }
  }, [accountScope, dispatch, hasDocumentUpdate, latestDaemonVersion])

  useMachineUpdateFailureSubscription(queryClient, (machineId, reason) => {
    dispatch({ type: "update.failed", machineIds: [machineId], reason })
  })

  useEffect(() => {
    const accepted = update?.acceptedMachineIds
    const timers = updatingTimersRef.current
    if (!accepted || accepted.length === 0) {
      clearUpdatingTimers()
    } else {
      const acceptedSet = new Set(accepted)
      for (const [id, timer] of timers) {
        if (!acceptedSet.has(id)) {
          clearTimeout(timer)
          timers.delete(id)
        }
      }
      for (const id of accepted) {
        if (timers.has(id)) continue
        timers.set(id, setTimeout(() => {
          timers.delete(id)
          dispatch({ type: "update.timeout", machineIds: [id] })
        }, DAEMON_UPDATE_UPDATING_TIMEOUT_MS))
      }
    }

    if (extensionState.active === "update" && !update && !hasDocumentUpdate) {
      dispatch({ type: "extension.close", extension: "update" })
    }

    if (!latestDaemonVersion || !parseReleaseVersion(latestDaemonVersion)) return
    if (!machines.isSuccess || machines.data?.complete === false || machines.data?.observed === false) return
    if (shouldCheckLiveNpm && liveNpmVersionQuery.isPending) return
    if (eligibleMachineIds.length === 0) {
      writeCollapsed(userId, latestDaemonVersion, false)
      dispatch({ type: "update.clear", preserveActive: hasDocumentUpdate })
      return
    }
    if (!update) {
      dispatch({
        type: "update.sync",
        collapsed: readCollapsed(userId, latestDaemonVersion),
        eligibleMachineIds,
        preserveActive: hasDocumentUpdate,
      })
      return
    }
    dispatch({ type: "update.eligibility", eligibleMachineIds, preserveActive: hasDocumentUpdate })
  }, [clearUpdatingTimers, dispatch, eligibleMachineIds, extensionState.active, hasDocumentUpdate, latestDaemonVersion, liveNpmVersionQuery.isPending, machines.data?.complete, machines.data?.observed, machines.isSuccess, shouldCheckLiveNpm, update, userId])

  const collapse = useCallback(() => {
    if (extensionState.update && latestDaemonVersion) {
      writeCollapsed(userId, latestDaemonVersion, true)
    }
    if (!extensionState.update && extensionState.active !== "update") return
    dispatch({ type: "update.collapse" })
  }, [dispatch, extensionState.active, extensionState.update, latestDaemonVersion, userId])

  const open = useCallback(() => {
    if (extensionState.update && latestDaemonVersion) {
      writeCollapsed(userId, latestDaemonVersion, false)
    }
    if (!extensionState.update && !hasDocumentUpdate) return
    dispatch({ type: "update.open", allowAppUpdate: hasDocumentUpdate })
  }, [dispatch, extensionState.update, hasDocumentUpdate, latestDaemonVersion, userId])

  const request = useCallback(async () => {
    const current = extensionState.update
    if (!current || current.pendingMachineIds.length > 0) return
    const machineIds = daemonUpdateRequestMachineIds(current, onlineEligibleMachineIds)
    if (machineIds.length === 0) return
    const token = origin.begin().token
    const authentication = origin.registry!.authenticationView.get()
    origin.assertOwner(token)
    const batch = { machineIds: new Set(machineIds) }
    batchRef.current = batch
    dispatch({ type: "update.dispatch", machineIds })
    const capturedReasons: Record<string, string> = {}
    const result = await dispatchMachineUpdateRequests(machineIds, requestUpdate, (machineId, reason) => {
      capturedReasons[machineId] = reason
    })
    try { origin.assertOwner(token) } catch { return }
    const currentAuthentication = origin.registry!.authenticationView.get()
    if (!currentAuthentication.active || currentAuthentication.generation !== authentication.generation) return
    if (batchRef.current !== batch) return
    const pending = batch.machineIds
    result.acceptedMachineIds = result.acceptedMachineIds.filter((id) => pending.has(id))
    result.failedMachineIds = result.failedMachineIds.filter((id) => pending.has(id))
    const failureReasons: Record<string, string> = {}
    for (const machineId of result.failedMachineIds) {
      log.warn("daemon update request failed", { machineId })
      if (capturedReasons[machineId]) failureReasons[machineId] = capturedReasons[machineId]
    }
    dispatch({
      type: "update.settle",
      ...result,
      ...(Object.keys(failureReasons).length > 0 ? { failureReasons } : {}),
    })
  }, [dispatch, extensionState.update, onlineEligibleMachineIds, requestUpdate, origin])

  return {
    eligibleMachines,
    eligibleMachineIds,
    update,
    collapse,
    open,
    request,
  }
}
