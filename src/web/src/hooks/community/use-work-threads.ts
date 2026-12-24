"use client"

import { useEffect, useRef } from "react"
import { useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query"
import type { WorkLiveTurnSnapshot, WorkProjectSummary, WorkThreadSummary } from "@alook/shared"
import { apiFetch } from "@/lib/api/client"
import { measureAnalyticsOperation } from "@/lib/analytics-foundation"
import { captureAnalyticsOwner } from "@/lib/analytics-owner"
import { captureFirstHumanMessage } from "@/lib/product-analytics"
import { ApiError } from "@/lib/errors"
import { communityKeys } from "@/lib/query-keys"
import { getCommunityDbRegistry } from "@/lib/community-db/collections"
import { retireCommunityChannelReading } from "@/lib/community-db/sync"
import { normalizeRuntimes, resolveDefaultWorkRuntime, type MachineSummary } from "@/lib/community/bots/machines"
import { reconcileFocusedMessageQueries } from "@/lib/community/messages/message-reconcile"
import { workThreadHref } from "@/lib/community/navigation/community-route"
import { commitLastCommunityRoute } from "@/lib/community/navigation/last-community-route"
import { setLastWorkThreadId } from "@/lib/community/navigation/last-work-thread"
import {
  guardIncomingCloudWorkThreadSummary,
  hasPersistedWorkTurnMessage,
  isWorkThreadActiveStatus,
  patchWorkThreadCacheSafe,
  pruneWorkThreadFromCache,
  reconcileCloudWorkThreadSummary,
  type WorkThreadsListData,
} from "@/lib/community/ws/work-events"
import { useCommunityRuntime } from "@/stores/community/runtime"
import { useCommunityWsStore, type CommunityWsConnectionStatus } from "@/stores/community/ws"
import {
  beginWorkTurnTelemetry,
  clearWorkLiveTurn,
  finishWorkTurnTelemetry,
  flushBufferedWorkLiveTurn,
  getWorkLiveTurn,
  hydrateWorkLiveTurn,
  isEmptyLocalTerminalTurn,
  isWorkTurnEnded,
  useWorkLiveTurnId,
  useWorkLiveTurnLocalPendingSync,
  useWorkLiveTurnNeedsHydration,
  useWorkLiveTurnOptimisticPending,
  useWorkLiveTurnPendingInput,
} from "@/stores/community/work-stream"
import { communityWsSubscribe, communityWsUnsubscribe } from "./use-community-ws"
import {
  checkWorkProjectCwdLocalFirst,
  respondWorkInputLocalFirst,
  sendWorkTurnLocalFirst,
  stopWorkThreadLocalFirst,
  useLocalWorkSnapshotHydration,
  type RespondWorkInputPayload,
  type SendWorkTurnInput,
} from "./use-work-local-win"

const inFlightReconciles = new Set<string>()

function reconcileAndClearLiveTurn(queryClient: QueryClient, channelId: string, turnId?: string): void {
  if (turnId && hasPersistedWorkTurnMessage(queryClient, channelId, turnId)) {
    clearWorkLiveTurn(channelId, turnId)
    return
  }
  const currentLive = getWorkLiveTurn(channelId)
  const isNonEmptyLocalTerminal = Boolean(currentLive?.terminal && !isEmptyLocalTerminalTurn(currentLive))
  const key = `${channelId}:${turnId ?? ""}`
  if (inFlightReconciles.has(key)) return
  inFlightReconciles.add(key)
  void reconcileFocusedMessageQueries(queryClient, "dm", channelId)
    .catch(() => {})
    .finally(() => {
      inFlightReconciles.delete(key)
      if (turnId) {
        if (!isNonEmptyLocalTerminal || hasPersistedWorkTurnMessage(queryClient, channelId, turnId)) {
          clearWorkLiveTurn(channelId, turnId)
        }
      }
    })
}

export function pickDefaultWorkRuntime(
  machine: MachineSummary | undefined,
  bots?: ReadonlyArray<{ runtime?: string | null; isActive?: boolean }> | null,
): string {
  const opts = normalizeRuntimes(machine)
  const healthyIds = opts.filter((r) => !r.unhealthy).map((r) => r.id)
  const candidateIds = healthyIds.length > 0 ? healthyIds : opts.map((r) => r.id)
  return resolveDefaultWorkRuntime(candidateIds, bots) || "codex"
}

function patchThreadCache(queryClient: QueryClient, thread: WorkThreadSummary, source: "server" | "local" = "server") {
  patchWorkThreadCacheSafe(queryClient, thread, { source })
}

export { useWorkElapsedNow } from "./use-work-elapsed-now"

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
      if (hasActiveThread) {
        setLastWorkThreadId(channelId)
        commitLastCommunityRoute(userId, workThreadHref(channelId))
      }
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
  channelId,
  hasThread,
  hasListData,
  isFetching,
  isError,
  routeCommitted = true,
  onDeleted,
  onColdEntryMissing,
}: {
  channelId: string
  hasThread: boolean
  hasListData: boolean
  isFetching: boolean
  isError: boolean
  routeCommitted?: boolean
  onDeleted: () => void
  onColdEntryMissing?: () => void
}): void {
  const prevChannelIdRef = useRef(channelId)
  const hadThreadRef = useRef(false)
  const notifiedDeletedRef = useRef(false)
  const notifiedMissingRef = useRef(false)
  useEffect(() => {
    if (prevChannelIdRef.current !== channelId) {
      prevChannelIdRef.current = channelId
      hadThreadRef.current = false
      notifiedDeletedRef.current = false
      notifiedMissingRef.current = false
    }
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
  }, [channelId, hasListData, hasThread, isError, isFetching, onColdEntryMissing, onDeleted, routeCommitted])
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

export function useIsMountedRef(): { readonly current: boolean } {
  const ref = useRef(true)
  useEffect(() => {
    ref.current = true
    return () => {
      ref.current = false
    }
  }, [])
  return ref
}

export function useWorkThreads(options?: { enabled?: boolean }) {
  const queryClient = useQueryClient()
  return useQuery<WorkThreadsListData>({
    queryKey: communityKeys.workThreads(),
    queryFn: async ({ signal }) => {
      const incoming = await apiFetch<WorkThreadsListData>("/api/work/threads?includeArchived=1", { signal })
      const prev = queryClient.getQueryData<WorkThreadsListData>(communityKeys.workThreads())
      const prevById = new Map((prev?.threads ?? []).map((t) => [t.channelId, t]))
      return {
        ...incoming,
        threads: incoming.threads.map((thread) =>
          reconcileCloudWorkThreadSummary(prevById.get(thread.channelId), thread, queryClient),
        ),
      }
    },
    enabled: options?.enabled ?? true,
    staleTime: 60_000,
  })
}

export function useWorkLiveSnapshot(
  channelId: string | null,
  thread: WorkThreadSummary | null,
  machineOnline = true,
  currentUserId?: string | null,
): void {
  const queryClient = useQueryClient()
  const liveTurnId = useWorkLiveTurnId(channelId)
  const needsHydration = useWorkLiveTurnNeedsHydration(channelId)
  const { isLocal, snapshotFailed } = useLocalWorkSnapshotHydration(channelId, thread, currentUserId, needsHydration)
  const threadStatus = thread?.status ?? null
  const threadUpdatedAt = thread?.updatedAt ?? null
  const isActive = isWorkThreadActiveStatus(threadStatus)
  const localPendingSync = useWorkLiveTurnLocalPendingSync(channelId)
  const optimisticPending = useWorkLiveTurnOptimisticPending(channelId)
  const liveTurnPendingInput = useWorkLiveTurnPendingInput(channelId)
  const cloudLiveAllowed = !isLocal || snapshotFailed
  const cloudLiveEnabled = Boolean(
    channelId
    && cloudLiveAllowed
    && (isActive || needsHydration)
    && !((localPendingSync || optimisticPending) && !needsHydration),
  )
  const threadRef = useRef(thread)
  useEffect(() => { threadRef.current = thread }, [thread])

  const query = useQuery<{ thread?: WorkThreadSummary; live: WorkLiveTurnSnapshot | null }>({
    queryKey: [...communityKeys.workThreads(), "live", channelId ?? "none"],
    queryFn: ({ signal }) =>
      apiFetch<{ thread?: WorkThreadSummary; live: WorkLiveTurnSnapshot | null }>(
        `/api/work/threads/${encodeURIComponent(channelId!)}/live`,
        { signal },
      ),
    enabled: cloudLiveEnabled,
    retry: (failureCount, error) => !isHttpNotFoundError(error) && failureCount < 2,
    structuralSharing: false,
    staleTime: 0,
    gcTime: 15_000,
  })

  const refetch = query.refetch
  const pendingInputRetryTurnRef = useRef<string | null>(null)
  const activeTurnId = thread?.activeTurnId ?? null
  const hasPendingInput = Boolean(thread?.pendingInput || liveTurnPendingInput)

  const prevMachineOnlineRef = useRef<{ channelId: string | null; online: boolean }>({
    channelId,
    online: machineOnline,
  })
  const prevActiveTurnRef = useRef<{ channelId: string | null; activeTurnId: string | null }>({
    channelId,
    activeTurnId,
  })
  const reconnectPendingRef = useRef(false)
  const reconnectRetriesRef = useRef(0)
  const reconnectBaseUpdatedAtRef = useRef<string | null>(null)
  const reconnectTimerRef = useRef<number | null>(null)

  useEffect(() => () => {
    clearTimerRef(reconnectTimerRef)
  }, [])

  // Refetch /live when an active turn rolls over to a new turnId on the same thread (e.g. cross-client auto-drain).
  useEffect(() => {
    const prev = prevActiveTurnRef.current
    prevActiveTurnRef.current = { channelId, activeTurnId }
    if (prev.channelId !== channelId) return
    if (!channelId || !cloudLiveEnabled || !machineOnline || !activeTurnId || activeTurnId === prev.activeTurnId) return
    const currentLive = getWorkLiveTurn(channelId)
    if (currentLive && !currentLive.terminal && !currentLive.needsHydration && currentLive.turnId === activeTurnId) return
    reconnectRetriesRef.current = 0
    clearTimerRef(reconnectTimerRef)
    void refetch()
  }, [activeTurnId, channelId, cloudLiveEnabled, machineOnline, refetch])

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
    if (!machineOnline || !isActive || !cloudLiveEnabled) {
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
  }, [activeTurnId, channelId, cloudLiveEnabled, hasPendingInput, isActive, machineOnline, refetch, threadStatus])

  // Self-heal missing pendingInput if a waiting_input thread loaded from D1 without DO ephemeral payload yet.
  useEffect(() => {
    if (!channelId || !cloudLiveEnabled || threadStatus !== "waiting_input" || !activeTurnId || hasPendingInput) {
      if (threadStatus !== "waiting_input") pendingInputRetryTurnRef.current = null
      return
    }
    if (!machineOnline || query.isFetching || pendingInputRetryTurnRef.current === activeTurnId) return
    pendingInputRetryTurnRef.current = activeTurnId
    void refetch()
  }, [activeTurnId, channelId, cloudLiveEnabled, hasPendingInput, machineOnline, query.isFetching, refetch, threadStatus])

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
    const currentLive = getWorkLiveTurn(channelId)
    const isProtectedLocal = Boolean(currentLive && !currentLive.terminal && (currentLive.localPendingSync || currentLive.optimisticPending))
    const staleFinalizedActive = Boolean(
      incomingThread
      && isWorkThreadActiveStatus(incomingThread.status)
      && incomingThread.activeTurnId
      && isWorkTurnEnded(incomingThread.activeTurnId),
    )
    const olderThanCurrent = Boolean(incomingThread && currentThread && incomingThread.updatedAt < currentThread.updatedAt)
    const guardedIncoming = incomingThread
      ? guardIncomingCloudWorkThreadSummary(currentThread ?? undefined, incomingThread, {
          allowNullWhenUnresolvable: true,
          queryClient,
        })
      : null
    const incomingUsable = Boolean(guardedIncoming) && !staleFinalizedActive && !olderThanCurrent
    if (incomingUsable && guardedIncoming) {
      const enriched: WorkThreadSummary = liveSnapshot
        ? {
            ...guardedIncoming,
            ...(liveSnapshot.pendingInput !== undefined ? { pendingInput: liveSnapshot.pendingInput } : {}),
            ...(liveSnapshot.sessionPhase !== undefined ? { sessionPhase: liveSnapshot.sessionPhase } : {}),
            ...(liveSnapshot.usage !== undefined ? { lastUsage: liveSnapshot.usage } : {}),
            ...(liveSnapshot.subagents !== undefined ? { subagents: liveSnapshot.subagents } : {}),
          }
        : guardedIncoming
      patchThreadCache(queryClient, enriched, guardedIncoming === incomingThread ? "server" : "local")
    }
    if (liveSnapshot) {
      reconnectPendingRef.current = false
      reconnectRetriesRef.current = 0
      clearTimerRef(reconnectTimerRef)
      hydrateWorkLiveTurn(channelId, liveSnapshot)
      return
    }
    if (incomingUsable && guardedIncoming && !isWorkThreadActiveStatus(guardedIncoming.status)) {
      if (isProtectedLocal) return
      reconnectPendingRef.current = false
      reconnectRetriesRef.current = 0
      clearTimerRef(reconnectTimerRef)
      const turnId = currentThread?.activeTurnId ?? getWorkLiveTurn(channelId)?.turnId
      reconcileAndClearLiveTurn(queryClient, channelId, turnId)
      return
    }
    const stillActive = isWorkThreadActiveStatus(
      incomingUsable && guardedIncoming ? guardedIncoming.status : currentThread?.status,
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
    } else if (machineOnline && !currentLive && reconnectRetriesRef.current < MAX_RECONNECT_RETRIES) {
      // Cross-client switch into a freshly started or Local-Win turn before DO liveTurns
      // is populated: retry /live boundedly instead of staying blank forever.
      reconnectRetriesRef.current += 1
      clearTimerRef(reconnectTimerRef)
      reconnectTimerRef.current = window.setTimeout(() => {
        reconnectTimerRef.current = null
        void refetch()
      }, RECONNECT_RETRY_DELAY_MS)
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
    const currentLive = getWorkLiveTurn(channelId)
    if (currentLive && !currentLive.terminal && (currentLive.localPendingSync || currentLive.optimisticPending)) return
    if (currentLive?.terminal) {
      if (isEmptyLocalTerminalTurn(currentLive) || hasPersistedWorkTurnMessage(queryClient, channelId, liveTurnId)) {
        clearWorkLiveTurn(channelId, liveTurnId)
      }
      return
    }
    reconcileAndClearLiveTurn(queryClient, channelId, liveTurnId)
  }, [channelId, liveTurnId, queryClient, threadStatus])
}

