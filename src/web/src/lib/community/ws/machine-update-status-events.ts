import { useCallback, useEffect, useSyncExternalStore } from "react"
import type { QueryClient } from "@tanstack/react-query"
import {
  isPresenceOnline,
  parseReleaseVersion,
  releaseVersionGte,
  SELF_UPDATE_MIN_DAEMON_VERSION,
  type CommunityMachineUpdateStatus,
  type DaemonUpdateStatusCode,
} from "@alook/shared"
import { CLIENT_ERROR_SEMVER_RE } from "@alook/shared/client-errors"
import { reportClientError } from "@alook/shared/client-errors/collector"
import { getErrorMessage, type ApiRequestOptions } from "@/lib/api/client"
import { fetchLatestDaemonVersion } from "@/lib/api/config"
import type { PresenceMachineEventContext } from "./handler-context"

// 30s headroom over daemon DEFAULT_HELPER_TIMEOUT_MS (180_000ms) so real daemon
// failure/rollback status frames arrive before the client fallback timer fires.
export const DAEMON_UPDATE_TIMEOUT_MS = 210_000
export const MACHINE_UPDATE_REQUEST_TIMEOUT_MS = 15_000
export const LATEST_DAEMON_VERSION_QUERY_KEY = ["community", "latest-daemon-version"] as const

const UPDATE_TIMEOUT_REASON = "Update didn’t finish."
const REQUEST_TIMEOUT_REASON = "Couldn’t confirm the update started. Check the machine before retrying."

const DAEMON_UPDATE_STATUS_MESSAGES: Readonly<Record<DaemonUpdateStatusCode, string>> = {
  permission_denied: "Permission denied — check folder permissions or update manually on this machine.",
  not_newer: "The update isn’t ready yet. Wait a minute and try again.",
  npm_not_found: "Required tools weren’t found on this machine. Install Node.js or update manually.",
  network_error: "Network error while downloading the update. Check your connection and try again.",
  helper_timeout: "Update didn’t finish in time. Try again or update manually on this machine.",
  ownership_mismatch: "Alook on this machine restarted before the update started. Try again.",
  node_unsupported: "This machine’s Node.js version is too old for this update.",
  rollback_ready: "Update failed to start and rolled back to the previous version.",
  replacement_failed: "Alook couldn’t restart after updating. Try again or update manually on this machine.",
  minisign_failed: "Update signature check failed. Try again or update manually on this machine.",
  sha256_mismatch: "Update integrity check failed. Try again or update manually on this machine.",
  size_mismatch: "Update download size check failed. Try again or update manually on this machine.",
  downgrade_rejected: "Update was rejected because it is older than the minimum required version.",
  slot_health_failed: "Downloaded update failed its startup health check. Try again or update manually.",
  slot_lock_timeout: "Another update is already in progress on this machine. Wait a moment and try again.",
  helper_started: "Update started.",
  update_failed: "Update didn’t finish. Try again or update manually on this machine.",
}

function isTimeoutError(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { name?: unknown }).name === "TimeoutError"
}

export function formatMachineUpdateRequestError(error: unknown, fallback = "Update didn’t start."): string {
  if (isTimeoutError(error)) return REQUEST_TIMEOUT_REASON
  const message = getErrorMessage(error, fallback).replace(/[\r\n\x00-\x1f]+/g, " ").trim().slice(0, 180)
  return message || fallback
}

export function isSelfUpdatableDaemonVersion(
  currentVersion: string | null | undefined,
  latestVersion: string | null | undefined,
): boolean {
  if (!currentVersion || !latestVersion) return false
  if (!parseReleaseVersion(currentVersion) || !parseReleaseVersion(latestVersion)) return false
  return releaseVersionGte(currentVersion, SELF_UPDATE_MIN_DAEMON_VERSION)
    && !releaseVersionGte(currentVersion, latestVersion)
}

export function isOnlineUpdatableMachine(
  machine: { status?: string | null; daemonVersion?: string | null },
  latestVersion: string | null | undefined,
): boolean {
  return isPresenceOnline(machine.status) && isSelfUpdatableDaemonVersion(machine.daemonVersion, latestVersion)
}

