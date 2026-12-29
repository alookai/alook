import type { QueryClient } from "@tanstack/react-query"
import { getCommunityDbRegistry } from "@/lib/community-db/collections"

export const FOREGROUND_RECONCILE_DEDUP_WINDOW_MS = 3_000

type ForegroundPolicyRun = {
  scopeKey: string
  startedAt: number
  completedAt: number | null
  promise: Promise<void>
}

type ForegroundReconcileState = {
  accountId: string | null
  lifecycleGeneration: number
  runs: Map<string, ForegroundPolicyRun>
}

const foregroundReconcileByClient = new WeakMap<QueryClient, ForegroundReconcileState>()

function currentLifecycleIdentity(queryClient: QueryClient) {
  const registry = getCommunityDbRegistry(queryClient)
  return {
    accountId: registry?.accountId ?? null,
    lifecycleGeneration: registry?.runtime.lifecycle.get().generation ?? 0,
  }
}

function getForegroundReconcileState(queryClient: QueryClient, create = false): ForegroundReconcileState | null {
  const identity = currentLifecycleIdentity(queryClient)
  const existing = foregroundReconcileByClient.get(queryClient)
  if (
    existing
    && existing.accountId === identity.accountId
    && existing.lifecycleGeneration === identity.lifecycleGeneration
  ) {
    return existing
  }
  if (!create) {
    if (existing) foregroundReconcileByClient.delete(queryClient)
    return null
  }
  const fresh: ForegroundReconcileState = {
    accountId: identity.accountId,
    lifecycleGeneration: identity.lifecycleGeneration,
    runs: new Map(),
  }
  foregroundReconcileByClient.set(queryClient, fresh)
  return fresh
}

export function noteCommunityWsDisconnect(queryClient: QueryClient) {
  const state = getForegroundReconcileState(queryClient)
  if (!state) return
  for (const [key, run] of state.runs) {
    if (run.completedAt !== null) state.runs.delete(key)
  }
}

export function consumeReconnectBoundaryForegroundRuns(
  queryClient: QueryClient,
  keys: readonly string[],
) {
  const state = getForegroundReconcileState(queryClient)
  if (!state) return
  for (const key of keys) {
    state.runs.delete(key)
  }
}

export function recordForegroundRun(
  queryClient: QueryClient,
  key: string,
  scopeKey: string,
  work: () => Promise<void>,
): Promise<void> {
  const state = getForegroundReconcileState(queryClient, true)!
  const startedAt = Date.now()
  const run: ForegroundPolicyRun = {
    scopeKey,
    startedAt,
    completedAt: null,
    promise: Promise.resolve(),
  }
  const promise = work().then(
    () => {
      if (state.runs.get(key) === run) run.completedAt = Date.now()
    },
    (error: unknown) => {
      if (state.runs.get(key) === run) state.runs.delete(key)
      throw error
    },
  )
  run.promise = promise
  state.runs.set(key, run)
  return promise
}

export function findReusableForegroundRun(
  queryClient: QueryClient,
  key: string,
  scopeKey: string,
): ForegroundPolicyRun | null {
  const state = getForegroundReconcileState(queryClient)
  if (!state) return null
  const run = state.runs.get(key)
  if (!run || run.scopeKey !== scopeKey) return null
  if (run.completedAt === null) return run
  if (Date.now() - run.startedAt <= FOREGROUND_RECONCILE_DEDUP_WINDOW_MS) return run
  state.runs.delete(key)
  return null
}

export async function reuseOrRunForegroundTask(
  queryClient: QueryClient,
  key: string,
  scopeKey: string,
  work: () => Promise<void>,
): Promise<void> {
  const reusable = findReusableForegroundRun(queryClient, key, scopeKey)
  if (reusable) {
    if (reusable.completedAt === null) await reusable.promise
    return
  }
  await work()
}
