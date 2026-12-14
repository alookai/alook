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
  type RuntimeInstallMethod,
  type RuntimeLatestVersionsResponse,
  type RuntimeUpdateStatus,
} from "@alook/shared"
import { apiFetch, getErrorMessage } from "@/lib/api/client"
import { communityRequestOptions } from "@/lib/community/account-cache-lifecycle"
import { getCommunityDbRegistry } from "@/lib/community-db/collections"
import { captureCommunityLiveSnapshotToken } from "@/lib/community-db/sync"
import { communityKeys } from "@/lib/query-keys"
import { machineName } from "./machine-name"
import type { MachineSummary } from "./machines"
import { visibleRuntimes } from "./runtime-label"

const INSTALL_LABELS: Partial<Readonly<Record<RuntimeInstallMethod, string>>> = {
  npm: "Installed via npm",
  pnpm: "Installed via pnpm",
  brew: "Installed via Homebrew",
  native: "Installed natively",
  app_managed: "Managed by its desktop app",
}

export function formatRuntimeVersion(version: string | null | undefined): string | null {
  const trimmed = version?.trim()
  if (!trimmed) return null
  const p = parseSemver(trimmed)
  if (p) return `v${p.major}.${p.minor}.${p.patch}${p.prerelease.length > 0 ? `-${p.prerelease.join(".")}` : ""}`
  return /^v\d/i.test(trimmed) ? `v${trimmed.slice(1)}` : /^\d/.test(trimmed) ? `v${trimmed}` : trimmed
}

export const formatInstallMethodLabel = (method: RuntimeInstallMethod | null | undefined): string | null =>
  method ? (INSTALL_LABELS[method] ?? null) : null

/** Transient client status only; server `machine.availableRuntimes` is the single source of truth for versions. */
export interface RuntimeUpdateEntry {
  readonly status: "queued" | "updating" | "failed"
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
}

const storesByClient = new WeakMap<QueryClient, Store<RuntimeUpdateStateMap>>()
export const runtimeUpdateKey = (machineId: string, runtimeId: string): string => `${machineId}:${runtimeId}`

export function getRuntimeUpdateStore(queryClient: QueryClient): Store<RuntimeUpdateStateMap> {
  let store = storesByClient.get(queryClient)
  if (!store) storesByClient.set(queryClient, (store = createStore<RuntimeUpdateStateMap>(new Map())))
  return store
}

function pruneStore(queryClient: QueryClient, shouldDelete: (key: string) => boolean): void {
  getRuntimeUpdateStore(queryClient).setState((current) => {
    let next: Map<string, RuntimeUpdateEntry> | null = null
    for (const key of current.keys()) {
      if (!shouldDelete(key)) continue
      next ??= new Map(current)
      next.delete(key)
    }
    return next ?? current
  })
}

export function applyRuntimeUpdateStatusEvent(
  queryClient: QueryClient,
  event: { readonly machineId: string; readonly runtimeId: string; readonly status: RuntimeUpdateStatus; readonly errorMessage?: string },
): void {
  const key = runtimeUpdateKey(event.machineId, event.runtimeId)
  const { status, errorMessage } = event
  if (status === "succeeded") return pruneStore(queryClient, (k) => k === key)
  getRuntimeUpdateStore(queryClient).setState((current) => {
    const next = new Map(current)
    next.set(key, { status, ...(errorMessage ? { errorMessage } : {}) })
    return next
  })
}

export const clearRuntimeUpdatesForMachine = (queryClient: QueryClient, machineId: string): void =>
  pruneStore(queryClient, (key) => key.startsWith(`${machineId}:`))

export function reconcileRuntimeUpdatesFromMachine(
  queryClient: QueryClient,
  machine: { readonly id: string; readonly status?: string | null; readonly availableRuntimes?: readonly (string | CommunityMachineRuntime)[] },
): void {
  if (!isPresenceOnline(machine.status)) return clearRuntimeUpdatesForMachine(queryClient, machine.id)
  const latestVersions = queryClient.getQueryData<RuntimeLatestVersionsResponse>(communityKeys.runtimeLatestVersions())?.versions
  const byId = new Map<string, CommunityMachineRuntime>()
  for (const r of machine.availableRuntimes ?? []) if (typeof r !== "string") byId.set(r.id, r)
  const prefix = `${machine.id}:`
  pruneStore(queryClient, (key) => {
    if (!key.startsWith(prefix)) return false
    const runtime = byId.get(key.slice(prefix.length))
    const latest = runtime ? latestVersions?.[runtime.id] : null
    return !runtime || runtime.status === "unhealthy"
      || (runtime.updateCapability !== undefined && runtime.updateCapability !== "supported")
      || (Boolean(latest) && !hasNewerSemver(runtime.version, latest))
  })
}

