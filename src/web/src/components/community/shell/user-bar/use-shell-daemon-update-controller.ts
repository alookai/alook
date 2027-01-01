"use client"

import { useCallback, useEffect, useMemo, useRef, type Dispatch } from "react"
import { useLatestRef } from "@/hooks/use-latest-ref"
import { hasOpenModalOverlay, useOnModalOverlayOpen } from "@/hooks/use-modal-overlay-state"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { useSelector } from "@tanstack/react-store"
import { parseReleaseVersion } from "@alook/shared"
import { useCommunityMutationOrigin } from "@/hooks/community/community-origin"
import { useMachines, type MachineSummary } from "@/hooks/community/use-machines"
import type { ApiRequestOptions } from "@/lib/api/client"
import { webSdk } from "@/lib/alook-sdk"
import { isOwnerSignCancelled, withOwnerSign } from "@/lib/owner-auth/egress-stub"
import { businessSchemaLifecycle, resolveLatestDaemonVersion } from "@/lib/business-schema-lifecycle"
import {
  beginMachineUpdates,
  clearMachineUpdates,
  formatMachineUpdateRequestError,
  getMachineUpdateSnapshot,
  isMachineUpdateActive,
  isOnlineUpdatableMachine,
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
  return machines.filter((machine) => isOnlineUpdatableMachine(machine, latestDaemonVersion))
}