export async function checkWorkProjectCwd(
  machineId: string,
  cwd: string,
  currentUserId?: string | null,
) {
  return checkWorkProjectCwdLocalFirst(machineId, cwd, currentUserId)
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

export function useUpdateWorkProject() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ projectId, ...body }: { projectId: string; name?: string; gitBranch?: string | null; defaultRuntime?: string | null; defaultModel?: string | null; defaultEffort?: string | null }) =>
      apiFetch<{ project: WorkProjectSummary }>(`/api/work/projects/${encodeURIComponent(projectId)}`, { method: "PATCH", body: JSON.stringify(body) }),
    onSuccess: ({ project }) => {
      queryClient.setQueryData<WorkThreadsListData>(communityKeys.workThreads(), (prev) =>
        prev
          ? { ...prev, projects: prev.projects.map((p) => (p.id === project.id ? project : p)) }
          : prev,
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
    onSuccess: ({ thread }) => {
      patchThreadCache(queryClient, thread)
      if (thread.projectId) {
        queryClient.setQueryData<WorkThreadsListData>(communityKeys.workThreads(), (prev) => {
          if (!prev) return prev
          let changed = false
          const projects = prev.projects.map((project) => {
            if (project.id !== thread.projectId || project.defaultRuntime) return project
            changed = true
            return {
              ...project,
              defaultRuntime: thread.runtime,
              defaultModel: thread.model,
              defaultEffort: thread.effort,
            }
          })
          return changed ? { ...prev, projects } : prev
        })
      }
    },
  })
}

