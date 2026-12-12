"use client"

import { useEffect, useRef, useState } from "react"
import { useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query"
import type { WorkLiveTurnSnapshot, WorkProjectSummary, WorkThreadSummary } from "@alook/shared"
import { apiFetch } from "@/lib/api/client"
import { communityKeys } from "@/lib/query-keys"
import { getCommunityDbRegistry } from "@/lib/community-db/collections"
import { retireCommunityChannelReading } from "@/lib/community-db/sync"
import { firstHealthyRuntimeId, normalizeRuntimes, type MachineSummary } from "@/lib/community/bots/machines"
import { reconcileFocusedMessageQueries } from "@/lib/community/messages/message-reconcile"
import { workThreadHref } from "@/lib/community/navigation/community-route"
import { commitLastCommunityRoute } from "@/lib/community/navigation/last-community-route"
import {
  hasPersistedWorkTurnMessage,
  pruneWorkThreadFromCache,
  upsertWorkThreadSummary,
  type WorkThreadsListData,
} from "@/lib/community/ws/work-events"
import { useCommunityRuntime } from "@/stores/community/runtime"
import {
  clearWorkLiveTurn,
  flushBufferedWorkLiveTurn,
  getWorkLiveTurn,
  hydrateWorkLiveTurn,
  isWorkTurnFinalized,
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

export function useWorkThreads(options?: { enabled?: boolean }) {
  return useQuery<WorkThreadsListData>({
    queryKey: communityKeys.workThreads(),
    queryFn: ({ signal }) => apiFetch<WorkThreadsListData>("/api/work/threads", { signal }),
    enabled: options?.enabled ?? true,
    staleTime: 10_000,
  })
}

export function useWorkLiveSnapshot(channelId: string | null, thread: WorkThreadSummary | null): void {
  const queryClient = useQueryClient()
  const threadStatus = thread?.status ?? null
  const running = threadStatus === "running"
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
    enabled: Boolean(channelId && (running || needsHydration)),
    staleTime: 0,
    gcTime: 0,
  })

  // Bounded gap-recovery refetch: retry /live if needsHydration remains true after settle, then flush to avoid freezing.
  const gapRetriesRef = useRef(0)
  const refetch = query.refetch
  useEffect(() => {
    if (!channelId || !needsHydration) {
      gapRetriesRef.current = 0
      return
    }
    if (query.isFetching || query.dataUpdatedAt === 0) return
    if (gapRetriesRef.current < 2) {
      gapRetriesRef.current += 1
      void refetch()
    } else {
      flushBufferedWorkLiveTurn(channelId, liveTurnId ?? undefined)
    }
  }, [channelId, liveTurnId, needsHydration, query.dataUpdatedAt, query.isFetching, refetch])

  // Apply each fetched /live payload at most once, never reverting a newer or finalized thread back to running.
  const appliedAtRef = useRef(0)
  useEffect(() => {
    if (!channelId || !query.data || query.dataUpdatedAt === 0 || query.dataUpdatedAt === appliedAtRef.current) return
    appliedAtRef.current = query.dataUpdatedAt
    const currentThread = threadRef.current
    const incomingThread = query.data.thread
    const staleFinalizedRunning = Boolean(
      incomingThread?.status === "running"
      && incomingThread.activeTurnId
      && isWorkTurnFinalized(incomingThread.activeTurnId),
    )
    const olderThanCurrent = Boolean(incomingThread && currentThread && incomingThread.updatedAt < currentThread.updatedAt)
    const incomingUsable = Boolean(incomingThread) && !staleFinalizedRunning && !olderThanCurrent
    if (incomingUsable && incomingThread) {
      patchThreadCache(queryClient, incomingThread)
    }
    if (query.data.live) {
      hydrateWorkLiveTurn(channelId, query.data.live)
      return
    }
    if (!incomingUsable || !incomingThread) return
    if (incomingThread.status !== "running") {
      const turnId = currentThread?.activeTurnId ?? getWorkLiveTurn(channelId)?.turnId
      reconcileAndClearLiveTurn(queryClient, channelId, turnId)
    } else {
      flushBufferedWorkLiveTurn(channelId, incomingThread.activeTurnId ?? undefined)
    }
  }, [channelId, query.data, query.dataUpdatedAt, queryClient])

  // Clear stale live turns if REST/reconnect updates thread.status to non-running while WS was disconnected.
  useEffect(() => {
    if (!channelId || !liveTurnId || threadStatus === null || threadStatus === "running") return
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
    mutationFn: ({ channelId, ...body }: { channelId: string; title?: string; runtime?: string; model?: string | null; effort?: string | null }) =>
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
    mutationFn: ({ channelId, ...body }: { channelId: string; content: string; attachments?: string[]; replyToId?: string; clientNonce?: string; runtime?: string; model?: string | null; effort?: string | null }) =>
      apiFetch<{ thread?: WorkThreadSummary; turnId?: string }>(`/api/work/threads/${encodeURIComponent(channelId)}/send`, { method: "POST", body: JSON.stringify(body) }),
    onSuccess: (res) => { if (res.thread) patchThreadCache(queryClient, res.thread) },
  })
}

export function useStopWorkThread() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (channelId: string) =>
      apiFetch<{ thread?: WorkThreadSummary }>(`/api/work/threads/${encodeURIComponent(channelId)}/stop`, { method: "POST" }),
    onSuccess: (res, channelId) => {
      if (res.thread) patchThreadCache(queryClient, res.thread)
      if (res.thread && res.thread.status !== "running") {
        clearWorkLiveTurn(channelId)
      }
    },
  })
}