export function latestDaemonVersionQueryOptions(
  enabled: boolean,
  run: <T>(fn: (options: ApiRequestOptions) => Promise<T>) => Promise<T>,
) {
  return {
    queryKey: LATEST_DAEMON_VERSION_QUERY_KEY,
    enabled,
    staleTime: 60_000,
    gcTime: Infinity,
    retry: false,
    queryFn: ({ signal }: { signal: AbortSignal }) =>
      run((options) => fetchLatestDaemonVersion({ ...options, signal })),
  } as const
}

export interface MachineUpdateEntry {
  readonly phase: "pending" | "accepted" | "failed"
  readonly requestId: string
  readonly baselineVersion: string | null
  readonly reason?: string
}

export function isMachineUpdateActive(entry: MachineUpdateEntry | undefined): boolean {
  return entry?.phase === "pending" || entry?.phase === "accepted"
}

interface InternalEntry extends MachineUpdateEntry {
  readonly deadlineMs?: number
  readonly startedAtMs?: number
  readonly outcomeReported?: boolean
}

function sanitizeTelemetryVersion(version: string | null | undefined): string | undefined {
  return typeof version === "string" && version.length <= 32 && CLIENT_ERROR_SEMVER_RE.test(version)
    ? version
    : undefined
}

function reportDaemonUpdateOutcome(
  updateOutcome: "updated" | "failed" | "rolled_back" | "timed_out",
  code: string,
  fromVersion?: string | null,
  toVersion?: string | null,
  startedAtMs?: number,
): void {
  const from = sanitizeTelemetryVersion(fromVersion)
  const to = sanitizeTelemetryVersion(toVersion)
  const rawMs = startedAtMs !== undefined ? Math.round(Math.max(0, nowMonotonic() - startedAtMs)) : undefined
  const durationMs = rawMs !== undefined && Number.isFinite(rawMs) ? Math.min(86_400_000, rawMs) : undefined
  reportClientError("Daemon update outcome", {
    kind: "daemon_update_outcome", boundary: "machine_update", code, noStack: true, breadcrumbs: [], force: true,
    state: { updateOutcome, ...(from ? { fromVersion: from } : {}), ...(to ? { toVersion: to } : {}), ...(durationMs !== undefined ? { durationMs } : {}) },
  })
}

type FailureListener = (machineId: string, reason: string, wasActive: boolean) => void

interface MachineUpdateStore {
  entries: Map<string, InternalEntry>
  snapshot: ReadonlyMap<string, MachineUpdateEntry>
  timer: ReturnType<typeof setTimeout> | null
  listeners: Set<() => void>
  failureListeners: Set<FailureListener>
}

const EMPTY_MAP: ReadonlyMap<string, MachineUpdateEntry> = new Map()
const storesByClient = new WeakMap<QueryClient, MachineUpdateStore>()
let requestSequence = 0

const nextRequestId = () => `mu-${++requestSequence}`
const nowMonotonic = () => (typeof performance !== "undefined" ? performance.now() : Date.now())

function getStore(queryClient: QueryClient, create: true): MachineUpdateStore
function getStore(queryClient: QueryClient, create?: false): MachineUpdateStore | undefined
function getStore(queryClient: QueryClient, create = false): MachineUpdateStore | undefined {
  let store = storesByClient.get(queryClient)
  if (!store && create) {
    store = { entries: new Map(), snapshot: EMPTY_MAP, timer: null, listeners: new Set(), failureListeners: new Set() }
    storesByClient.set(queryClient, store)
  }
  return store
}

function clearStoreTimer(store: MachineUpdateStore): void {
  if (store.timer !== null) {
    clearTimeout(store.timer)
    store.timer = null
  }
}

function commitStore(store: MachineUpdateStore): void {
  store.snapshot = store.entries.size === 0 ? EMPTY_MAP : new Map(store.entries)
  scheduleStoreTimer(store)
  for (const listener of [...store.listeners]) {
    try { listener() } catch {}
  }
}

function notifyFailureListeners(store: MachineUpdateStore, machineId: string, reason: string, wasActive: boolean): void {
  for (const listener of [...store.failureListeners]) {
    try { listener(machineId, reason, wasActive) } catch {}
  }
}

