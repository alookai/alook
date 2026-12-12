import type { QueryClient } from "@tanstack/react-query"
import {
  WORK_TURN_NONCE_PREFIX,
  type CommunityWorkStream,
  type CommunityWorkThreadUpdated,
  type WorkProjectSummary,
  type WorkThreadStatus,
  type WorkThreadSummary,
} from "@alook/shared"
import { getCommunityDbRegistry } from "@/lib/community-db/collections"
import { retireCommunityChannelReading } from "@/lib/community-db/sync"
import { reconcileFocusedMessageQueries } from "@/lib/community/messages/message-reconcile"
import { communityKeys } from "@/lib/query-keys"
import {
  applyWorkStreamEvent,
  clearWorkLiveTurn,
  getWorkLiveTurn,
  isWorkTurnFinalized,
  patchWorkLiveTurnMeta,
} from "@/stores/community/work-stream"

export type WorkThreadsListData = {
  projects: WorkProjectSummary[]
  threads: WorkThreadSummary[]
}

export function isWorkThreadActiveStatus(status: WorkThreadStatus | null | undefined): boolean {
  return status === "running" || status === "waiting_input"
}

function sortThreads(threads: readonly WorkThreadSummary[]): WorkThreadSummary[] {
  return [...threads].sort((a, b) =>
    (b.lastMessageAt ?? b.updatedAt).localeCompare(a.lastMessageAt ?? a.updatedAt),
  )
}

export function mergeWorkThreadSummary(
  prev: WorkThreadSummary | undefined,
  incoming: WorkThreadSummary,
): WorkThreadSummary {
  if (!isWorkThreadActiveStatus(incoming.status)) {
    return {
      ...incoming,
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
  const merged = mergeWorkThreadSummary(prevThread, thread)
  const liveTurn = getWorkLiveTurn(thread.channelId)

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

  const completedTurnId = prevThread?.activeTurnId ?? liveTurn?.turnId
  const wasActive = isWorkThreadActiveStatus(prevThread?.status) || Boolean(liveTurn)
  if (wasActive && (!completedTurnId || !hasPersistedWorkTurnMessage(queryClient, thread.channelId, completedTurnId))) {
    void reconcileFocusedMessageQueries(queryClient, "dm", thread.channelId)
      .catch(() => {})
      .finally(() => {
        clearWorkLiveTurn(thread.channelId, completedTurnId)
      })
  } else {
    clearWorkLiveTurn(thread.channelId, completedTurnId)
  }
}

export function handleWorkStream(
  event: CommunityWorkStream,
  { queryClient }: { queryClient: QueryClient },
): void {
  if (isWorkTurnFinalized(event.turnId)) return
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
