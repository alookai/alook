"use client"

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, type Dispatch } from "react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { useSelector } from "@tanstack/react-store"
import { isPresenceOnline, parseReleaseVersion } from "@alook/shared"
import { useCommunityMutationOrigin } from "@/hooks/community/community-origin"
import { useMachines, type MachineSummary } from "@/hooks/community/use-machines"
import { apiFetch, type ApiRequestOptions } from "@/lib/api/client"
import { businessSchemaLifecycle, resolveLatestDaemonVersion } from "@/lib/business-schema-lifecycle"
import {
  beginMachineUpdates,
  clearMachineUpdate,
  clearMachineUpdates,
  formatMachineUpdateRequestError,
  isSelfUpdatableDaemonVersion,
  LATEST_DAEMON_VERSION_QUERY_KEY,
  latestDaemonVersionQueryOptions,
  MACHINE_UPDATE_REQUEST_TIMEOUT_MS,
  settleMachineUpdates,
  useMachineUpdateSync,
} from "@/lib/community/ws/machine-update-status-events"
import { log } from "@/lib/logger"
import { getAppMode } from "@/lib/utils"
import {
  deriveUserBarUpdateState,
  type UserBarExtensionAction,
  type UserBarExtensionState,
  type UserBarUpdateState,
} from "./user-bar-extension-state"

const STORAGE_KEY_PREFIX = "alook:daemon-update-collapsed"

export function eligibleDaemonUpdateMachines<T extends Pick<MachineSummary, "id" | "status" | "daemonVersion">>(
  machines: readonly T[],
  latestDaemonVersion: string,
): T[] {
  if (!parseReleaseVersion(latestDaemonVersion)) return []
  return machines.filter((machine) => (
    isPresenceOnline(machine.status)
    && isSelfUpdatableDaemonVersion(machine.daemonVersion, latestDaemonVersion)
  ))
}

