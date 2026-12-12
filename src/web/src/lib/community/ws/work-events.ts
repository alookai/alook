import type { QueryClient } from "@tanstack/react-query"
import {
  WORK_TURN_NONCE_PREFIX,
  type CommunityWorkStream,
  type CommunityWorkThreadUpdated,
  type LocalBridgeWorkFrame,
  type WorkProjectSummary,
  type WorkThreadStatus,
  type WorkThreadSummary,
} from "@alook/shared"
import { getCommunityDbRegistry } from "@/lib/community-db/collections"
import { retireCommunityChannelReading } from "@/lib/community-db/sync"
import { reconcileFocusedMessageQueries } from "@/lib/community/messages/message-reconcile"
import { communityKeys } from "@/lib/query-keys"
import {
  applyLocalWorkTurnDone,
  applyWorkStreamEvent,
  clearWorkLiveTurn,
  getWorkLiveTurn,
  getWorkPendingTerminalTurns,
  isEmptyLocalTerminalTurn,
  isWorkTurnEnded,
  markWorkLiveTurnCloudSynced,
  patchWorkLiveTurnMeta,
} from "@/stores/community/work-stream"

export type WorkThreadsListData = {
  projects: WorkProjectSummary[]
  threads: WorkThreadSummary[]
}

const MAX_TRACKED_SERVER_TIMESTAMPS = 512
const lastServerUpdatedAtByClient = new WeakMap<QueryClient, Map<string, string>>()

function getLastServerUpdatedAt(queryClient: QueryClient | undefined, channelId: string): string | undefined {
  return queryClient ? lastServerUpdatedAtByClient.get(queryClient)?.get(channelId) : undefined
}

