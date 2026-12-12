"use client"

import { useEffect, useRef, useState } from "react"
import { useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query"
import type { WorkLiveTurnSnapshot, WorkProjectSummary, WorkQueuedPrompt, WorkThreadSummary } from "@alook/shared"
import { apiFetch } from "@/lib/api/client"
import { ApiError } from "@/lib/errors"
import { communityKeys } from "@/lib/query-keys"
import { getCommunityDbRegistry } from "@/lib/community-db/collections"
import { retireCommunityChannelReading } from "@/lib/community-db/sync"
import { firstHealthyRuntimeId, normalizeRuntimes, type MachineSummary } from "@/lib/community/bots/machines"
import { reconcileFocusedMessageQueries } from "@/lib/community/messages/message-reconcile"
import { workThreadHref } from "@/lib/community/navigation/community-route"
import { commitLastCommunityRoute } from "@/lib/community/navigation/last-community-route"
import {
  hasPersistedWorkTurnMessage,
  isWorkThreadActiveStatus,
  mergeWorkThreadSummary,
  pruneWorkThreadFromCache,
  upsertWorkThreadSummary,
  type WorkThreadsListData,
} from "@/lib/community/ws/work-events"
import { useCommunityRuntime } from "@/stores/community/runtime"
import { useCommunityWsStore, type CommunityWsConnectionStatus } from "@/stores/community/ws"
import {
  clearWorkLiveTurn,
  flushBufferedWorkLiveTurn,
  getWorkLiveTurn,
  hydrateWorkLiveTurn,
  isWorkTurnFinalized,
  useWorkLiveTurn,
  useWorkLiveTurnId,
  useWorkLiveTurnNeedsHydration,
} from "@/stores/community/work-stream"
import { communityWsSubscribe, communityWsUnsubscribe } from "./use-community-ws"

const inFlightReconciles = new Set<string>()

function reconcileAndClearLiveTurn(queryClient: QueryClient, channelId: string, turnId?: string): void {
  if (turnId && hasPersistedWorkTurnMessage(queryClient, channelId, turnId)) {
    clearWorkLiveTurn(channelId, turnId)
    return
  }
  const key = `${channelId}:${turnId ?? ""}`
  if (inFlightReconciles.has(key)) return
  inFlightReconciles.add(key)
  void reconcileFocusedMessageQueries(queryClient, "dm", channelId)
    .catch(() => {})
    .finally(() => {
      inFlightReconciles.delete(key)
      if (turnId) clearWorkLiveTurn(channelId, turnId)
    })
}

export function pickDefaultWorkRuntime(machine: MachineSummary | undefined): string {
  const opts = normalizeRuntimes(machine)
  return firstHealthyRuntimeId(opts) || opts[0]?.id || "codex"
}

function patchThreadCache(queryClient: QueryClient, thread: WorkThreadSummary) {
  queryClient.setQueryData<WorkThreadsListData>(communityKeys.workThreads(), (prev) =>
    prev
      ? { ...prev, threads: upsertWorkThreadSummary(prev.threads, thread) }
      : { projects: [], threads: [thread] },
  )
}

export function useWorkElapsedNow(active: boolean): number {
  const [nowMs, setNowMs] = useState(() => Date.now())
  useEffect(() => {
    if (!active) return
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [active])
  return nowMs
}

export function useWorkThreadRouteSync({
  userId,
  channelId,
  hasActiveThread,
  firstChannelId,
  routeCommitted = true,
  onReplace,
}: {
  userId: string
  channelId: string | null
  hasActiveThread: boolean
  firstChannelId: string | null
  routeCommitted?: boolean
  onReplace: (href: string) => void
}): void {
  useEffect(() => {
    if (!routeCommitted) return
    if (channelId) {
      if (hasActiveThread) commitLastCommunityRoute(userId, workThreadHref(channelId))
    } else if (firstChannelId) {
      onReplace(workThreadHref(firstChannelId))
    }
  }, [channelId, firstChannelId, hasActiveThread, onReplace, routeCommitted, userId])
}

export function useWorkThreadChannelSubscription(channelId: string, active: boolean): void {
  const communityRuntime = useCommunityRuntime()
  useEffect(() => {
    if (!active) return
    communityWsSubscribe(communityRuntime, { dmConversationId: channelId })
    return () => { communityWsUnsubscribe(communityRuntime) }
  }, [active, channelId, communityRuntime])
}

export function useWorkThreadDeletedSync({
  hasThread,
  hasListData,
  isFetching,
  isError,
  routeCommitted = true,
  onDeleted,
  onColdEntryMissing,
}: {
  hasThread: boolean
  hasListData: boolean
  isFetching: boolean
  isError: boolean
  routeCommitted?: boolean
  onDeleted: () => void
  onColdEntryMissing?: () => void
}): void {
  const hadThreadRef = useRef(false)
  const notifiedDeletedRef = useRef(false)
  const notifiedMissingRef = useRef(false)
  useEffect(() => {
    if (hasThread) {
      hadThreadRef.current = true
      notifiedDeletedRef.current = false
      notifiedMissingRef.current = false
      return
    }
    if (!hasListData || isFetching || isError) return
    if (hadThreadRef.current) {
      if (!notifiedDeletedRef.current) {
        notifiedDeletedRef.current = true
        onDeleted()
      }
      return
    }
    if (routeCommitted && onColdEntryMissing && !notifiedMissingRef.current) {
      notifiedMissingRef.current = true
      onColdEntryMissing()
    }
  }, [hasListData, hasThread, isError, isFetching, onColdEntryMissing, onDeleted, routeCommitted])
}

export function useWorkWsConnectionStatus(): CommunityWsConnectionStatus {
  return useCommunityWsStore((state) => state.connectionStatus)
}

const RECONNECT_RETRY_DELAY_MS = 600
const MAX_RECONNECT_RETRIES = 2

function clearTimerRef(timerRef: { current: number | null }): void {
  if (timerRef.current !== null) {
    window.clearTimeout(timerRef.current)
    timerRef.current = null
  }
}

function isHttpNotFoundError(error: unknown): boolean {
  if (error instanceof ApiError) return error.status === 404
  return (
    typeof error === "object"
    && error !== null
    && "status" in error
    && (error as { status?: unknown }).status === 404
  )
}

export function useWorkThreads(options?: { enabled?: boolean }) {
  const queryClient = useQueryClient()
  return useQuery<WorkThreadsListData>({
    queryKey: communityKeys.workThreads(),
    queryFn: async ({ signal }) => {
      const incoming = await apiFetch<WorkThreadsListData>("/api/work/threads?includeArchived=1", { signal })
      const prev = queryClient.getQueryData<WorkThreadsListData>(communityKeys.workThreads())
      if (!prev || prev.threads.length === 0) return incoming
      const prevById = new Map(prev.threads.map((t) => [t.channelId, t]))
      return {
        ...incoming,
        threads: incoming.threads.map((thread) => mergeWorkThreadSummary(prevById.get(thread.channelId), thread)),
      }
    },
    enabled: options?.enabled ?? true,
    staleTime: 10_000,
  })
}

export function useWorkLiveSnapshot(
  channelId: string | null,
  thread: WorkThreadSummary | null,
  machineOnline = true,
): void {
  const queryClient = useQueryClient()
  const threadStatus = thread?.status ?? null
  const threadUpdatedAt = thread?.updatedAt ?? null
  const isActive = isWorkThreadActiveStatus(threadStatus)
  const liveTurn = useWorkLiveTurn(channelId)
  const liveTurnId = useWorkLiveTurnId(channelId)
  const needsHydration = useWorkLiveTurnNeedsHydration(channelId)
  const threadRef = useRef(thread)
  useEffect(() => { threadRef.current = thread }, [thread])

  const query = useQuery<{ thread?: WorkThreadSummary; live: WorkLiveTurnSnapshot | null }>({
    queryKey: [...communityKeys.workThreads(), "live", channelId ?? "none"],
    queryFn: ({ signal }) =>
      apiFetch<{ thread?: WorkThreadSummary; live: WorkLiveTurnSnapshot | null }>(
        `/api/work/threads/${encodeURIComponent(channelId!)}/live`,
        { signal },
      ),
    enabled: Boolean(channelId && (isActive || needsHydration)),
    retry: (failureCount, error) => !isHttpNotFoundError(error) && failureCount < 2,
    structuralSharing: false,
    staleTime: 0,
    gcTime: 0,
  })

  const refetch = query.refetch
  const pendingInputRetryTurnRef = useRef<string | null>(null)
  const activeTurnId = thread?.activeTurnId ?? null
  const hasPendingInput = Boolean(thread?.pendingInput || liveTurn?.pendingInput)

  const prevMachineOnlineRef = useRef<{ channelId: string | null; online: boolean }>({
    channelId,
    online: machineOnline,
  })
  const reconnectPendingRef = useRef(false)
  const reconnectRetriesRef = useRef(0)
  const reconnectBaseUpdatedAtRef = useRef<string | null>(null)
  const reconnectTimerRef = useRef<number | null>(null)

  useEffect(() => () => {
    clearTimerRef(reconnectTimerRef)
  }, [])

  // Reconcile /live immediately when the bound machine transitions from offline -> online on the same thread.
  useEffect(() => {
    const prev = prevMachineOnlineRef.current
    prevMachineOnlineRef.current = { channelId, online: machineOnline }
    if (prev.channelId !== channelId) {
      reconnectPendingRef.current = false
      reconnectRetriesRef.current = 0
      reconnectBaseUpdatedAtRef.current = null
      pendingInputRetryTurnRef.current = null
      clearTimerRef(reconnectTimerRef)
      return
    }
    if (!machineOnline || !isActive) {
      reconnectPendingRef.current = false
      reconnectRetriesRef.current = 0
      clearTimerRef(reconnectTimerRef)
      return
    }
    if (prev.online === false && machineOnline && channelId) {
      reconnectPendingRef.current = true
      reconnectRetriesRef.current = 0
      reconnectBaseUpdatedAtRef.current = threadRef.current?.updatedAt ?? null
      if (threadStatus === "waiting_input" && activeTurnId && !hasPendingInput) {
        pendingInputRetryTurnRef.current = activeTurnId
      }
      void refetch()
    }
  }, [activeTurnId, channelId, hasPendingInput, isActive, machineOnline, refetch, threadStatus])

  // Self-heal missing pendingInput if a waiting_input thread loaded from D1 without DO ephemeral payload yet.
  useEffect(() => {
    if (!channelId || threadStatus !== "waiting_input" || !activeTurnId || hasPendingInput) {
      if (threadStatus !== "waiting_input") pendingInputRetryTurnRef.current = null
      return
    }
    if (!machineOnline || query.isFetching || pendingInputRetryTurnRef.current === activeTurnId) return
    pendingInputRetryTurnRef.current = activeTurnId
    void refetch()
  }, [activeTurnId, channelId, hasPendingInput, machineOnline, query.isFetching, refetch, threadStatus])

  // Handle /live 404 by clearing stale live turn state and invalidating the work threads list.
  const handledErrorRef = useRef<{ channelId: string | null; error: unknown; updatedAt: number } | null>(null)
  useEffect(() => {
    if (!channelId || !query.isError || !isHttpNotFoundError(query.error)) return
    const prev = handledErrorRef.current
    if (prev && prev.channelId === channelId && prev.error === query.error && prev.updatedAt === query.errorUpdatedAt) {
      return
    }
    handledErrorRef.current = { channelId, error: query.error, updatedAt: query.errorUpdatedAt }
    reconnectPendingRef.current = false
    clearTimerRef(reconnectTimerRef)
    clearWorkLiveTurn(channelId)
    void queryClient.invalidateQueries({ queryKey: communityKeys.workThreads(), exact: true })
  }, [channelId, query.error, query.errorUpdatedAt, query.isError, queryClient])

  // Apply each fetched /live payload at most once, never reverting a newer or finalized thread back to active.
  const appliedRef = useRef<{
    channelId: string | null
    data: { thread?: WorkThreadSummary; live: WorkLiveTurnSnapshot | null }
    updatedAt: number
  } | null>(null)
  useEffect(() => {
    if (!channelId || !query.data || query.dataUpdatedAt === 0) return
    const prev = appliedRef.current
    if (prev && prev.channelId === channelId && prev.data === query.data && prev.updatedAt === query.dataUpdatedAt) {
      return
    }
    appliedRef.current = { channelId, data: query.data, updatedAt: query.dataUpdatedAt }
    const currentThread = threadRef.current
    const incomingThread = query.data.thread
    const liveSnapshot = query.data.live
    const staleFinalizedActive = Boolean(
      incomingThread
      && isWorkThreadActiveStatus(incomingThread.status)
      && incomingThread.activeTurnId
      && isWorkTurnFinalized(incomingThread.activeTurnId),
    )
    const olderThanCurrent = Boolean(incomingThread && currentThread && incomingThread.updatedAt < currentThread.updatedAt)
    const incomingUsable = Boolean(incomingThread) && !staleFinalizedActive && !olderThanCurrent
    if (incomingUsable && incomingThread) {
      const enriched: WorkThreadSummary = liveSnapshot
        ? {
            ...incomingThread,
            ...(liveSnapshot.pendingInput !== undefined ? { pendingInput: liveSnapshot.pendingInput } : {}),
            ...(liveSnapshot.sessionPhase !== undefined ? { sessionPhase: liveSnapshot.sessionPhase } : {}),
            ...(liveSnapshot.usage !== undefined ? { lastUsage: liveSnapshot.usage } : {}),
            ...(liveSnapshot.subagents !== undefined ? { subagents: liveSnapshot.subagents } : {}),
          }
        : incomingThread
      patchThreadCache(queryClient, enriched)
    }
    if (liveSnapshot) {
      reconnectPendingRef.current = false
      reconnectRetriesRef.current = 0
      clearTimerRef(reconnectTimerRef)
      hydrateWorkLiveTurn(channelId, liveSnapshot)
      return
    }
    if (incomingUsable && incomingThread && !isWorkThreadActiveStatus(incomingThread.status)) {
      reconnectPendingRef.current = false
      reconnectRetriesRef.current = 0
      clearTimerRef(reconnectTimerRef)
      const turnId = currentThread?.activeTurnId ?? getWorkLiveTurn(channelId)?.turnId
      reconcileAndClearLiveTurn(queryClient, channelId, turnId)
      return
    }
    const stillActive = isWorkThreadActiveStatus(
      incomingUsable && incomingThread ? incomingThread.status : currentThread?.status,
    )
    if (!stillActive) return
    if (reconnectPendingRef.current && machineOnline) {
      const hasPendingUpdate = Boolean(
        isWorkThreadActiveStatus(currentThread?.status)
        && currentThread?.updatedAt
        && currentThread.updatedAt !== reconnectBaseUpdatedAtRef.current,
      )
      if (hasPendingUpdate) {
        clearTimerRef(reconnectTimerRef)
      } else if (reconnectRetriesRef.current < MAX_RECONNECT_RETRIES) {
        reconnectRetriesRef.current += 1
        clearTimerRef(reconnectTimerRef)
        reconnectTimerRef.current = window.setTimeout(() => {
          reconnectTimerRef.current = null
          void refetch()
        }, RECONNECT_RETRY_DELAY_MS)
      } else {
        reconnectPendingRef.current = false
      }
    }
  }, [channelId, machineOnline, query.data, query.dataUpdatedAt, queryClient, refetch])

  // If a newer WORK_THREAD_UPDATED arrives while reconnect snapshot is still pending, refetch immediately once idle.
  useEffect(() => {
    if (!reconnectPendingRef.current || !machineOnline || !channelId || !isActive) return
    if (!threadUpdatedAt || threadUpdatedAt === reconnectBaseUpdatedAtRef.current) return
    if (query.isFetching) return
    reconnectBaseUpdatedAtRef.current = threadUpdatedAt
    clearTimerRef(reconnectTimerRef)
    void refetch()
  }, [channelId, isActive, machineOnline, query.isFetching, refetch, threadUpdatedAt])

  // Bounded gap-recovery refetch: runs after appliedRef hydrates the latest snapshot; pauses while offline.
  const gapRetriesRef = useRef<{ channelId: string | null; count: number }>({ channelId, count: 0 })
  useEffect(() => {
    if (gapRetriesRef.current.channelId !== channelId) {
      gapRetriesRef.current = { channelId, count: 0 }
    }
    const stillNeedsHydration = Boolean(channelId && needsHydration && getWorkLiveTurn(channelId)?.needsHydration)
    if (!channelId || !stillNeedsHydration) {
      gapRetriesRef.current = { channelId, count: 0 }
      return
    }
    if (!machineOnline || query.isFetching || query.dataUpdatedAt === 0 || reconnectPendingRef.current) return
    if (gapRetriesRef.current.count < 2) {
      gapRetriesRef.current = { channelId, count: gapRetriesRef.current.count + 1 }
      void refetch()
    } else {
      flushBufferedWorkLiveTurn(channelId, liveTurnId ?? undefined)
    }
  }, [channelId, liveTurnId, machineOnline, needsHydration, query.data, query.dataUpdatedAt, query.isFetching, refetch])

  // Clear stale live turns if REST/reconnect updates thread.status to non-active while WS was disconnected.
  useEffect(() => {
    if (!channelId || !liveTurnId || threadStatus === null || isWorkThreadActiveStatus(threadStatus)) return
    reconcileAndClearLiveTurn(queryClient, channelId, liveTurnId)
  }, [channelId, liveTurnId, queryClient, threadStatus])
}

export async function checkWorkProjectCwd(machineId: string, cwd: string) {
  return apiFetch<{ ok: boolean; exists: boolean; isGitRepo: boolean; gitBranch?: string | null; error?: string }>(
    "/api/work/projects/check-cwd",
    { method: "POST", body: JSON.stringify({ machineId, cwd }) },
  )
}

export function useCreateWorkProject() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (input: { machineId: string; name: string; cwd: string; gitBranch?: string | null }) =>
      apiFetch<{ project: WorkProjectSummary }>("/api/work/projects", { method: "POST", body: JSON.stringify(input) }),
    onSuccess: ({ project }) => {
      queryClient.setQueryData<WorkThreadsListData>(communityKeys.workThreads(), (prev) =>
        prev
          ? { ...prev, projects: [project, ...prev.projects.filter((p) => p.id !== project.id)] }
          : { projects: [project], threads: [] },
      )
    },
  })
}