export function useUpdateWorkThread() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ channelId, ...body }: { channelId: string; title?: string; runtime?: string; model?: string | null; effort?: string | null; pinned?: boolean; archived?: boolean }) =>
      apiFetch<{ thread: WorkThreadSummary }>(`/api/work/threads/${encodeURIComponent(channelId)}`, { method: "PATCH", body: JSON.stringify(body) }),
    onSuccess: ({ thread }, variables) => {
      const prev = queryClient
        .getQueryData<WorkThreadsListData>(communityKeys.workThreads())
        ?.threads.find((t) => t.channelId === thread.channelId)
      const runtimeChanged = Boolean(variables.runtime !== undefined && prev && prev.runtime !== variables.runtime)
      patchThreadCache(queryClient, runtimeChanged ? { ...thread, externalSessionId: null } : thread)
    },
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

export function captureWorkbenchFirstHumanMessage(queryClient: QueryClient, userId?: string | null): void {
  const registry = getCommunityDbRegistry(queryClient)
  captureFirstHumanMessage(
    userId ?? registry?.accountId,
    "workbench",
    registry ? captureAnalyticsOwner(registry.runtime.lifecycle) : undefined,
  )
}

export function useSendWorkTurn(currentUserId?: string | null) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (input: SendWorkTurnInput) => measureAnalyticsOperation(
      input.mode === "steer" ? "work.steer" : "message.send",
      () => sendWorkTurnLocalFirst(queryClient, input, currentUserId),
      { surface: "workbench" },
    ),
    onSuccess: (res, input) => {
      if (res.thread && !res.localDispatched) patchThreadCache(queryClient, res.thread)
      if (res.turnId && input.mode !== "steer" && input.mode !== "queue") {
        beginWorkTurnTelemetry(res.turnId, res.localDispatched ? "local_bridge" : "cloud_ws")
      }
      captureWorkbenchFirstHumanMessage(queryClient, currentUserId)
    },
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

