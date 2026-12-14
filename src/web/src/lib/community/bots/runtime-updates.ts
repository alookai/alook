"use client"

import { useCallback } from "react"
import { queryOptions, useQueryClient, type QueryClient } from "@tanstack/react-query"
import { createStore, type Store } from "@tanstack/store"
import { useSelector } from "@tanstack/react-store"
import { hasNewerSemver, isPresenceOnline, parseSemver, RUNTIME_UPDATE_CAPABILITY, RuntimeLatestVersionsResponseSchema, type CommunityMachineRuntime, type RuntimeInstallMethod, type RuntimeLatestVersionsResponse, type RuntimeUpdateStatus } from "@alook/shared"
import { apiFetch, getErrorMessage } from "@/lib/api/client"
import { communityRequestOptions } from "@/lib/community/account-cache-lifecycle"
import { getCommunityDbRegistry } from "@/lib/community-db/collections"
import { captureCommunityLiveSnapshotToken } from "@/lib/community-db/sync"
import { communityKeys } from "@/lib/query-keys"
import { machineName } from "./machine-name"
import type { MachineSummary } from "./machines"
import { visibleRuntimes } from "./runtime-label"

const INSTALL_LABELS: Partial<Record<RuntimeInstallMethod, string>> = {
  npm: "Installed via npm", pnpm: "Installed via pnpm", brew: "Installed via Homebrew", native: "Installed natively", app_managed: "Managed by its desktop app",
}
export const formatInstallMethodLabel = (m: RuntimeInstallMethod | null | undefined) => (m ? INSTALL_LABELS[m] ?? null : null)
export function formatRuntimeVersion(version: string | null | undefined): string | null {
  const t = version?.trim()
  if (!t) return null
  const p = parseSemver(t)
  return p ? `v${p.major}.${p.minor}.${p.patch}${p.prerelease.length ? `-${p.prerelease.join(".")}` : ""}` : /^v\d/i.test(t) ? `v${t.slice(1)}` : /^\d/.test(t) ? `v${t}` : t
}

export interface RuntimeUpdateEntry { readonly status: "queued" | "updating" | "failed"; readonly errorMessage?: string }
export type RuntimeUpdateStateMap = ReadonlyMap<string, RuntimeUpdateEntry>
export interface MachineWithOptionalCapabilities extends MachineSummary { readonly capabilities?: readonly string[] }
export interface UpgradableMachineRuntimes { readonly machine: MachineWithOptionalCapabilities; readonly runtimes: readonly { readonly runtime: CommunityMachineRuntime; readonly latestVersion: string }[] }
export interface RuntimeUpdateTarget { readonly machineId: string; readonly runtimeId: string }

const storesByClient = new WeakMap<QueryClient, Store<RuntimeUpdateStateMap>>()
export const runtimeUpdateKey = (machineId: string, runtimeId: string) => `${machineId}:${runtimeId}`
export function getRuntimeUpdateStore(client: QueryClient): Store<RuntimeUpdateStateMap> {
  let s = storesByClient.get(client)
  if (!s) storesByClient.set(client, (s = createStore<RuntimeUpdateStateMap>(new Map())))
  return s
}

function pruneStore(client: QueryClient, drop: (key: string) => boolean): void {
  getRuntimeUpdateStore(client).setState((cur) => {
    let next: Map<string, RuntimeUpdateEntry> | null = null
    for (const key of cur.keys()) if (drop(key)) (next ??= new Map(cur)).delete(key)
    return next ?? cur
  })
}

export function applyRuntimeUpdateStatusEvent(
  client: QueryClient,
  { machineId, runtimeId, status, errorMessage }: { readonly machineId: string; readonly runtimeId: string; readonly status: RuntimeUpdateStatus; readonly errorMessage?: string },
): void {
  const key = runtimeUpdateKey(machineId, runtimeId)
  if (status === "succeeded") return pruneStore(client, (k) => k === key)
  getRuntimeUpdateStore(client).setState((cur) => new Map(cur).set(key, { status, ...(errorMessage ? { errorMessage } : {}) }))
}

export const clearRuntimeUpdatesForMachine = (client: QueryClient, machineId: string) => pruneStore(client, (k) => k.startsWith(`${machineId}:`))

export function reconcileRuntimeUpdatesFromMachine(
  client: QueryClient,
  machine: { readonly id: string; readonly status?: string | null; readonly availableRuntimes?: readonly (string | CommunityMachineRuntime)[] },
): void {
  if (!isPresenceOnline(machine.status)) return clearRuntimeUpdatesForMachine(client, machine.id)
  const latestVersions = client.getQueryData<RuntimeLatestVersionsResponse>(communityKeys.runtimeLatestVersions())?.versions
  const byId = new Map((machine.availableRuntimes ?? []).filter((r): r is CommunityMachineRuntime => typeof r !== "string").map((r) => [r.id, r]))
  const prefix = `${machine.id}:`
  pruneStore(client, (key) => {
    if (!key.startsWith(prefix)) return false
    const rt = byId.get(key.slice(prefix.length))
    const latest = rt ? latestVersions?.[rt.id] : null
    return !rt || rt.status === "unhealthy" || (rt.updateCapability !== undefined && rt.updateCapability !== "supported") || (Boolean(latest) && !hasNewerSemver(rt.version, latest))
  })
}

