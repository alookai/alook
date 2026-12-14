"use client"

import { useCallback } from "react"
import { queryOptions, useQueryClient, type QueryClient } from "@tanstack/react-query"
import { createStore, type Store } from "@tanstack/store"
import { useSelector } from "@tanstack/react-store"
import {
  hasNewerSemver,
  isPresenceOnline,
  parseSemver,
  RUNTIME_UPDATE_CAPABILITY,
  RuntimeLatestVersionsResponseSchema,
  type CommunityMachineRuntime,
  type CommunityRuntimeUpdateStatus,
  type RuntimeInstallMethod,
  type RuntimeLatestVersionsResponse,
  type RuntimeUpdateStatus,
} from "@alook/shared"
import { apiFetch, getErrorMessage } from "@/lib/api/client"
import { CommunityApiError } from "@/lib/errors"
import { communityRequestOptions } from "@/lib/community/account-cache-lifecycle"
import { getCommunityDbRegistry } from "@/lib/community-db/collections"
import { captureCommunityLiveSnapshotToken } from "@/lib/community-db/sync"
import { communityKeys } from "@/lib/query-keys"
import { machineName } from "./machine-name"
import type { MachineSummary } from "./machines"
import { visibleRuntimes } from "./runtime-label"

const INSTALL_METHOD_LABELS: Partial<Readonly<Record<RuntimeInstallMethod, string>>> = {
  npm: "Installed via npm",
  pnpm: "Installed via pnpm",
  brew: "Installed via Homebrew",
  native: "Installed natively",
  app_managed: "Managed by its desktop app",
}

export function formatRuntimeVersion(version: string | null | undefined): string | null {
  const trimmed = version?.trim()
  if (!trimmed) return null
  const parsed = parseSemver(trimmed)
  if (parsed) {
    const base = `v${parsed.major}.${parsed.minor}.${parsed.patch}`
    return parsed.prerelease.length > 0 ? `${base}-${parsed.prerelease.join(".")}` : base
  }
  return /^v\d/i.test(trimmed) ? `v${trimmed.slice(1)}` : /^\d/.test(trimmed) ? `v${trimmed}` : trimmed
}

export function formatInstallMethodLabel(
  installMethod: RuntimeInstallMethod | null | undefined,
): string | null {
  return installMethod ? (INSTALL_METHOD_LABELS[installMethod] ?? null) : null
}

const LATEST_VERSIONS_STALE_MS = 20 * 60_000
const STATUS_RANK: Readonly<Record<RuntimeUpdateStatus, number>> = {
  queued: 1,
  updating: 2,
  succeeded: 3,
  failed: 3,
}

export interface RuntimeUpdateEntry {
  readonly status: RuntimeUpdateStatus
  readonly requestId: string | null
  readonly previousVersion?: string
  readonly newVersion?: string
  readonly errorCode?: string
  readonly errorMessage?: string
}

export type RuntimeUpdateStateMap = ReadonlyMap<string, RuntimeUpdateEntry>

export interface MachineWithOptionalCapabilities extends MachineSummary {
  readonly capabilities?: readonly string[]
}

export interface UpgradableMachineRuntimes {
  readonly machine: MachineWithOptionalCapabilities
  readonly runtimes: readonly { readonly runtime: CommunityMachineRuntime; readonly latestVersion: string }[]
}

export interface RuntimeUpdateTarget {
  readonly machineId: string
  readonly runtimeId: string
  readonly previousVersion?: string
}

const storesByClient = new WeakMap<QueryClient, Store<RuntimeUpdateStateMap>>()

export function runtimeUpdateKey(machineId: string, runtimeId: string): string {
  return `${machineId}:${runtimeId}`
}

export function getRuntimeUpdateStore(queryClient: QueryClient): Store<RuntimeUpdateStateMap> {
  let store = storesByClient.get(queryClient)
  if (!store) {
    store = createStore<RuntimeUpdateStateMap>(new Map())
    storesByClient.set(queryClient, store)
  }
  return store
}

export function isRuntimeUpdateEntryExpired(
  entry: RuntimeUpdateEntry | undefined,
  latestVersion?: string | null,
): boolean {
  return (
    entry?.status === "succeeded"
    && Boolean(latestVersion)
    && Boolean(entry.newVersion)
    && hasNewerSemver(entry.newVersion, latestVersion)
  )
}

