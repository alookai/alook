import type { QueryClient } from "@tanstack/react-query"
import {
  WORK_TURN_NONCE_PREFIX,
  type CommunityWorkStream,
  type CommunityWorkThreadUpdated,
  type WorkProjectSummary,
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
} from "@/stores/community/work-stream"

export type WorkThreadsListData = {
  projects: WorkProjectSummary[]
  threads: WorkThreadSummary[]
}

function sortThreads(threads: readonly WorkThreadSummary[]): WorkThreadSummary[] {
  return [...threads].sort((a, b) =>
    (b.lastMessageAt ?? b.updatedAt).localeCompare(a.lastMessageAt ?? a.updatedAt),
  )
}

export function upsertWorkThreadSummary(
  threads: readonly WorkThreadSummary[],
  incoming: WorkThreadSummary,
): WorkThreadSummary[] {
  return sortThreads([incoming, ...threads.filter((t) => t.channelId !== incoming.channelId)])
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
      if (thread.activeTurnId !== turnId && !(thread.status === "running" && thread.activeTurnId === null)) {
        return thread
      }
      changed = true
      return {
        ...thread,
        status: "idle" as const,
        activeTurnId: null,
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
  const liveTurn = getWorkLiveTurn(thread.channelId)

  queryClient.setQueryData<WorkThreadsListData>(communityKeys.workThreads(), (prev) =>
    prev ? { ...prev, threads: upsertWorkThreadSummary(prev.threads, thread) } : prev,
  )

  if (thread.status !== "running") {
    const completedTurnId = prevThread?.activeTurnId ?? liveTurn?.turnId
    const wasRunning = prevThread?.status === "running" || Boolean(liveTurn)
    if (wasRunning && (!completedTurnId || !hasPersistedWorkTurnMessage(queryClient, thread.channelId, completedTurnId))) {
      void reconcileFocusedMessageQueries(queryClient, "dm", thread.channelId)
        .catch(() => {})
        .finally(() => {
          clearWorkLiveTurn(thread.channelId, completedTurnId)
        })
    } else {
      clearWorkLiveTurn(thread.channelId, completedTurnId)
    }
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
    if (thread.status !== "running") return
    if (thread.activeTurnId && thread.activeTurnId !== event.turnId) return
  }
  applyWorkStreamEvent(event)
}