function recordServerUpdatedAt(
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

function deleteServerUpdatedAt(queryClient: QueryClient, channelId: string): void {
  lastServerUpdatedAtByClient.get(queryClient)?.delete(channelId)
}

function resolveExternalSessionId(
  prev: WorkThreadSummary | undefined,
  incoming: WorkThreadSummary,
): Pick<WorkThreadSummary, "externalSessionId"> {
  if (prev && prev.runtime !== incoming.runtime) {
    if (incoming.externalSessionId && incoming.externalSessionId !== prev.externalSessionId) {
      return { externalSessionId: incoming.externalSessionId }
    }
    return { externalSessionId: null }
  }
  if (incoming.externalSessionId) {
    return { externalSessionId: incoming.externalSessionId }
  }
  if (prev?.externalSessionId) {
    return { externalSessionId: prev.externalSessionId }
  }
  if (incoming.externalSessionId !== undefined) {
    return { externalSessionId: incoming.externalSessionId }
  }
  if (prev?.externalSessionId !== undefined) {
    return { externalSessionId: prev.externalSessionId }
  }
  return {}
}

export function isWorkThreadActiveStatus(status: WorkThreadStatus | null | undefined): boolean {
  return status === "running" || status === "waiting_input"
}

function sortThreads(threads: readonly WorkThreadSummary[]): WorkThreadSummary[] {
  return [...threads].sort((a, b) =>
    (b.lastMessageAt ?? b.updatedAt).localeCompare(a.lastMessageAt ?? a.updatedAt),
  )
}

function mergeWorkThreadSummary(
  prev: WorkThreadSummary | undefined,
  incoming: WorkThreadSummary,
): WorkThreadSummary {
  const externalSessionPatch = resolveExternalSessionId(prev, incoming)
  if (!isWorkThreadActiveStatus(incoming.status)) {
    return {
      ...incoming,
      ...externalSessionPatch,
      pendingInput: null,
      sessionPhase: undefined,
      subagents: undefined,
      lastUsage: incoming.lastUsage !== undefined ? incoming.lastUsage : (prev?.lastUsage ?? null),
    }
  }
  const sameTurn = Boolean(prev && prev.activeTurnId && prev.activeTurnId === incoming.activeTurnId)
  const pendingInput = incoming.status === "waiting_input"
    ? (incoming.pendingInput !== undefined ? incoming.pendingInput : (sameTurn ? (prev?.pendingInput ?? null) : null))
    : null
  const sessionPhase = incoming.sessionPhase !== undefined
    ? incoming.sessionPhase
    : (sameTurn ? prev?.sessionPhase : undefined)
  const subagents = incoming.subagents !== undefined
    ? incoming.subagents
    : (sameTurn ? prev?.subagents : undefined)
  const lastUsage = incoming.lastUsage ?? (sameTurn ? (prev?.lastUsage ?? null) : null)
  return {
    ...incoming,
    ...externalSessionPatch,
    pendingInput,
    ...(sessionPhase !== undefined ? { sessionPhase } : {}),
    ...(subagents !== undefined ? { subagents } : {}),
    lastUsage,
  }
}

export function upsertWorkThreadSummary(
  threads: readonly WorkThreadSummary[],
  incoming: WorkThreadSummary,
): WorkThreadSummary[] {
  const prev = threads.find((t) => t.channelId === incoming.channelId)
  const merged = mergeWorkThreadSummary(prev, incoming)
  return sortThreads([merged, ...threads.filter((t) => t.channelId !== incoming.channelId)])
}

export function pruneWorkThreadFromCache(queryClient: QueryClient, channelId: string): void {
  deleteServerUpdatedAt(queryClient, channelId)
  clearWorkLiveTurn(channelId)
  queryClient.setQueryData<WorkThreadsListData>(communityKeys.workThreads(), (prev) =>
    prev ? { ...prev, threads: prev.threads.filter((t) => t.channelId !== channelId) } : prev,
  )
}

export function markWorkThreadTurnPersisted(
  queryClient: QueryClient,
  channelId: string,
  turnId: string,
  createdAt?: string,
): void {
  clearWorkLiveTurn(channelId, turnId)
  queryClient.setQueryData<WorkThreadsListData>(communityKeys.workThreads(), (prev) => {
    if (!prev) return prev
    let changed = false
    const nextThreads = prev.threads.map((thread) => {
      if (thread.channelId !== channelId) return thread
      if (thread.activeTurnId !== turnId && !(isWorkThreadActiveStatus(thread.status) && thread.activeTurnId === null)) {
        return thread
      }
      changed = true
      return {
        ...thread,
        status: "idle" as const,
        activeTurnId: null,
        pendingInput: null,
        sessionPhase: undefined,
        subagents: undefined,
        ...(createdAt && (!thread.lastMessageAt || createdAt > thread.lastMessageAt)
          ? { lastMessageAt: createdAt }
          : {}),
      }
    })
    return changed ? { ...prev, threads: sortThreads(nextThreads) } : prev
  })
}

export function hasPersistedWorkTurnMessage(
  queryClient: QueryClient,
  channelId: string,
  turnId: string,
): boolean {
  const registry = getCommunityDbRegistry(queryClient)
  if (!registry) return false
  const expectedNonce = `${WORK_TURN_NONCE_PREFIX}${turnId}`
  for (const row of registry.collections.messages.values()) {
    if (row.channelId !== channelId) continue
    if (row.clientNonce === expectedNonce) return true
    if (row.embeds?.some((e: unknown) => e && typeof e === "object" && (e as { kind?: unknown; turnId?: unknown }).kind === "work_turn" && (e as { turnId?: unknown }).turnId === turnId)) {
      return true
    }
  }
  return false
}

function mergeSafeNonStatusMetadata(
  prev: WorkThreadSummary,
  incoming: WorkThreadSummary,
): WorkThreadSummary {
  const sameRuntime = prev.runtime === incoming.runtime
  const externalSessionPatch = sameRuntime && incoming.externalSessionId
    ? { externalSessionId: incoming.externalSessionId }
    : {}
  return {
    ...prev,
    title: incoming.title || prev.title,
    pinnedAt: incoming.pinnedAt !== undefined ? incoming.pinnedAt : prev.pinnedAt,
    archivedAt: incoming.archivedAt !== undefined ? incoming.archivedAt : prev.archivedAt,
    queuedPrompts: incoming.queuedPrompts ?? prev.queuedPrompts,
    ...externalSessionPatch,
    lastUsage: prev.lastUsage ?? incoming.lastUsage ?? null,
    lastMessageAt:
      incoming.lastMessageAt && (!prev.lastMessageAt || incoming.lastMessageAt > prev.lastMessageAt)
        ? incoming.lastMessageAt
        : prev.lastMessageAt,
  }
}

export function guardIncomingCloudWorkThreadSummary(
  prev: WorkThreadSummary | undefined,
  incoming: WorkThreadSummary,
  options?: { allowNullWhenUnresolvable?: boolean; queryClient?: QueryClient },
): WorkThreadSummary | null {
  const liveTurn = getWorkLiveTurn(incoming.channelId)
  const hasActiveLocalPendingSync = Boolean(liveTurn && !liveTurn.terminal && liveTurn.localPendingSync)
  const lastServerUpdatedAt = getLastServerUpdatedAt(options?.queryClient, incoming.channelId)

  if (isWorkThreadActiveStatus(incoming.status) && incoming.activeTurnId && isWorkTurnEnded(incoming.activeTurnId)) {
    if (prev && !isWorkThreadActiveStatus(prev.status)) {
      return mergeSafeNonStatusMetadata(prev, incoming)
    }
    if (prev && isWorkThreadActiveStatus(prev.status) && prev.activeTurnId !== incoming.activeTurnId) {
      return mergeSafeNonStatusMetadata(prev, incoming)
    }
    if (options?.allowNullWhenUnresolvable) return null
    const terminalMatch = liveTurn?.terminal && liveTurn.turnId === incoming.activeTurnId ? liveTurn.terminal : null
    return {
      ...incoming,
      status: terminalMatch?.status === "failed" ? "failed" : "idle",
      activeTurnId: null,
      pendingInput: null,
      sessionPhase: undefined,
      subagents: undefined,
      ...(terminalMatch?.status === "failed" ? { lastError: terminalMatch.error ?? "Turn failed" } : {}),
    }
  }

  if (
    !isWorkThreadActiveStatus(incoming.status)
    && prev
    && isWorkThreadActiveStatus(prev.status)
    && lastServerUpdatedAt
    && incoming.updatedAt < lastServerUpdatedAt
  ) {
    return options?.allowNullWhenUnresolvable ? null : prev
  }

  if (!isWorkThreadActiveStatus(incoming.status) && hasActiveLocalPendingSync && liveTurn) {
    if (prev && isWorkThreadActiveStatus(prev.status) && prev.activeTurnId === liveTurn.turnId) {
      return mergeSafeNonStatusMetadata(prev, incoming)
    }
    return {
      ...incoming,
      status: liveTurn.pendingInput ? "waiting_input" : "running",
      activeTurnId: liveTurn.turnId,
      pendingInput: liveTurn.pendingInput ?? null,
      ...(liveTurn.sessionPhase !== undefined ? { sessionPhase: liveTurn.sessionPhase } : {}),
      ...(liveTurn.subagents !== undefined ? { subagents: liveTurn.subagents } : {}),
      ...(liveTurn.usage !== undefined ? { lastUsage: liveTurn.usage } : {}),
    }
  }

  return incoming
}

export function reconcileCloudWorkThreadSummary(
  prev: WorkThreadSummary | undefined,
  incoming: WorkThreadSummary,
  queryClient?: QueryClient,
): WorkThreadSummary {
  const guarded = guardIncomingCloudWorkThreadSummary(prev, incoming, { queryClient })
  if (queryClient) {
    recordServerUpdatedAt(queryClient, incoming.channelId, incoming.updatedAt)
  }
  return mergeWorkThreadSummary(prev, guarded ?? incoming)
}

export function patchWorkThreadCacheSafe(
  queryClient: QueryClient,
  incoming: WorkThreadSummary,
  options?: { source?: "server" | "local" },
): void {
  const source = options?.source ?? "local"
  queryClient.setQueryData<WorkThreadsListData>(communityKeys.workThreads(), (prev) => {
    const prevThread = prev?.threads.find((t) => t.channelId === incoming.channelId)
    const safe = guardIncomingCloudWorkThreadSummary(prevThread, incoming, {
      allowNullWhenUnresolvable: true,
      queryClient,
    })
    if (!safe) return prev
    if (source === "server") {
      recordServerUpdatedAt(queryClient, incoming.channelId, incoming.updatedAt)
    }
    return prev
      ? { ...prev, threads: upsertWorkThreadSummary(prev.threads, safe) }
      : { projects: [], threads: [safe] }
  })
}

export function handleWorkThreadUpdated(
  event: CommunityWorkThreadUpdated,
  { queryClient }: { queryClient: QueryClient },
): void {
  if (event.deleted || !event.thread) {
    pruneWorkThreadFromCache(queryClient, event.channelId)
    const registry = getCommunityDbRegistry(queryClient)
    if (registry) {
      retireCommunityChannelReading(registry, event.channelId, {
        reason: "resource-deleted",
        serverId: null,
      })
    }
    return
  }

  const thread = event.thread
  const prevThread = queryClient
    .getQueryData<WorkThreadsListData>(communityKeys.workThreads())
    ?.threads.find((t) => t.channelId === thread.channelId)
  const guarded = guardIncomingCloudWorkThreadSummary(prevThread, thread, {
    allowNullWhenUnresolvable: true,
    queryClient,
  })
  if (!guarded) return
  recordServerUpdatedAt(queryClient, thread.channelId, thread.updatedAt)
  const merged = mergeWorkThreadSummary(prevThread, guarded)
  const liveTurn = getWorkLiveTurn(thread.channelId)

  if (
    isWorkThreadActiveStatus(thread.status)
    && thread.activeTurnId
    && liveTurn
    && !liveTurn.terminal
    && liveTurn.localPendingSync
    && thread.activeTurnId === liveTurn.turnId
  ) {
    markWorkLiveTurnCloudSynced(thread.channelId, liveTurn.turnId)
  }

  queryClient.setQueryData<WorkThreadsListData>(communityKeys.workThreads(), (prev) =>
    prev ? { ...prev, threads: upsertWorkThreadSummary(prev.threads, merged) } : prev,
  )

  if (isWorkThreadActiveStatus(merged.status)) {
    if (merged.activeTurnId) {
      patchWorkLiveTurnMeta(merged.channelId, merged.activeTurnId, {
        pendingInput: merged.pendingInput ?? null,
        ...(merged.sessionPhase !== undefined ? { sessionPhase: merged.sessionPhase } : {}),
        ...(merged.lastUsage ? { usage: merged.lastUsage } : {}),
        ...(merged.subagents !== undefined ? { subagents: merged.subagents } : {}),
      })
    }
    return
  }

  if (liveTurn && !liveTurn.terminal && liveTurn.localPendingSync) {
    return
  }

  const clearEmptyPendingTerminals = () => {
    for (const pending of getWorkPendingTerminalTurns(thread.channelId)) {
      if (isEmptyLocalTerminalTurn(pending)) {
        clearWorkLiveTurn(thread.channelId, pending.turnId)
      }
    }
  }

  const completedTurnId = prevThread?.activeTurnId ?? liveTurn?.turnId
  if (liveTurn?.terminal && (!completedTurnId || liveTurn.turnId === completedTurnId)) {
    if (isEmptyLocalTerminalTurn(liveTurn) || hasPersistedWorkTurnMessage(queryClient, thread.channelId, liveTurn.turnId)) {
      clearWorkLiveTurn(thread.channelId, liveTurn.turnId)
      clearEmptyPendingTerminals()
    } else {
      const terminalTurnId = liveTurn.turnId
      void reconcileFocusedMessageQueries(queryClient, "dm", thread.channelId)
        .catch(() => {})
        .finally(() => {
          if (hasPersistedWorkTurnMessage(queryClient, thread.channelId, terminalTurnId)) {
            clearWorkLiveTurn(thread.channelId, terminalTurnId)
          }
          clearEmptyPendingTerminals()
        })
    }
    return
  }

  const wasActive = isWorkThreadActiveStatus(prevThread?.status) || Boolean(liveTurn)
  if (wasActive && (!completedTurnId || !hasPersistedWorkTurnMessage(queryClient, thread.channelId, completedTurnId))) {
    void reconcileFocusedMessageQueries(queryClient, "dm", thread.channelId)
      .catch(() => {})
      .finally(() => {
        if (completedTurnId) {
          clearWorkLiveTurn(thread.channelId, completedTurnId)
        }
        clearEmptyPendingTerminals()
      })
  } else {
    if (completedTurnId) {
      clearWorkLiveTurn(thread.channelId, completedTurnId)
    }
    clearEmptyPendingTerminals()
  }
}

export function handleWorkStream(
  event: CommunityWorkStream,
  { queryClient }: { queryClient: QueryClient },
): void {
  if (isWorkTurnEnded(event.turnId)) return
  if (hasPersistedWorkTurnMessage(queryClient, event.channelId, event.turnId)) {
    clearWorkLiveTurn(event.channelId, event.turnId)
    return
  }
  const cached = queryClient.getQueryData<WorkThreadsListData>(communityKeys.workThreads())
  const thread = cached?.threads.find((t) => t.channelId === event.channelId)
  if (thread) {
    if (!isWorkThreadActiveStatus(thread.status)) return
    if (thread.activeTurnId && thread.activeTurnId !== event.turnId) return
  }
  applyWorkStreamEvent(event)
}

function patchCachedWorkThread(
  queryClient: QueryClient,
  channelId: string,
  updater: (thread: WorkThreadSummary) => WorkThreadSummary,
): void {
  queryClient.setQueryData<WorkThreadsListData>(communityKeys.workThreads(), (prev) => {
    if (!prev) return prev
    const existing = prev.threads.find((t) => t.channelId === channelId)
    if (!existing) return prev
    const nextThread = updater(existing)
    if (nextThread === existing) return prev
    return { ...prev, threads: upsertWorkThreadSummary(prev.threads, nextThread) }
  })
}

export function handleLocalWorkFrame(
  frame: LocalBridgeWorkFrame,
  { queryClient, fromSnapshot = false }: { queryClient: QueryClient; fromSnapshot?: boolean },
): void {
  const cached = queryClient.getQueryData<WorkThreadsListData>(communityKeys.workThreads())
  const thread = cached?.threads.find((t) => t.channelId === frame.channelId)
  const hasConflictingActiveTurn = Boolean(
    thread
    && isWorkThreadActiveStatus(thread.status)
    && thread.activeTurnId
    && thread.activeTurnId !== frame.turnId,
  )
  if (hasConflictingActiveTurn) return

  if (frame.type === "work:stream") {
    if (isWorkTurnEnded(frame.turnId)) return
    if (hasPersistedWorkTurnMessage(queryClient, frame.channelId, frame.turnId)) {
      clearWorkLiveTurn(frame.channelId, frame.turnId)
      return
    }
    applyWorkStreamEvent({
      type: "community:work.stream",
      channelId: frame.channelId,
      turnId: frame.turnId,
      streamSeq: frame.streamSeq,
      patch: frame.patch,
    })
    return
  }

  if (frame.type === "work:session") {
    if (isWorkTurnEnded(frame.turnId)) return
    if (hasPersistedWorkTurnMessage(queryClient, frame.channelId, frame.turnId)) return
    patchWorkLiveTurnMeta(frame.channelId, frame.turnId, {
      ...(frame.sessionPhase !== undefined ? { sessionPhase: frame.sessionPhase } : {}),
      ...(frame.usage !== undefined ? { usage: frame.usage } : {}),
      ...(frame.subagents !== undefined ? { subagents: frame.subagents } : {}),
    })
    patchCachedWorkThread(queryClient, frame.channelId, (existing) => ({
      ...existing,
      ...(frame.externalSessionId ? { externalSessionId: frame.externalSessionId } : {}),
      ...(frame.resolvedModel ? { model: frame.resolvedModel } : {}),
      ...(frame.resolvedEffort ? { effort: frame.resolvedEffort } : {}),
      ...(frame.gitBranch !== undefined ? { gitBranch: frame.gitBranch } : {}),
      ...(frame.sessionPhase !== undefined ? { sessionPhase: frame.sessionPhase } : {}),
      ...(frame.usage !== undefined ? { lastUsage: frame.usage } : {}),
      ...(frame.subagents !== undefined ? { subagents: frame.subagents } : {}),
    }))
    return
  }

  if (frame.type === "work:waiting_input") {
    if (isWorkTurnEnded(frame.turnId)) return
    if (hasPersistedWorkTurnMessage(queryClient, frame.channelId, frame.turnId)) return
    const nextPhase = frame.pendingInput ? "waiting_input" : "running"
    patchWorkLiveTurnMeta(frame.channelId, frame.turnId, {
      pendingInput: frame.pendingInput,
      sessionPhase: nextPhase,
    })
    patchCachedWorkThread(queryClient, frame.channelId, (existing) => ({
      ...existing,
      status: frame.pendingInput ? "waiting_input" : "running",
      activeTurnId: frame.turnId,
      pendingInput: frame.pendingInput,
      sessionPhase: nextPhase,
      updatedAt: new Date().toISOString(),
    }))
    return
  }

  if (isWorkTurnEnded(frame.turnId)) return
  if (hasPersistedWorkTurnMessage(queryClient, frame.channelId, frame.turnId)) {
    markWorkThreadTurnPersisted(queryClient, frame.channelId, frame.turnId)
    return
  }
  const existingLive = getWorkLiveTurn(frame.channelId)
  if (existingLive && !existingLive.terminal && existingLive.turnId !== frame.turnId) {
    return
  }
  applyLocalWorkTurnDone(frame.channelId, frame)
  if (fromSnapshot) {
    patchCachedWorkThread(queryClient, frame.channelId, (existing) => {
      if (existing.activeTurnId !== frame.turnId) return existing
      return {
        ...existing,
        status: frame.status === "failed" ? "failed" : "idle",
        activeTurnId: null,
        pendingInput: null,
        sessionPhase: undefined,
        subagents: undefined,
        lastError: frame.status === "failed" ? (frame.error ?? "Turn failed") : null,
        ...(frame.externalSessionId ? { externalSessionId: frame.externalSessionId } : {}),
        ...(frame.resolvedModel ? { model: frame.resolvedModel } : {}),
        ...(frame.resolvedEffort ? { effort: frame.resolvedEffort } : {}),
        ...(frame.gitBranch !== undefined ? { gitBranch: frame.gitBranch } : {}),
        ...(frame.usage ? { lastUsage: frame.usage } : {}),
      }
    })
    return
  }
  const nowIso = new Date().toISOString()
  patchCachedWorkThread(queryClient, frame.channelId, (existing) => ({
    ...existing,
    status: frame.status === "failed" ? "failed" : "idle",
    activeTurnId: null,
    pendingInput: null,
    sessionPhase: undefined,
    subagents: undefined,
    lastError: frame.status === "failed" ? (frame.error ?? "Turn failed") : null,
    ...(frame.externalSessionId ? { externalSessionId: frame.externalSessionId } : {}),
    ...(frame.resolvedModel ? { model: frame.resolvedModel } : {}),
    ...(frame.resolvedEffort ? { effort: frame.resolvedEffort } : {}),
    ...(frame.gitBranch !== undefined ? { gitBranch: frame.gitBranch } : {}),
    ...(frame.usage ? { lastUsage: frame.usage } : {}),
    updatedAt: nowIso,
    lastMessageAt: existing.lastMessageAt && existing.lastMessageAt > nowIso ? existing.lastMessageAt : nowIso,
  }))
}