export function getRuntimeUpdateEntry(
  states: RuntimeUpdateStateMap | undefined,
  machineId: string | undefined,
  runtimeId: string,
  latestVersion?: string | null,
): RuntimeUpdateEntry | undefined {
  const entry = states && machineId ? states.get(runtimeUpdateKey(machineId, runtimeId)) : undefined
  return isRuntimeUpdateEntryExpired(entry, latestVersion) ? undefined : entry
}

export function applyRuntimeUpdateStatusEvent(
  queryClient: QueryClient,
  event: {
    readonly type?: CommunityRuntimeUpdateStatus["type"]
    readonly machineId: string
    readonly runtimeId: string
    readonly requestId: string | null
    readonly status: RuntimeUpdateStatus
    readonly previousVersion?: string
    readonly newVersion?: string
    readonly errorCode?: string
    readonly errorMessage?: string
  },
): void {
  const key = runtimeUpdateKey(event.machineId, event.runtimeId)
  getRuntimeUpdateStore(queryClient).setState((current) => {
    const existing = current.get(key)
    const sameRequest = existing !== undefined && existing.requestId !== null && existing.requestId === event.requestId
    if (existing) {
      if (sameRequest && STATUS_RANK[event.status] < STATUS_RANK[existing.status]) return current
      if (
        !sameRequest
        && existing.requestId !== null
        && (existing.status === "queued" || existing.status === "updating")
        && (event.status === "succeeded" || event.status === "failed")
        && event.requestId !== null
      ) {
        return current
      }
    }
    const isNewRequest =
      existing !== undefined
      && !sameRequest
      && (existing.requestId !== null || (event.status === "queued" && existing.status !== "queued"))
    const next = new Map(current)
    next.set(key, {
      status: event.status,
      requestId: event.requestId ?? (event.status === "queued" ? null : (existing?.requestId ?? null)),
      previousVersion: isNewRequest ? event.previousVersion : (event.previousVersion ?? existing?.previousVersion),
      newVersion: isNewRequest ? event.newVersion : (event.newVersion ?? existing?.newVersion),
      errorCode: event.errorCode,
      errorMessage: event.errorMessage,
    })
    return next
  })
}

export function clearRuntimeUpdateEntry(queryClient: QueryClient, machineId: string, runtimeId: string): void {
  const key = runtimeUpdateKey(machineId, runtimeId)
  getRuntimeUpdateStore(queryClient).setState((current) => {
    if (!current.has(key)) return current
    const next = new Map(current)
    next.delete(key)
    return next
  })
}

export function clearRuntimeUpdatesForMachine(queryClient: QueryClient, machineId: string): void {
  const prefix = `${machineId}:`
  getRuntimeUpdateStore(queryClient).setState((current) => {
    if (![...current.keys()].some((key) => key.startsWith(prefix))) return current
    const next = new Map(current)
    for (const key of next.keys()) if (key.startsWith(prefix)) next.delete(key)
    return next
  })
}

export function clearSucceededRuntimeUpdates(queryClient: QueryClient): void {
  getRuntimeUpdateStore(queryClient).setState((current) => {
    let next: Map<string, RuntimeUpdateEntry> | null = null
    for (const [key, entry] of current.entries()) {
      if (entry.status !== "succeeded") continue
      next ??= new Map(current)
      next.delete(key)
    }
    return next ?? current
  })
}

export function clearInFlightRuntimeUpdatesForMachine(queryClient: QueryClient, machineId: string): void {
  const prefix = `${machineId}:`
  getRuntimeUpdateStore(queryClient).setState((current) => {
    let next: Map<string, RuntimeUpdateEntry> | null = null
    for (const [key, entry] of current.entries()) {
      if (!key.startsWith(prefix)) continue
      if (entry.status !== "queued" && entry.status !== "updating") continue
      next ??= new Map(current)
      next.delete(key)
    }
    return next ?? current
  })
}