export const latestRuntimeVersionsOptions = () =>
  queryOptions<RuntimeLatestVersionsResponse>({
    queryKey: communityKeys.runtimeLatestVersions(),
    queryFn: async ({ client, signal }) => {
      const opts = getCommunityDbRegistry(client) ? communityRequestOptions(client, captureCommunityLiveSnapshotToken(client), signal) : { signal }
      const parsed = RuntimeLatestVersionsResponseSchema.safeParse(await apiFetch<unknown>("/api/community/runtimes/latest-versions", opts))
      return parsed.success ? parsed.data : { versions: {}, fetchedAt: new Date().toISOString() }
    },
    staleTime: 20 * 60_000,
    refetchOnWindowFocus: false,
    retry: 1,
  })

export const canTriggerOneClickRuntimeUpdate = (rt: CommunityMachineRuntime, opts: { readonly machineOnline: boolean; readonly capabilities?: readonly string[] }) =>
  opts.machineOnline && rt.status !== "unhealthy" && rt.updateCapability === "supported" && (opts.capabilities === undefined || opts.capabilities.includes(RUNTIME_UPDATE_CAPABILITY))

export const hasOnlineMachineWithRuntimes = (machines: readonly MachineWithOptionalCapabilities[]) =>
  machines.some((m) => isPresenceOnline(m.status) && (m.availableRuntimes?.some((r) => canTriggerOneClickRuntimeUpdate(r, { machineOnline: true, capabilities: m.capabilities })) ?? false))

export function selectUpgradableMachineRuntimes(machines: readonly MachineWithOptionalCapabilities[], latestVersions: Readonly<Record<string, string | null>> | undefined): UpgradableMachineRuntimes[] {
  if (!latestVersions) return []
  return machines.filter((m) => isPresenceOnline(m.status)).flatMap((machine) => {
    const runtimes = visibleRuntimes(machine.availableRuntimes ?? []).flatMap((rt) => {
      const latest = latestVersions[rt.id]
      return canTriggerOneClickRuntimeUpdate(rt, { machineOnline: true, capabilities: machine.capabilities }) && latest && hasNewerSemver(rt.version, latest)
        ? [{ runtime: rt, latestVersion: latest }]
        : []
    })
    return runtimes.length > 0 ? [{ machine, runtimes }] : []
  }).sort((a, b) => machineName(a.machine).localeCompare(machineName(b.machine)))
}

export function selectBatchUpgradableRuntimes(entries: readonly UpgradableMachineRuntimes[], states?: RuntimeUpdateStateMap) {
  const targets: RuntimeUpdateTarget[] = []
  let inFlightCount = 0
  for (const { machine, runtimes } of entries) {
    for (const { runtime } of runtimes) {
      const st = states?.get(runtimeUpdateKey(machine.id, runtime.id))?.status
      if (st === "queued" || st === "updating") inFlightCount += 1
      else targets.push({ machineId: machine.id, runtimeId: runtime.id })
    }
  }
  return { targets, inFlightCount }
}

export const useRuntimeUpdateStates = (): RuntimeUpdateStateMap => useSelector(getRuntimeUpdateStore(useQueryClient()), (s) => s)

export function useTriggerRuntimeUpdate() {
  const client = useQueryClient()
  const triggerUpdate = useCallback(async (input: RuntimeUpdateTarget) => {
    const existing = getRuntimeUpdateStore(client).get().get(runtimeUpdateKey(input.machineId, input.runtimeId))
    if (existing?.status === "queued" || existing?.status === "updating") return
    applyRuntimeUpdateStatusEvent(client, { ...input, status: "queued" })
    try {
      const opts = getCommunityDbRegistry(client) ? communityRequestOptions(client, captureCommunityLiveSnapshotToken(client)) : {}
      await apiFetch(`/api/community/machines/${encodeURIComponent(input.machineId)}/runtimes/${encodeURIComponent(input.runtimeId)}/update`, { ...opts, method: "POST" })
    } catch (error) {
      applyRuntimeUpdateStatusEvent(client, { ...input, status: "failed", errorMessage: getErrorMessage(error, "Couldn’t start the update — check this machine is online and try again.") })
    }
  }, [client])

  const triggerAllUpdates = useCallback(async (targets: readonly RuntimeUpdateTarget[]) => {
    const state = getRuntimeUpdateStore(client).get()
    const seen = new Set<string>()
    const eligible = targets.filter((t) => {
      const key = runtimeUpdateKey(t.machineId, t.runtimeId)
      if (seen.has(key)) return false
      seen.add(key)
      const st = state.get(key)?.status
      return st !== "queued" && st !== "updating"
    })
    if (eligible.length > 0) await Promise.allSettled(eligible.map((t) => triggerUpdate(t)))
  }, [client, triggerUpdate])

  return { triggerUpdate, triggerAllUpdates }
}
