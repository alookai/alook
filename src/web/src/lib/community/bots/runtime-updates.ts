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

const INSTALL_LABELS: Partial<Record<RuntimeInstallMethod, string>> = {
  npm: "Installed via npm",
  pnpm: "Installed via pnpm",
  brew: "Installed via Homebrew",
  native: "Installed natively",
  app_managed: "Managed by its desktop app",
}

const MANUAL_BREW_COMMANDS: Readonly<Record<string, string>> = {
  claude: "brew upgrade --cask claude-code",
  "codex-cli": "brew upgrade codex",
  opencode: "brew upgrade opencode",
}

const MANUAL_NPM_COMMANDS: Readonly<Record<string, string>> = {
  claude: "npm install -g @anthropic-ai/claude-code@latest",
  "codex-cli": "npm install -g @openai/codex@latest",
  opencode: "npm install -g opencode-ai@latest",
  pi: "npm install -g @earendil-works/pi-coding-agent@latest",
}

export function getManualRuntimeUpdateCommand(
  runtimeId: string,
  installMethod: RuntimeInstallMethod | null | undefined,
): string | null {
  if (installMethod === "brew" && MANUAL_BREW_COMMANDS[runtimeId]) {
    return MANUAL_BREW_COMMANDS[runtimeId]
  }
  return MANUAL_NPM_COMMANDS[runtimeId] ?? null
}

/** Aligned with daemon's 150s update timeout so dropped terminal WS frames cannot wedge Updating… forever. */
export const RUNTIME_UPDATE_IN_FLIGHT_STALE_MS = 180_000

const STATUS_RANK: Readonly<Record<RuntimeUpdateStatus, number>> = {
  queued: 1,
  updating: 2,
  succeeded: 3,
  failed: 3,
}