export async function requestMachineUpdate(machineId: string, options?: ApiRequestOptions): Promise<void> {
  const timeoutSignal = AbortSignal.timeout(MACHINE_UPDATE_REQUEST_TIMEOUT_MS)
  const signal = options?.signal ? AbortSignal.any([options.signal, timeoutSignal]) : timeoutSignal
  try {
    await apiFetch<{ dispatched: true }>(`/api/community/machines/${machineId}/update`, {
      ...options,
      method: "POST",
      signal,
    })
  } catch (error) {
    if (timeoutSignal.aborted && !options?.signal?.aborted) {
      throw new DOMException(
        "Couldn’t confirm the update started. Check the machine before retrying.",
        "TimeoutError",
      )
    }
    throw error
  }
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
): Promise<{
  acceptedMachineIds: string[]
  failedMachineIds: string[]
  failureReasons: Record<string, string>
}> {
  const results = await Promise.allSettled(machineIds.map(async (machineId) => {
    await requestUpdate(machineId)
    return machineId
  }))
  const acceptedMachineIds: string[] = []
  const failedMachineIds: string[] = []
  const failureReasons: Record<string, string> = {}
  results.forEach((result, index) => {
    const machineId = machineIds[index]!
    if (result.status === "fulfilled") acceptedMachineIds.push(machineId)
    else {
      failedMachineIds.push(machineId)
      failureReasons[machineId] = formatMachineUpdateRequestError(result.reason)
    }
  })
  return { acceptedMachineIds, failedMachineIds, failureReasons }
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
  const liveNpmVersionQuery = useQuery(latestDaemonVersionQueryOptions(shouldCheckLiveNpm, origin.run))
  const liveNpmVersion = liveNpmVersionQuery.data?.version
  const latestDaemonVersion = !latestDaemonVersionProp && liveNpmVersion && parseReleaseVersion(liveNpmVersion)
    ? liveNpmVersion
    : candidateLatestVersion

  const machinesQualified = machines.isSuccess
    && machines.data?.complete !== false
    && machines.data?.observed !== false
  const storeEntries = useMachineUpdateSync(queryClient, machines.machines, latestDaemonVersion, {
    enabled: machinesQualified,
  })

  const batchRef = useRef<{ requestId: string; machineIds: Set<string> } | null>(null)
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
    if (!latestDaemonVersion || !parseReleaseVersion(latestDaemonVersion) || storeEntries.size === 0) {
      return onlineEligibleMachines
    }
    const seen = new Set(onlineEligibleMachines.map((machine) => machine.id))
    const preserved = machines.machines.filter((machine) => (
      !seen.has(machine.id)
      && storeEntries.has(machine.id)
      && isSelfUpdatableDaemonVersion(machine.daemonVersion, latestDaemonVersion)
    ))
    return preserved.length > 0 ? [...onlineEligibleMachines, ...preserved] : onlineEligibleMachines
  }, [latestDaemonVersion, machines.machines, onlineEligibleMachines, storeEntries])
  const eligibleMachineIds = useMemo(
    () => eligibleMachines.map((machine) => machine.id),
    [eligibleMachines],
  )
  const update = useMemo(
    () => deriveUserBarUpdateState(extensionState.updateTargetMachineIds, storeEntries),
    [extensionState.updateTargetMachineIds, storeEntries],
  )
  const hasInFlightUpdate = Boolean(
    update && (update.acceptedMachineIds.length > 0 || update.pendingMachineIds.length > 0),
  )
  const hasInFlightUpdateRef = useRef(hasInFlightUpdate)
  useLayoutEffect(() => {
    hasInFlightUpdateRef.current = hasInFlightUpdate
    const eligible = new Set(eligibleMachineIds)
    const batch = batchRef.current
    if (!batch) return
    for (const id of [...batch.machineIds]) {
      if (!eligible.has(id)) {
        batch.machineIds.delete(id)
        clearMachineUpdate(queryClient, id, batch.requestId)
      }
    }
  }, [eligibleMachineIds, hasInFlightUpdate, queryClient])
  useLayoutEffect(() => () => { batchRef.current = null }, [origin.registry, userId])

  const accountScope = useMemo(() => ({ registry: origin.registry, userId }), [origin.registry, userId])
  const previousAccountScope = useRef(accountScope)
  const previousCandidateVersion = useRef(candidateLatestVersion)
  const previousVersion = useRef(latestDaemonVersion)
  useEffect(() => {
    const accountChanged = previousAccountScope.current !== accountScope
    const candidateChanged = previousCandidateVersion.current !== candidateLatestVersion
    const versionChanged = previousVersion.current !== latestDaemonVersion
    previousAccountScope.current = accountScope
    previousCandidateVersion.current = candidateLatestVersion
    previousVersion.current = latestDaemonVersion
    if (candidateChanged && !latestDaemonVersionProp) {
      void queryClient.invalidateQueries({ queryKey: LATEST_DAEMON_VERSION_QUERY_KEY })
    }
    if (accountChanged) {
      clearMachineUpdates(queryClient)
      dispatch({ type: "update.clear" })
      return
    }
    if (versionChanged && !hasInFlightUpdateRef.current) {
      dispatch({ type: "update.clear", preserveActive: hasDocumentUpdate })
    }
  }, [accountScope, candidateLatestVersion, dispatch, hasDocumentUpdate, latestDaemonVersion, latestDaemonVersionProp, queryClient])

  useEffect(() => {
    if (extensionState.active === "update" && !update && !hasDocumentUpdate) {
      dispatch({ type: "extension.close", extension: "update" })
    }
    if (!latestDaemonVersion || !parseReleaseVersion(latestDaemonVersion)) return
    if (!machinesQualified) return
    if (shouldCheckLiveNpm && liveNpmVersionQuery.isPending) return
    if (eligibleMachineIds.length === 0) {
      writeCollapsed(userId, latestDaemonVersion, false)
      dispatch({ type: "update.clear", preserveActive: hasDocumentUpdate })
      return
    }
    dispatch({
      type: "update.sync",
      collapsed: readCollapsed(userId, latestDaemonVersion),
      eligibleMachineIds,
      preserveActive: hasDocumentUpdate,
    })
  }, [dispatch, eligibleMachineIds, extensionState.active, hasDocumentUpdate, latestDaemonVersion, liveNpmVersionQuery.isPending, machinesQualified, shouldCheckLiveNpm, update, userId])

  const collapse = useCallback(() => {
    if (extensionState.updateTargetMachineIds.length > 0 && latestDaemonVersion) {
      writeCollapsed(userId, latestDaemonVersion, true)
    }
    if (extensionState.updateTargetMachineIds.length === 0 && extensionState.active !== "update") return
    dispatch({ type: "update.collapse" })
  }, [dispatch, extensionState.active, extensionState.updateTargetMachineIds.length, latestDaemonVersion, userId])

  const open = useCallback(() => {
    if (extensionState.updateTargetMachineIds.length > 0 && latestDaemonVersion) {
      writeCollapsed(userId, latestDaemonVersion, false)
    }
    if (extensionState.updateTargetMachineIds.length === 0 && !hasDocumentUpdate) return
    dispatch({ type: "update.open", allowAppUpdate: hasDocumentUpdate })
  }, [dispatch, extensionState.updateTargetMachineIds.length, hasDocumentUpdate, latestDaemonVersion, userId])

  const request = useCallback(async () => {
    if (!update || update.pendingMachineIds.length > 0) return
    const machineIds = daemonUpdateRequestMachineIds(update, onlineEligibleMachineIds)
    if (machineIds.length === 0) return
    const token = origin.begin().token
    const authentication = origin.registry!.authenticationView.get()
    origin.assertOwner(token)
    const machinesById = new Map(machines.machines.map((machine) => [machine.id, machine]))
    const requestId = beginMachineUpdates(
      queryClient,
      machineIds.map((id) => ({ id, daemonVersion: machinesById.get(id)?.daemonVersion ?? null })),
    )
    const batch = { requestId, machineIds: new Set(machineIds) }
    batchRef.current = batch
    dispatch({ type: "update.open" })
    const result = await dispatchMachineUpdateRequests(machineIds, requestUpdate)
    try { origin.assertOwner(token) } catch {
      clearMachineUpdates(queryClient, requestId)
      return
    }
    const currentAuthentication = origin.registry!.authenticationView.get()
    if (!currentAuthentication.active || currentAuthentication.generation !== authentication.generation) {
      clearMachineUpdates(queryClient, requestId)
      return
    }
    if (batchRef.current !== batch) return
    const pending = batch.machineIds
    const acceptedMachineIds = result.acceptedMachineIds.filter((id) => pending.has(id))
    const failedMachineIds = result.failedMachineIds.filter((id) => pending.has(id))
    for (const machineId of failedMachineIds) {
      log.warn("daemon update request failed", { machineId })
    }
    settleMachineUpdates(queryClient, requestId, acceptedMachineIds, failedMachineIds, result.failureReasons)
  }, [dispatch, machines.machines, onlineEligibleMachineIds, origin, queryClient, requestUpdate, update])

  return {
    eligibleMachines,
    eligibleMachineIds,
    update,
    collapse,
    open,
    request,
  }
}