export function useDeleteWorkProject() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (projectId: string) =>
      apiFetch<{ ok?: boolean }>(`/api/work/projects/${encodeURIComponent(projectId)}`, { method: "DELETE" }),
    onSuccess: (_res, projectId) => {
      queryClient.setQueryData<WorkThreadsListData>(communityKeys.workThreads(), (prev) =>
        prev
          ? {
              projects: prev.projects.filter((p) => p.id !== projectId),
              threads: prev.threads.map((t) => (t.projectId === projectId ? { ...t, projectId: null } : t)),
            }
          : prev,
      )
    },
  })
}

export function useCreateWorkThread() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (input: { projectId?: string | null; machineId?: string | null; cwd?: string | null; title?: string; runtime: string; model?: string | null; effort?: string | null }) =>
      apiFetch<{ thread: WorkThreadSummary }>("/api/work/threads", { method: "POST", body: JSON.stringify(input) }),
    onSuccess: ({ thread }) => patchThreadCache(queryClient, thread),
  })
}

export function useUpdateWorkThread() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ channelId, ...body }: { channelId: string; title?: string; runtime?: string; model?: string | null; effort?: string | null; pinned?: boolean; archived?: boolean }) =>
      apiFetch<{ thread: WorkThreadSummary }>(`/api/work/threads/${encodeURIComponent(channelId)}`, { method: "PATCH", body: JSON.stringify(body) }),
    onSuccess: ({ thread }) => patchThreadCache(queryClient, thread),
  })
}