export function useRespondWorkInput(currentUserId?: string | null) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (input: RespondWorkInputPayload) => respondWorkInputLocalFirst(queryClient, input, currentUserId),
    onSuccess: () => {
      captureWorkbenchFirstHumanMessage(queryClient, currentUserId)
    },
  })
}

export function useStopWorkThread(currentUserId?: string | null) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (channelId: string) => measureAnalyticsOperation(
      "work.stop",
      () => stopWorkThreadLocalFirst(queryClient, channelId, currentUserId),
      { surface: "workbench" },
    ),
    onSuccess: (res, channelId) => {
      const live = getWorkLiveTurn(channelId)
      const prevTurnId = live?.turnId
        ?? queryClient.getQueryData<WorkThreadsListData>(communityKeys.workThreads())?.threads.find((t) => t.channelId === channelId)?.activeTurnId
        ?? null
      if (res.thread) patchThreadCache(queryClient, res.thread)
      if (res.stopped !== false && res.thread && !isWorkThreadActiveStatus(res.thread.status)) {
        if (prevTurnId) finishWorkTurnTelemetry(prevTurnId, "interrupted", "cloud_ws")
        if (
          live?.turnId
          && !live.localPendingSync
          && (!live.terminal || isEmptyLocalTerminalTurn(live) || hasPersistedWorkTurnMessage(queryClient, channelId, live.turnId))
        ) {
          clearWorkLiveTurn(channelId, live.turnId)
        }
      }
    },
  })
}

export function useDismissWhen(shouldDismiss: boolean, onDismiss?: () => void): void {
  const onDismissRef = useRef(onDismiss)
  useEffect(() => {
    onDismissRef.current = onDismiss
  }, [onDismiss])
  useEffect(() => {
    if (shouldDismiss) onDismissRef.current?.()
  }, [shouldDismiss])
}
