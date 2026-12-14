import type { QueryClient } from "@tanstack/react-query"

const MAX_TRACKED_SERVER_TIMESTAMPS = 512
const MAX_TRACKED_PERSISTED_TURNS = 512
const MAX_TRACKED_MISMATCH_RECONCILES = 256
const lastServerUpdatedAtByClient = new WeakMap<QueryClient, Map<string, string>>()
const persistedTurnsByClient = new WeakMap<QueryClient, Map<string, string>>()
const streamMismatchReconcilesByClient = new WeakMap<QueryClient, Map<string, string>>()

function persistedTurnKey(channelId: string, turnId: string): string {
  return `${channelId}\0${turnId}`
}

export function hasRecordedPersistedTurn(
  queryClient: QueryClient,
  channelId: string,
  turnId: string,
): boolean {
  return Boolean(persistedTurnsByClient.get(queryClient)?.has(persistedTurnKey(channelId, turnId)))
}

export function recordPersistedTurn(queryClient: QueryClient, channelId: string, turnId: string): void {
  if (!channelId || !turnId) return
  let map = persistedTurnsByClient.get(queryClient)
  if (!map) {
    map = new Map<string, string>()
    persistedTurnsByClient.set(queryClient, map)
  }
  const key = persistedTurnKey(channelId, turnId)
  map.delete(key)
  map.set(key, channelId)
  if (map.size > MAX_TRACKED_PERSISTED_TURNS) {
    const oldest = map.keys().next().value
    if (oldest) map.delete(oldest)
  }
}

export function markStreamMismatchReconcileOnce(
  queryClient: QueryClient,
  channelId: string,
  turnId: string,
): boolean {
  if (!channelId || !turnId) return false
  let map = streamMismatchReconcilesByClient.get(queryClient)
  if (!map) {
    map = new Map<string, string>()
    streamMismatchReconcilesByClient.set(queryClient, map)
  }
  const key = persistedTurnKey(channelId, turnId)
  if (map.has(key)) return false
  map.set(key, channelId)
  if (map.size > MAX_TRACKED_MISMATCH_RECONCILES) {
    const oldest = map.keys().next().value
    if (oldest) map.delete(oldest)
  }
  return true
}

export function deletePersistedTurnsForChannel(queryClient: QueryClient, channelId: string): void {
  const map = persistedTurnsByClient.get(queryClient)
  if (map) {
    for (const [key, trackedChannelId] of map.entries()) {
      if (trackedChannelId === channelId) map.delete(key)
    }
  }
  const mismatchMap = streamMismatchReconcilesByClient.get(queryClient)
  if (mismatchMap) {
    for (const [key, trackedChannelId] of mismatchMap.entries()) {
      if (trackedChannelId === channelId) mismatchMap.delete(key)
    }
  }
}

export function getLastServerUpdatedAt(
  queryClient: QueryClient | undefined,
  channelId: string,
): string | undefined {
  return queryClient ? lastServerUpdatedAtByClient.get(queryClient)?.get(channelId) : undefined
}

export function recordServerUpdatedAt(
  queryClient: QueryClient,
  channelId: string,
  updatedAt: string | null | undefined,
): void {
  if (!channelId || !updatedAt) return
  let map = lastServerUpdatedAtByClient.get(queryClient)
  if (!map) {
    map = new Map<string, string>()
    lastServerUpdatedAtByClient.set(queryClient, map)
  }
  const prev = map.get(channelId)
  if (!prev || updatedAt > prev) {
    map.delete(channelId)
    map.set(channelId, updatedAt)
    if (map.size > MAX_TRACKED_SERVER_TIMESTAMPS) {
      const oldest = map.keys().next().value
      if (oldest) map.delete(oldest)
    }
  }
}

export function deleteServerUpdatedAt(queryClient: QueryClient, channelId: string): void {
  lastServerUpdatedAtByClient.get(queryClient)?.delete(channelId)
}

export function clearWorkEventClientState(queryClient: QueryClient): void {
  persistedTurnsByClient.delete(queryClient)
  lastServerUpdatedAtByClient.delete(queryClient)
  streamMismatchReconcilesByClient.delete(queryClient)
}