export function useDeleteWorkThread() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (channelId: string) =>
      apiFetch<{ ok?: boolean }>(`/api/community/channels/${encodeURIComponent(channelId)}`, { method: "DELETE" }),
    onSuccess: (_res, channelId) => {
      pruneWorkThreadFromCache(queryClient, channelId)
      const registry = getCommunityDbRegistry(queryClient)
      if (registry) {
        retireCommunityChannelReading(registry, channelId, { reason: "resource-deleted", serverId: null })
      }
    },
  })
}

export function useSendWorkTurn() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ channelId, ...body }: {
      channelId: string
      content: string
      attachments?: string[]
      replyToId?: string
      clientNonce?: string
      runtime?: string
      model?: string | null
      effort?: string | null
      mode?: "send" | "steer" | "queue"
    }) =>
      apiFetch<{ mode?: "send" | "steer" | "queue"; thread?: WorkThreadSummary; turnId?: string; queuedPrompt?: WorkQueuedPrompt }>(
        `/api/work/threads/${encodeURIComponent(channelId)}/send`,
        { method: "POST", body: JSON.stringify(body) },
      ),
    onSuccess: (res) => { if (res.thread) patchThreadCache(queryClient, res.thread) },
  })
}

export function useDequeueWorkPrompt() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ channelId, queueId }: { channelId: string; queueId: string }) =>
      apiFetch<{ thread: WorkThreadSummary }>(
        `/api/work/threads/${encodeURIComponent(channelId)}/queue/${encodeURIComponent(queueId)}`,
        { method: "DELETE" },
      ),
    onSuccess: ({ thread }) => patchThreadCache(queryClient, thread),
  })
}

export function useRespondWorkInput() {
  return useMutation({
    mutationFn: ({ channelId, ...body }: {
      channelId: string
      requestId: string
      turnId: string
      optionId?: string
      text?: string
      approved?: boolean
    }) =>
      apiFetch<{ ok: boolean }>(
        `/api/work/threads/${encodeURIComponent(channelId)}/respond`,
        { method: "POST", body: JSON.stringify(body) },
      ),
  })
}

export function useStopWorkThread() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (channelId: string) =>
      apiFetch<{ thread?: WorkThreadSummary }>(`/api/work/threads/${encodeURIComponent(channelId)}/stop`, { method: "POST" }),
    onSuccess: (res, channelId) => {
      if (res.thread) patchThreadCache(queryClient, res.thread)
      if (res.thread && !isWorkThreadActiveStatus(res.thread.status)) {
        clearWorkLiveTurn(channelId)
      }
    },
  })
}