export function formatInstallMethodLabel(method: RuntimeInstallMethod | null | undefined): string | null {
  return method ? (INSTALL_LABELS[method] ?? null) : null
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

/** Transient client status; server `machine.availableRuntimes` remains the source of truth for versions. */
export interface RuntimeUpdateEntry {
  readonly status: RuntimeUpdateStatus
  readonly requestId: string | null
  readonly updatedAt: number
  readonly newVersion?: string
  readonly errorMessage?: string
}

export type RuntimeUpdateStateMap = ReadonlyMap<string, RuntimeUpdateEntry>

export interface MachineWithOptionalCapabilities extends MachineSummary {
  readonly capabilities?: readonly string[]
}

export interface UpgradableMachineRuntimes {
  readonly machine: MachineWithOptionalCapabilities
  readonly runtimes: readonly {
    readonly runtime: CommunityMachineRuntime
    readonly latestVersion: string
  }[]
}

export interface RuntimeUpdateTarget {
  readonly machineId: string
  readonly runtimeId: string
}

const storesByClient = new WeakMap<QueryClient, Store<RuntimeUpdateStateMap>>()
const expiryTimersByClient = new WeakMap<QueryClient, Map<string, ReturnType<typeof setTimeout>>>()

function clearExpiryTimer(client: QueryClient, key: string): void {
  const timers = expiryTimersByClient.get(client)
  const existing = timers?.get(key)
  if (!existing) return
  clearTimeout(existing)
  timers?.delete(key)
}

function scheduleInFlightExpiry(client: QueryClient, key: string, updatedAt: number): void {
  clearExpiryTimer(client, key)
  let timers = expiryTimersByClient.get(client)
  if (!timers) {
    timers = new Map()
    expiryTimersByClient.set(client, timers)
  }
  const handle = setTimeout(() => {
    timers?.delete(key)
    pruneStore(
      client,
      (k, entry) =>
        k === key
        && entry.updatedAt === updatedAt
        && (entry.status === "queued" || entry.status === "updating"),
    )
  }, RUNTIME_UPDATE_IN_FLIGHT_STALE_MS + 1)
  if (typeof handle === "object" && handle !== null && "unref" in handle) {
    (handle as { unref?: () => void }).unref?.()
  }
  timers.set(key, handle)
}

export function runtimeUpdateKey(machineId: string, runtimeId: string): string {
  return `${machineId}:${runtimeId}`
}

export function getRuntimeUpdateStore(client: QueryClient): Store<RuntimeUpdateStateMap> {
  let store = storesByClient.get(client)
  if (!store) {
    store = createStore<RuntimeUpdateStateMap>(new Map())
    storesByClient.set(client, store)
  }
  return store
}

export function isEntryStaleInFlight(
  entry: RuntimeUpdateEntry | undefined,
  now: number = Date.now(),
): boolean {
  return (
    (entry?.status === "queued" || entry?.status === "updating")
    && now - entry.updatedAt > RUNTIME_UPDATE_IN_FLIGHT_STALE_MS
  )
}

export function isEntryStaleSucceeded(
  entry: RuntimeUpdateEntry | undefined,
  latestVersion?: string | null,
): boolean {
  return (
    entry?.status === "succeeded"
    && Boolean(entry.newVersion)
    && Boolean(latestVersion)
    && hasNewerSemver(entry.newVersion, latestVersion)
  )
}

export function getRuntimeUpdateEntry(
  states: RuntimeUpdateStateMap | undefined,
  machineId: string | undefined,
  runtimeId: string,
  latestVersion?: string | null,
  now: number = Date.now(),
): RuntimeUpdateEntry | undefined {
  const entry = states && machineId ? states.get(runtimeUpdateKey(machineId, runtimeId)) : undefined
  if (isEntryStaleInFlight(entry, now) || isEntryStaleSucceeded(entry, latestVersion)) return undefined
  return entry
}

function pruneStore(client: QueryClient, drop: (key: string, entry: RuntimeUpdateEntry) => boolean): void {
  getRuntimeUpdateStore(client).setState((current) => {
    let next: Map<string, RuntimeUpdateEntry> | null = null
    for (const [key, entry] of current.entries()) {
      if (!drop(key, entry)) continue
      clearExpiryTimer(client, key)
      next ??= new Map(current)
      next.delete(key)
    }
    return next ?? current
  })
}

export function applyRuntimeUpdateStatusEvent(
  client: QueryClient,
  event: {
    readonly machineId: string
    readonly runtimeId: string
    readonly requestId?: string | null
    readonly status: RuntimeUpdateStatus
    readonly newVersion?: string
    readonly errorMessage?: string
  },
): void {
  const key = runtimeUpdateKey(event.machineId, event.runtimeId)
  const incomingRequestId = event.requestId ?? null
  const now = Date.now()
  let written = false
  getRuntimeUpdateStore(client).setState((current) => {
    const existing = current.get(key)
    if (existing && !isEntryStaleInFlight(existing, now)) {
      const sameRequest = existing.requestId !== null && existing.requestId === incomingRequestId
      if (sameRequest && STATUS_RANK[event.status] < STATUS_RANK[existing.status]) {
        return current
      }
      if (
        !sameRequest
        && existing.requestId !== null
        && incomingRequestId !== null
        && (existing.status === "queued" || existing.status === "updating")
        && (event.status === "succeeded" || event.status === "failed")
      ) {
        return current
      }
    }
    written = true
    const next = new Map(current)
    next.set(key, {
      status: event.status,
      requestId: incomingRequestId ?? (event.status === "queued" ? null : (existing?.requestId ?? null)),
      updatedAt: now,
      ...(event.newVersion ? { newVersion: event.newVersion } : {}),
      ...(event.errorMessage ? { errorMessage: event.errorMessage } : {}),
    })
    return next
  })
  if (written) {
    if (event.status === "queued" || event.status === "updating") {
      scheduleInFlightExpiry(client, key, now)
    } else {
      clearExpiryTimer(client, key)
    }
  }
}

export function clearRuntimeUpdatesForMachine(client: QueryClient, machineId: string): void {
  pruneStore(client, (key) => key.startsWith(`${machineId}:`))
}

export function reconcileRuntimeUpdatesFromMachine(
  client: QueryClient,
  machine: {
    readonly id: string
    readonly status?: string | null
    readonly availableRuntimes?: readonly (string | CommunityMachineRuntime)[]
  },
): void {
  if (!isPresenceOnline(machine.status)) {
    clearRuntimeUpdatesForMachine(client, machine.id)
    return
  }
  const latestVersions = client.getQueryData<RuntimeLatestVersionsResponse>(
    communityKeys.runtimeLatestVersions(),
  )?.versions
  const byId = new Map(
    (machine.availableRuntimes ?? [])
      .filter((r): r is CommunityMachineRuntime => typeof r !== "string")
      .map((r) => [r.id, r]),
  )
  const prefix = `${machine.id}:`
  const now = Date.now()
  pruneStore(client, (key, entry) => {
    if (!key.startsWith(prefix)) return false
    if (isEntryStaleInFlight(entry, now)) return true
    const rt = byId.get(key.slice(prefix.length))
    const latest = rt ? latestVersions?.[rt.id] : null
    return (
      !rt
      || rt.status === "unhealthy"
      || (rt.updateCapability !== undefined && rt.updateCapability !== "supported")
      || (Boolean(latest) && !hasNewerSemver(rt.version, latest))
    )
  })
}

export const latestRuntimeVersionsOptions = () =>
  queryOptions<RuntimeLatestVersionsResponse>({
    queryKey: communityKeys.runtimeLatestVersions(),
    queryFn: async ({ client, signal }) => {
      const opts = getCommunityDbRegistry(client)
        ? communityRequestOptions(client, captureCommunityLiveSnapshotToken(client), signal)
        : { signal }
      const parsed = RuntimeLatestVersionsResponseSchema.safeParse(
        await apiFetch<unknown>("/api/community/runtimes/latest-versions", opts),
      )
      return parsed.success ? parsed.data : { versions: {}, fetchedAt: new Date().toISOString() }
    },
    staleTime: 20 * 60_000,
    refetchOnWindowFocus: false,
    retry: 1,
  })

export function canTriggerOneClickRuntimeUpdate(
  runtime: CommunityMachineRuntime,
  opts: { readonly machineOnline: boolean; readonly capabilities?: readonly string[] },
): boolean {
  return (
    opts.machineOnline
    && runtime.status !== "unhealthy"
    && runtime.updateCapability === "supported"
    && (opts.capabilities === undefined || opts.capabilities.includes(RUNTIME_UPDATE_CAPABILITY))
  )
}

export function canShowManualRuntimeUpdate(
  runtime: CommunityMachineRuntime,
  opts: { readonly machineOnline: boolean },
): boolean {
  return (
    opts.machineOnline
    && runtime.status !== "unhealthy"
    && runtime.updateCapability === "manual"
    && getManualRuntimeUpdateCommand(runtime.id, runtime.installMethod) !== null
  )
}

export function hasOnlineMachineWithRuntimes(
  machines: readonly MachineWithOptionalCapabilities[],
  options?: { readonly includeManual?: boolean },
): boolean {
  return machines.some(
    (machine) =>
      isPresenceOnline(machine.status)
      && (machine.availableRuntimes?.some(
        (runtime) =>
          canTriggerOneClickRuntimeUpdate(runtime, { machineOnline: true, capabilities: machine.capabilities })
          || (Boolean(options?.includeManual) && canShowManualRuntimeUpdate(runtime, { machineOnline: true })),
      ) ?? false),
  )
}

export function selectUpgradableMachineRuntimes(
  machines: readonly MachineWithOptionalCapabilities[],
  latestVersions: Readonly<Record<string, string | null>> | undefined,
): UpgradableMachineRuntimes[] {
  if (!latestVersions) return []
  return machines
    .filter((machine) => isPresenceOnline(machine.status))
    .flatMap((machine) => {
      const runtimes = visibleRuntimes(machine.availableRuntimes ?? []).flatMap((runtime) => {
        const latest = latestVersions[runtime.id]
        return canTriggerOneClickRuntimeUpdate(runtime, { machineOnline: true, capabilities: machine.capabilities })
          && latest
          && hasNewerSemver(runtime.version, latest)
          ? [{ runtime, latestVersion: latest }]
          : []
      })
      return runtimes.length > 0 ? [{ machine, runtimes }] : []
    })
    .sort((a, b) => machineName(a.machine).localeCompare(machineName(b.machine)))
}

export function selectBatchUpgradableRuntimes(
  entries: readonly UpgradableMachineRuntimes[],
  states?: RuntimeUpdateStateMap,
): { readonly targets: readonly RuntimeUpdateTarget[]; readonly inFlightCount: number } {
  const targets: RuntimeUpdateTarget[] = []
  let inFlightCount = 0
  for (const { machine, runtimes } of entries) {
    for (const { runtime, latestVersion } of runtimes) {
      const status = getRuntimeUpdateEntry(states, machine.id, runtime.id, latestVersion)?.status
      if (status === "queued" || status === "updating") inFlightCount += 1
      else if (status !== "succeeded") targets.push({ machineId: machine.id, runtimeId: runtime.id })
    }
  }
  return { targets, inFlightCount }
}

export function useRuntimeUpdateStates(): RuntimeUpdateStateMap {
  return useSelector(getRuntimeUpdateStore(useQueryClient()), (state) => state)
}

export function useTriggerRuntimeUpdate() {
  const client = useQueryClient()

  const triggerUpdate = useCallback(async (input: RuntimeUpdateTarget) => {
    const existing = getRuntimeUpdateEntry(getRuntimeUpdateStore(client).get(), input.machineId, input.runtimeId)
    if (existing?.status === "queued" || existing?.status === "updating") return
    applyRuntimeUpdateStatusEvent(client, { ...input, requestId: null, status: "queued" })
    try {
      const opts = getCommunityDbRegistry(client)
        ? communityRequestOptions(client, captureCommunityLiveSnapshotToken(client))
        : {}
      const result = await apiFetch<{ readonly requestId?: string }>(
        `/api/community/machines/${encodeURIComponent(input.machineId)}/runtimes/${encodeURIComponent(input.runtimeId)}/update`,
        { ...opts, method: "POST" },
      )
      applyRuntimeUpdateStatusEvent(client, {
        ...input,
        requestId: result?.requestId ?? null,
        status: "queued",
      })
    } catch (error) {
      applyRuntimeUpdateStatusEvent(client, {
        ...input,
        requestId: null,
        status: "failed",
        errorMessage: getErrorMessage(error, "Couldn’t start the update — check this machine is online and try again."),
      })
    }
  }, [client])

  const triggerAllUpdates = useCallback(async (targets: readonly RuntimeUpdateTarget[]) => {
    const state = getRuntimeUpdateStore(client).get()
    const latestVersions = client.getQueryData<RuntimeLatestVersionsResponse>(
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
    if (eligible.length > 0) {
      await Promise.allSettled(eligible.map((target) => triggerUpdate(target)))
    }
  }, [client, triggerUpdate])

  return { triggerUpdate, triggerAllUpdates }
}