export function reconcileRuntimeUpdatesFromMachine(
  queryClient: QueryClient,
  machine: {
    readonly id: string
    readonly status?: string | null
    readonly availableRuntimes?: readonly (string | CommunityMachineRuntime)[]
  },
): void {
  if (!isPresenceOnline(machine.status)) {
    clearInFlightRuntimeUpdatesForMachine(queryClient, machine.id)
    return
  }
  const prefix = `${machine.id}:`
  getRuntimeUpdateStore(queryClient).setState((current) => {
    let next: Map<string, RuntimeUpdateEntry> | null = null
    const runtimesById = new Map<string, CommunityMachineRuntime>()
    for (const runtime of machine.availableRuntimes ?? []) {
      if (typeof runtime !== "string") runtimesById.set(runtime.id, runtime)
    }
    for (const [key, entry] of current.entries()) {
      if (!key.startsWith(prefix)) continue
      if (entry.status !== "queued" && entry.status !== "updating") continue
      const runtimeId = key.slice(prefix.length)
      const runtime = runtimesById.get(runtimeId)
      if (
        !runtime
        || runtime.status === "unhealthy"
        || (runtime.updateCapability !== undefined && runtime.updateCapability !== "supported")
      ) {
        next ??= new Map(current)
        next.delete(key)
        continue
      }
      const incomingVersion = runtime.version?.trim()
      const prevVersion = entry.previousVersion?.trim()
      if (incomingVersion && prevVersion && incomingVersion !== prevVersion) {
        next ??= new Map(current)
        next.set(key, {
          ...entry,
          status: "succeeded",
          newVersion: incomingVersion,
          errorCode: undefined,
          errorMessage: undefined,
        })
      }
    }
    return next ?? current
  })
}

export const latestRuntimeVersionsOptions = () =>
  queryOptions<RuntimeLatestVersionsResponse>({
    queryKey: communityKeys.runtimeLatestVersions(),
    queryFn: async ({ client, signal }) => {
      const options = getCommunityDbRegistry(client)
        ? communityRequestOptions(client, captureCommunityLiveSnapshotToken(client), signal)
        : { signal }
      const raw = await apiFetch<unknown>("/api/community/runtimes/latest-versions", options)
      const parsed = RuntimeLatestVersionsResponseSchema.safeParse(raw)
      return parsed.success ? parsed.data : { versions: {}, fetchedAt: new Date().toISOString() }
    },
    staleTime: LATEST_VERSIONS_STALE_MS,
    refetchOnWindowFocus: false,
    retry: 1,
  })

export function canTriggerOneClickRuntimeUpdate(
  runtime: CommunityMachineRuntime,
  options: { readonly machineOnline: boolean; readonly capabilities?: readonly string[] },
): boolean {
  if (!options.machineOnline || runtime.status === "unhealthy" || runtime.updateCapability !== "supported") {
    return false
  }
  return options.capabilities === undefined || options.capabilities.includes(RUNTIME_UPDATE_CAPABILITY)
}

export function hasOnlineMachineWithRuntimes(machines: readonly MachineWithOptionalCapabilities[]): boolean {
  return machines.some(
    (machine) =>
      isPresenceOnline(machine.status)
      && (machine.availableRuntimes?.some((runtime) =>
        canTriggerOneClickRuntimeUpdate(runtime, { machineOnline: true, capabilities: machine.capabilities }),
      ) ?? false),
  )
}

export function selectUpgradableMachineRuntimes(
  machines: readonly MachineWithOptionalCapabilities[],
  latestVersions: Readonly<Record<string, string | null>> | undefined,
): UpgradableMachineRuntimes[] {
  if (!latestVersions) return []
  const entries: UpgradableMachineRuntimes[] = []
  for (const machine of machines) {
    if (!isPresenceOnline(machine.status)) continue
    const runtimes = visibleRuntimes(machine.availableRuntimes ?? []).flatMap((runtime) => {
      if (!canTriggerOneClickRuntimeUpdate(runtime, { machineOnline: true, capabilities: machine.capabilities })) {
        return []
      }
      const latestVersion = latestVersions[runtime.id]
      return latestVersion && hasNewerSemver(runtime.version, latestVersion)
        ? [{ runtime, latestVersion }]
        : []
    })
    if (runtimes.length > 0) entries.push({ machine, runtimes })
  }
  return entries.sort((a, b) => machineName(a.machine).localeCompare(machineName(b.machine)))
}

export function countUpgradableRuntimes(entries: readonly UpgradableMachineRuntimes[]): number {
  return entries.reduce((total, entry) => total + entry.runtimes.length, 0)
}