export async function requestMachineUpdate(machineId: string, options?: ApiRequestOptions): Promise<void> {
  const timeoutSignal = AbortSignal.timeout(MACHINE_UPDATE_REQUEST_TIMEOUT_MS)
  const signal = options?.signal ? AbortSignal.any([options.signal, timeoutSignal]) : timeoutSignal
  try {
    await webSdk.machines.updateDaemon(
      machineId,
      withOwnerSign(
        { ...options, signal },
        {
          kind: "control", scope: "machine:update", machineId,
          payload: { type: "machine:update", machineId },
        },
      ),
    )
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

export function daemonUpdateCollapseStorageKey(userId: string, latestDaemonVersion: string): string {
  return `${STORAGE_KEY_PREFIX}:${userId}:${latestDaemonVersion}`
}

function readCollapsed(userId: string, latestDaemonVersion: string): boolean {
  try {
    return window.localStorage.getItem(daemonUpdateCollapseStorageKey(userId, latestDaemonVersion)) === "1"
  } catch {
    return false
  }
}

function writeCollapsed(userId: string, latestDaemonVersion: string, collapsed: boolean): void {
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
    const retryableFailed = update.failedMachineIds.filter((machineId) => eligible.has(machineId))
    if (retryableFailed.length > 0) return retryableFailed
  }
  const active = new Set([...update.acceptedMachineIds, ...update.pendingMachineIds])
  const failed = new Set(update.failedMachineIds)
  return update.targetMachineIds.filter((machineId) => eligible.has(machineId) && !active.has(machineId) && !failed.has(machineId))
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
    else if (!isOwnerSignCancelled(result.reason)) {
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
  latestDaemonVersion: latestDaemonVersionProp,
  requestUpdate = requestMachineUpdate,
}: {
  userId: string
  extensionState: UserBarExtensionState
  dispatch: Dispatch<UserBarExtensionAction>
  latestDaemonVersion?: string
  requestUpdate?: (machineId: string) => Promise<unknown>
}) {
  const queryClient = useQueryClient()
  const liveLatestDaemonVersion = useSelector(businessSchemaLifecycle, (state) => state.latestDaemonVersion)
  const candidateLatestVersion = latestDaemonVersionProp ?? resolveLatestDaemonVersion(liveLatestDaemonVersion)
  const origin = useCommunityMutationOrigin()
  const machines = useMachines()
  const shouldCheckLiveNpm = !latestDaemonVersionProp
    && getAppMode() !== "dev"
    && Boolean(candidateLatestVersion && eligibleDaemonUpdateMachines(machines.machines, candidateLatestVersion).length > 0)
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

  const onlineEligibleMachines = useMemo(
    () => (latestDaemonVersion ? eligibleDaemonUpdateMachines(machines.machines, latestDaemonVersion) : []),
    [latestDaemonVersion, machines.machines],
  )
  const onlineEligibleMachineIds = useMemo(
    () => onlineEligibleMachines.map((machine) => machine.id),
    [onlineEligibleMachines],
  )
  const eligibleMachines = useMemo(() => {
    if (!latestDaemonVersion || storeEntries.size === 0) return onlineEligibleMachines
    const seen = new Set(onlineEligibleMachineIds)
    const preserved = machines.machines.filter((machine) => (
      !seen.has(machine.id)
      && storeEntries.has(machine.id)
      && isSelfUpdatableDaemonVersion(machine.daemonVersion, latestDaemonVersion)
    ))
    return preserved.length > 0 ? [...onlineEligibleMachines, ...preserved] : onlineEligibleMachines
  }, [latestDaemonVersion, machines.machines, onlineEligibleMachineIds, onlineEligibleMachines, storeEntries])
  const eligibleMachineIds = useMemo(
    () => eligibleMachines.map((machine) => machine.id),
    [eligibleMachines],
  )
  const update = useMemo(
    () => deriveUserBarUpdateState(extensionState.updateTargetMachineIds, storeEntries),
    [extensionState.updateTargetMachineIds, storeEntries],
  )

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
    if (versionChanged && ![...getMachineUpdateSnapshot(queryClient).values()].some(isMachineUpdateActive)) {
      dispatch({ type: "update.clear" })
    }
  }, [accountScope, candidateLatestVersion, dispatch, latestDaemonVersion, latestDaemonVersionProp, queryClient])

  useEffect(() => {
    if (extensionState.active === "update" && !update) {
      dispatch({ type: "extension.close", extension: "update" })
    }
    if (!latestDaemonVersion || !parseReleaseVersion(latestDaemonVersion) || !machinesQualified) return
    if (shouldCheckLiveNpm && liveNpmVersionQuery.isPending) return
    if (eligibleMachineIds.length === 0) {
      writeCollapsed(userId, latestDaemonVersion, false)
      dispatch({ type: "update.clear" })
      return
    }
    dispatch({
      type: "update.sync",
      collapsed: hasOpenModalOverlay() || readCollapsed(userId, latestDaemonVersion),
      eligibleMachineIds,
    })
  }, [dispatch, eligibleMachineIds, extensionState.active, latestDaemonVersion, liveNpmVersionQuery.isPending, machinesQualified, shouldCheckLiveNpm, update, userId])

  useOnModalOverlayOpen(extensionState.active === "update", () => {
    dispatch({ type: "update.collapse" })
  })

  const extensionActiveRef = useLatestRef(extensionState.active)
  const hasTargets = extensionState.updateTargetMachineIds.length > 0
  const collapse = useCallback(() => {
    if (hasTargets && latestDaemonVersion) writeCollapsed(userId, latestDaemonVersion, true)
    if (!hasTargets && extensionActiveRef.current !== "update") return
    dispatch({ type: "update.collapse" })
  }, [dispatch, extensionActiveRef, hasTargets, latestDaemonVersion, userId])

  const open = useCallback(() => {
    if (hasTargets && latestDaemonVersion) writeCollapsed(userId, latestDaemonVersion, false)
    if (!hasTargets) return
    dispatch({ type: "update.open" })
  }, [dispatch, hasTargets, latestDaemonVersion, userId])

  const request = useCallback(async () => {
    if (!update || update.pendingMachineIds.length > 0) return
    const machineIds = daemonUpdateRequestMachineIds(update, onlineEligibleMachineIds)
    if (machineIds.length === 0) return
    let token: ReturnType<typeof origin.begin>["token"]
    let authentication: ReturnType<NonNullable<typeof origin.registry>["authenticationView"]["get"]>
    try {
      token = origin.begin().token
      authentication = origin.registry!.authenticationView.get()
      origin.assertOwner(token)
    } catch {
      return
    }
    const machinesById = new Map(machines.machines.map((machine) => [machine.id, machine]))
    const requestId = beginMachineUpdates(
      queryClient,
      machineIds.map((id) => ({ id, daemonVersion: machinesById.get(id)?.daemonVersion ?? null })),
    )
    dispatch({ type: "update.open" })
    const result = await dispatchMachineUpdateRequests(machineIds, requestUpdate)
    try { origin.assertOwner(token) } catch {
      clearMachineUpdates(queryClient, { requestId })
      return
    }
    const currentAuthentication = origin.registry!.authenticationView.get()
    if (!currentAuthentication.active || currentAuthentication.generation !== authentication.generation) {
      clearMachineUpdates(queryClient, { requestId })
      return
    }
    const settledFailed = settleMachineUpdates(
      queryClient,
      requestId,
      result.acceptedMachineIds,
      result.failedMachineIds,
      result.failureReasons,
    )
    for (const machineId of settledFailed) {
      log.warn("daemon update request failed", { machineId })
    }
  }, [dispatch, machines.machines, onlineEligibleMachineIds, origin, queryClient, requestUpdate, update])

  return useMemo(() => ({
    eligibleMachines,
    eligibleMachineIds,
    update,
    collapse,
    open,
    request,
  }), [collapse, eligibleMachineIds, eligibleMachines, open, request, update])
}