export const latestRuntimeVersionsOptions = () =>
  queryOptions<RuntimeLatestVersionsResponse>({
    queryKey: communityKeys.runtimeLatestVersions(),
    queryFn: async ({ client, signal }) => {
      const options = getCommunityDbRegistry(client)
        ? communityRequestOptions(client, captureCommunityLiveSnapshotToken(client), signal)
        : { signal }
      const parsed = RuntimeLatestVersionsResponseSchema.safeParse(await apiFetch<unknown>("/api/community/runtimes/latest-versions", options))
      return parsed.success ? parsed.data : { versions: {}, fetchedAt: new Date().toISOString() }
    },
    staleTime: 20 * 60_000,
    refetchOnWindowFocus: false,
    retry: 1,
  })

export const canTriggerOneClickRuntimeUpdate = (
  runtime: CommunityMachineRuntime,
  options: { readonly machineOnline: boolean; readonly capabilities?: readonly string[] },
): boolean =>
  options.machineOnline
  && runtime.status !== "unhealthy"
  && runtime.updateCapability === "supported"
  && (options.capabilities === undefined || options.capabilities.includes(RUNTIME_UPDATE_CAPABILITY))

export const hasOnlineMachineWithRuntimes = (machines: readonly MachineWithOptionalCapabilities[]): boolean =>
  machines.some((m) =>
    isPresenceOnline(m.status)
    && (m.availableRuntimes?.some((r) => canTriggerOneClickRuntimeUpdate(r, { machineOnline: true, capabilities: m.capabilities })) ?? false),
  )

export function selectUpgradableMachineRuntimes(
  machines: readonly MachineWithOptionalCapabilities[],
  latestVersions: Readonly<Record<string, string | null>> | undefined,
): UpgradableMachineRuntimes[] {
  if (!latestVersions) return []
  return machines
    .filter((m) => isPresenceOnline(m.status))
    .flatMap((machine) => {
      const runtimes = visibleRuntimes(machine.availableRuntimes ?? []).flatMap((runtime) => {
        if (!canTriggerOneClickRuntimeUpdate(runtime, { machineOnline: true, capabilities: machine.capabilities })) return []
        const latestVersion = latestVersions[runtime.id]
        return latestVersion && hasNewerSemver(runtime.version, latestVersion) ? [{ runtime, latestVersion }] : []
      })
      return runtimes.length > 0 ? [{ machine, runtimes }] : []
    })
    .sort((a, b) => machineName(a.machine).localeCompare(machineName(b.machine)))
}

export function selectBatchUpgradableRuntimes(
  entries: readonly UpgradableMachineRuntimes[],
  updateStates?: RuntimeUpdateStateMap,
): { readonly targets: readonly RuntimeUpdateTarget[]; readonly inFlightCount: number } {
  const targets: RuntimeUpdateTarget[] = []
  let inFlightCount = 0
  for (const { machine, runtimes } of entries) {
    for (const { runtime } of runtimes) {
      const status = updateStates?.get(runtimeUpdateKey(machine.id, runtime.id))?.status
      if (status === "queued" || status === "updating") inFlightCount += 1
      else targets.push({ machineId: machine.id, runtimeId: runtime.id })
    }
  }
  return { targets, inFlightCount }
}

export const useRuntimeUpdateStates = (): RuntimeUpdateStateMap =>
  useSelector(getRuntimeUpdateStore(useQueryClient()), (state) => state)

export function useTriggerRuntimeUpdate() {
  const queryClient = useQueryClient()
  const triggerUpdate = useCallback(async (input: RuntimeUpdateTarget) => {
    const existing = getRuntimeUpdateStore(queryClient).get().get(runtimeUpdateKey(input.machineId, input.runtimeId))
    if (existing?.status === "queued" || existing?.status === "updating") return
    applyRuntimeUpdateStatusEvent(queryClient, { ...input, status: "queued" })
    try {
      const options = getCommunityDbRegistry(queryClient)
        ? communityRequestOptions(queryClient, captureCommunityLiveSnapshotToken(queryClient))
        : {}
      await apiFetch(`/api/community/machines/${encodeURIComponent(input.machineId)}/runtimes/${encodeURIComponent(input.runtimeId)}/update`, { ...options, method: "POST" })
    } catch (error) {
      applyRuntimeUpdateStatusEvent(queryClient, {
        ...input,
        status: "failed",
        errorMessage: getErrorMessage(error, "Couldn’t start the update — check this machine is online and try again."),
      })
    }
  }, [queryClient])

  const triggerAllUpdates = useCallback(async (targets: readonly RuntimeUpdateTarget[]) => {
    const state = getRuntimeUpdateStore(queryClient).get()
    const seen = new Set<string>()
    const eligible = targets.filter((t) => {
      const key = runtimeUpdateKey(t.machineId, t.runtimeId)
      if (seen.has(key)) return false
      seen.add(key)
      const status = state.get(key)?.status
      return status !== "queued" && status !== "updating"
    })
    if (eligible.length > 0) await Promise.allSettled(eligible.map((t) => triggerUpdate(t)))
  }, [queryClient, triggerUpdate])

  return { triggerUpdate, triggerAllUpdates }
}