export function selectBatchUpgradableRuntimes(
  entries: readonly UpgradableMachineRuntimes[],
  updateStates?: RuntimeUpdateStateMap,
): { readonly targets: readonly RuntimeUpdateTarget[]; readonly inFlightCount: number } {
  const targets: RuntimeUpdateTarget[] = []
  let inFlightCount = 0
  for (const { machine, runtimes } of entries) {
    for (const { runtime, latestVersion } of runtimes) {
      const status = getRuntimeUpdateEntry(updateStates, machine.id, runtime.id, latestVersion)?.status
      if (status === "queued" || status === "updating") inFlightCount += 1
      else if (status !== "succeeded") {
        targets.push({ machineId: machine.id, runtimeId: runtime.id, previousVersion: runtime.version })
      }
    }
  }
  return { targets, inFlightCount }
}

export function useRuntimeUpdateStates(): RuntimeUpdateStateMap {
  return useSelector(getRuntimeUpdateStore(useQueryClient()), (state) => state)
}

export function useTriggerRuntimeUpdate(): {
  triggerUpdate: (input: RuntimeUpdateTarget) => Promise<void>
  triggerAllUpdates: (targets: readonly RuntimeUpdateTarget[]) => Promise<void>
  clearCompletedUpdate: (machineId: string, runtimeId: string) => void
  clearCompletedUpdates: () => void
} {
  const queryClient = useQueryClient()

  const triggerUpdate = useCallback(async (input: RuntimeUpdateTarget) => {
    const existing = getRuntimeUpdateEntry(getRuntimeUpdateStore(queryClient).get(), input.machineId, input.runtimeId)
    if (existing?.status === "queued" || existing?.status === "updating") return
    applyRuntimeUpdateStatusEvent(queryClient, {
      machineId: input.machineId,
      runtimeId: input.runtimeId,
      requestId: null,
      status: "queued",
      previousVersion: input.previousVersion,
    })
    try {
      const options = getCommunityDbRegistry(queryClient)
        ? communityRequestOptions(queryClient, captureCommunityLiveSnapshotToken(queryClient))
        : {}
      const result = await apiFetch<{ readonly requestId: string }>(
        `/api/community/machines/${encodeURIComponent(input.machineId)}/runtimes/${encodeURIComponent(input.runtimeId)}/update`,
        { ...options, method: "POST" },
      )
      applyRuntimeUpdateStatusEvent(queryClient, {
        machineId: input.machineId,
        runtimeId: input.runtimeId,
        requestId: result.requestId,
        status: "queued",
        previousVersion: input.previousVersion,
      })
    } catch (error) {
      applyRuntimeUpdateStatusEvent(queryClient, {
        machineId: input.machineId,
        runtimeId: input.runtimeId,
        requestId: null,
        status: "failed",
        errorCode: error instanceof CommunityApiError ? error.code : undefined,
        errorMessage: getErrorMessage(error, "Couldn’t start the update — check this machine is online and try again."),
      })
    }
  }, [queryClient])

  const triggerAllUpdates = useCallback(async (targets: readonly RuntimeUpdateTarget[]) => {
    const state = getRuntimeUpdateStore(queryClient).get()
    const latestVersions = queryClient.getQueryData<RuntimeLatestVersionsResponse>(
      communityKeys.runtimeLatestVersions(),
    )?.versions
    const seen = new Set<string>()
    const eligible = targets.filter((target) => {
      const key = runtimeUpdateKey(target.machineId, target.runtimeId)
      if (seen.has(key)) return false
      seen.add(key)
      const status = getRuntimeUpdateEntry(
        state,
        target.machineId,
        target.runtimeId,
        latestVersions?.[target.runtimeId],
      )?.status
      return status !== "queued" && status !== "updating" && status !== "succeeded"
    })
    if (eligible.length > 0) await Promise.allSettled(eligible.map(triggerUpdate))
  }, [queryClient, triggerUpdate])

  const clearCompletedUpdate = useCallback((machineId: string, runtimeId: string) => {
    if (getRuntimeUpdateEntry(getRuntimeUpdateStore(queryClient).get(), machineId, runtimeId)?.status === "succeeded") {
      clearRuntimeUpdateEntry(queryClient, machineId, runtimeId)
    }
  }, [queryClient])

  const clearCompletedUpdates = useCallback(() => {
    clearSucceededRuntimeUpdates(queryClient)
  }, [queryClient])

  return { triggerUpdate, triggerAllUpdates, clearCompletedUpdate, clearCompletedUpdates }
}