function flushExpiredEntries(store: MachineUpdateStore): void {
  const now = nowMonotonic()
  const timedOut: Array<{ id: string; baselineVersion: string | null; startedAtMs?: number }> = []
  for (const [id, entry] of store.entries) {
    if (entry.phase === "accepted" && entry.deadlineMs !== undefined && entry.deadlineMs <= now) {
      store.entries.set(id, {
        phase: "failed",
        requestId: entry.requestId,
        baselineVersion: entry.baselineVersion,
        startedAtMs: entry.startedAtMs,
        reason: UPDATE_TIMEOUT_REASON,
        outcomeReported: true,
      })
      timedOut.push({ id, baselineVersion: entry.baselineVersion, startedAtMs: entry.startedAtMs })
    }
  }
  if (timedOut.length === 0) return
  commitStore(store)
  for (const item of timedOut) {
    reportDaemonUpdateOutcome("timed_out", "helper_timeout", item.baselineVersion, null, item.startedAtMs)
    notifyFailureListeners(store, item.id, UPDATE_TIMEOUT_REASON, true)
  }
}

function scheduleStoreTimer(store: MachineUpdateStore): void {
  clearStoreTimer(store)
  if (store.listeners.size === 0) return
  let earliest = Infinity
  for (const entry of store.entries.values()) {
    if (entry.phase === "accepted" && entry.deadlineMs !== undefined && entry.deadlineMs < earliest) {
      earliest = entry.deadlineMs
    }
  }
  if (!Number.isFinite(earliest)) return
  store.timer = setTimeout(() => {
    store.timer = null
    flushExpiredEntries(store)
    scheduleStoreTimer(store)
  }, Math.max(0, Math.ceil(earliest - nowMonotonic())))
}

export function getMachineUpdateSnapshot(queryClient: QueryClient): ReadonlyMap<string, MachineUpdateEntry> {
  return getStore(queryClient)?.snapshot ?? EMPTY_MAP
}

export function beginMachineUpdates(
  queryClient: QueryClient,
  targets: readonly { id: string; daemonVersion?: string | null }[],
): string {
  const requestId = nextRequestId()
  if (targets.length === 0) return requestId
  const store = getStore(queryClient, true)
  const startedAtMs = nowMonotonic()
  for (const target of targets) {
    store.entries.set(target.id, { phase: "pending", requestId, baselineVersion: target.daemonVersion ?? null, startedAtMs })
  }
  commitStore(store)
  return requestId
}

export function settleMachineUpdates(
  queryClient: QueryClient,
  requestId: string,
  acceptedIds: readonly string[],
  failedIds: readonly string[],
  failureReasons?: Readonly<Record<string, string>>,
): string[] {
  const store = getStore(queryClient)
  if (!store) return []
  let changed = false
  const settledFailedIds: string[] = []
  const deadlineMs = nowMonotonic() + DAEMON_UPDATE_TIMEOUT_MS
  for (const id of acceptedIds) {
    const current = store.entries.get(id)
    // Never overwrite a machine whose active requestId already failed via WS.
    if (!current || current.requestId !== requestId || current.phase !== "pending") continue
    store.entries.set(id, { phase: "accepted", requestId, baselineVersion: current.baselineVersion, startedAtMs: current.startedAtMs, deadlineMs })
    changed = true
  }
  for (const id of failedIds) {
    const current = store.entries.get(id)
    if (!current || current.requestId !== requestId || current.phase !== "pending") continue
    store.entries.set(id, {
      phase: "failed",
      requestId,
      baselineVersion: current.baselineVersion,
      reason: failureReasons?.[id] ?? "Update didn’t start.",
    })
    settledFailedIds.push(id)
    changed = true
  }
  if (changed) commitStore(store)
  return settledFailedIds
}

export function clearMachineUpdates(
  queryClient: QueryClient,
  filter?: { machineId?: string; requestId?: string },
): void {
  const store = getStore(queryClient)
  if (!store || store.entries.size === 0) return
  if (!filter || (filter.machineId === undefined && filter.requestId === undefined)) {
    store.entries.clear()
    commitStore(store)
    return
  }
  let changed = false
  for (const [id, entry] of store.entries) {
    if (filter.machineId !== undefined && id !== filter.machineId) continue
    if (filter.requestId !== undefined && (entry.requestId !== filter.requestId || entry.phase !== "pending")) continue
    store.entries.delete(id)
    changed = true
  }
  if (changed) commitStore(store)
}

export function reconcileMachineUpdates(
  queryClient: QueryClient,
  machines: readonly { id: string; daemonVersion?: string | null }[],
  latestVersion: string | null | undefined,
): void {
  const store = getStore(queryClient)
  if (!store || store.entries.size === 0) return
  const byId = new Map(machines.map((machine) => [machine.id, machine]))
  const validLatest = Boolean(latestVersion && parseReleaseVersion(latestVersion))
  let changed = false
  for (const [id, entry] of [...store.entries]) {
    const current = byId.get(id)
    if (!current) {
      store.entries.delete(id)
      changed = true
      continue
    }
    const currentVersion = current.daemonVersion
    if (!currentVersion || !parseReleaseVersion(currentVersion)) continue
    const reachedLatest = validLatest && releaseVersionGte(currentVersion, latestVersion!)
    const advancedPastBaseline = Boolean(
      entry.baselineVersion
      && parseReleaseVersion(entry.baselineVersion)
      && currentVersion !== entry.baselineVersion
      && releaseVersionGte(currentVersion, entry.baselineVersion),
    )
    if (reachedLatest || advancedPastBaseline) {
      store.entries.delete(id)
      changed = true
      if (isMachineUpdateActive(entry)) {
        reportDaemonUpdateOutcome("updated", "updated", entry.baselineVersion, currentVersion, entry.startedAtMs)
      }
    }
  }
  if (changed) commitStore(store)
}

export function handleMachineUpdateStatus(
  event: CommunityMachineUpdateStatus,
  { queryClient }: PresenceMachineEventContext,
): void {
  if (event.phase !== "failed" && event.phase !== "rolled_back") return
  const store = getStore(queryClient, true)
  const current = store.entries.get(event.machineId)
  const wasActive = isMachineUpdateActive(current)
  const alreadyReported = current?.phase === "failed" && current.outcomeReported === true
  const reason = DAEMON_UPDATE_STATUS_MESSAGES[event.code] ?? DAEMON_UPDATE_STATUS_MESSAGES.update_failed
  store.entries.set(event.machineId, {
    phase: "failed",
    requestId: current?.requestId ?? nextRequestId(),
    baselineVersion: current?.baselineVersion ?? null,
    startedAtMs: current?.startedAtMs,
    reason,
    outcomeReported: true,
  })
  commitStore(store)
  if (!alreadyReported) {
    reportDaemonUpdateOutcome(
      event.phase === "rolled_back" ? "rolled_back" : "failed",
      event.code,
      current?.baselineVersion ?? null,
      null,
      current?.startedAtMs,
    )
  }
  notifyFailureListeners(store, event.machineId, reason, wasActive)
}

export function useMachineUpdateSync(
  queryClient: QueryClient,
  machines: readonly { id: string; daemonVersion?: string | null }[],
  latestVersion: string | null | undefined,
  options: {
    enabled: boolean
    onFailure?: FailureListener
  },
): ReadonlyMap<string, MachineUpdateEntry> {
  const subscribe = useCallback((onStoreChange: () => void) => {
    const store = getStore(queryClient, true)
    store.listeners.add(onStoreChange)
    flushExpiredEntries(store)
    scheduleStoreTimer(store)
    return () => {
      store.listeners.delete(onStoreChange)
      if (store.listeners.size === 0) clearStoreTimer(store)
    }
  }, [queryClient])
  const getSnapshot = useCallback(() => getMachineUpdateSnapshot(queryClient), [queryClient])
  const entries = useSyncExternalStore(subscribe, getSnapshot, () => EMPTY_MAP)
  const { enabled, onFailure } = options
  useEffect(() => {
    if (enabled) reconcileMachineUpdates(queryClient, machines, latestVersion)
  }, [enabled, latestVersion, machines, queryClient])
  useEffect(() => {
    if (!onFailure) return
    const store = getStore(queryClient, true)
    store.failureListeners.add(onFailure)
    return () => { store.failureListeners.delete(onFailure) }
  }, [onFailure, queryClient])
  return entries
}
