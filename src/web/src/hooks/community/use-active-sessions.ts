"use client"

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { queryOptions, useQuery, useQueryClient } from "@tanstack/react-query"
import { createStore, useSelector } from "@tanstack/react-store"
import type { ActiveWorkThreadSnapshot, OwnedBotRuntimeEntry, WorkProjectSummary, WorkThreadSummary } from "@alook/shared"
import { apiFetch } from "@/lib/api/client"
import { useCanonicalProfilesByUserId, useOptionalCommunityDbRegistry } from "@/lib/community-db/projections"
import { botsOptions } from "@/lib/community/bots/bots"
import {
  buildActiveSessionsSnapshot,
  EMPTY_ACTIVE_SESSIONS_SNAPSHOT,
  formatActiveSessionsCount,
  type ActiveSessionsSnapshot,
  type ActiveSessionsWorkThreadInput,
  type OwnedBotSessionInput,
} from "@/lib/community/rail/active-sessions-model"
import { communityKeys } from "@/lib/query-keys"
import { getWorkLiveTurn } from "@/stores/community/work-stream"

export type WorkThreadsCacheData = { projects: WorkProjectSummary[]; threads: WorkThreadSummary[] }

const EMPTY_BOTS: readonly OwnedBotSessionInput[] = Object.freeze([])
const EMPTY_PROJECTS: readonly WorkProjectSummary[] = Object.freeze([])
const EMPTY_THREADS: readonly ActiveSessionsWorkThreadInput[] = Object.freeze([])
export const ACTIVE_SESSIONS_HYDRATION_FALLBACK_MS = 1_500

export function activeSessionsWorkThreadsQueryOptions() {
  return queryOptions<WorkThreadsCacheData>({
    queryKey: communityKeys.workThreads(),
    queryFn: async ({ client, signal }) => {
      const [incoming, { reconcileCloudWorkThreadSummary }] = await Promise.all([
        apiFetch<WorkThreadsCacheData>("/api/work/threads?includeArchived=1", { signal }),
        import("@/lib/community/ws/work-events"),
      ])
      const prevById = new Map((client.getQueryData<WorkThreadsCacheData>(communityKeys.workThreads())?.threads ?? []).map((t) => [t.channelId, t]))
      return { ...incoming, threads: incoming.threads.map((t) => reconcileCloudWorkThreadSummary(prevById.get(t.channelId), t, client)) }
    },
    staleTime: 60_000,
  })
}

const absentRuntimeStore = createStore<{
  botRuntimeById: ReadonlyMap<string, OwnedBotRuntimeEntry>
  botRuntimeHydrated: boolean
  activeWorkThreadsById: ReadonlyMap<string, ActiveWorkThreadSnapshot>
  profileAccountEpoch: number
}>({
  botRuntimeById: new Map(),
  botRuntimeHydrated: true,
  activeWorkThreadsById: new Map(),
  profileAccountEpoch: 0,
})

export function useActiveSessions({ enabled, isWorkThreadsRoute = false }: { enabled: boolean; isWorkThreadsRoute?: boolean }): ActiveSessionsSnapshot {
  const queryClient = useQueryClient()
  const registry = useOptionalCommunityDbRegistry()
  const wsStore = registry?.runtime.ws ?? absentRuntimeStore
  const botsQuery = useQuery({ ...botsOptions(), enabled })
  const ownedBots = useMemo<readonly OwnedBotSessionInput[]>(() => botsQuery.data?.bots ?? EMPTY_BOTS, [botsQuery.data?.bots])
  const ownedBotIds = useMemo(() => ownedBots.filter((b) => b.isActive !== false).map((b) => b.id), [ownedBots])
  const profilesByUserId = useCanonicalProfilesByUserId(ownedBotIds, enabled && ownedBotIds.length > 0)

  const botRuntimeById = useSelector(
    enabled ? wsStore : absentRuntimeStore,
    (s) => s.botRuntimeById,
  )
  const botRuntimeHydrated = useSelector(
    enabled ? wsStore : absentRuntimeStore,
    (s) => s.botRuntimeHydrated,
  )
  const activeWorkThreadsById = useSelector(
    enabled ? wsStore : absentRuntimeStore,
    (s) => s.activeWorkThreadsById,
  )
  const accountEpoch = useSelector(
    enabled ? wsStore : absentRuntimeStore,
    (s) => s.profileAccountEpoch,
  )

  const hasCachedThreads = queryClient.getQueryData<WorkThreadsCacheData>(communityKeys.workThreads()) !== undefined
  const hasMissingProjectName = useMemo(() => {
    if (hasCachedThreads) return false
    for (const thread of activeWorkThreadsById.values()) {
      if (thread.projectId && !thread.projectName) return true
    }
    return false
  }, [activeWorkThreadsById, hasCachedThreads])

  const workThreadsQueryEnabled = enabled && (isWorkThreadsRoute || hasCachedThreads || hasMissingProjectName)
  const workThreadsQuery = useQuery({
    ...activeSessionsWorkThreadsQueryOptions(),
    enabled: workThreadsQueryEnabled,
  })

  const botsReady = botsQuery.data !== undefined || botsQuery.isError
  const allSourcesSettled = enabled && botsReady && botRuntimeHydrated

  const [fallbackEpoch, setFallbackEpoch] = useState<number | null>(null)
  const isRevealed = enabled && (allSourcesSettled || fallbackEpoch === accountEpoch)

  useEffect(() => {
    if (!enabled || allSourcesSettled || fallbackEpoch === accountEpoch) return
    const timer = globalThis.setTimeout(() => {
      setFallbackEpoch(accountEpoch)
    }, ACTIVE_SESSIONS_HYDRATION_FALLBACK_MS)
    return () => globalThis.clearTimeout(timer)
  }, [accountEpoch, allSourcesSettled, enabled, fallbackEpoch])

  const workProjects = workThreadsQuery.data?.projects ?? EMPTY_PROJECTS
  const workThreads = useMemo<readonly ActiveSessionsWorkThreadInput[]>(() => {
    if (!botRuntimeHydrated) return workThreadsQuery.data?.threads ?? EMPTY_THREADS
    const projectNameById = workProjects.length > 0 ? new Map(workProjects.map((p) => [p.id, p.name])) : null
    const cachedById = workThreadsQuery.data?.threads.length
      ? new Map(workThreadsQuery.data.threads.map((t) => [t.channelId, t]))
      : null
    const merged: ActiveSessionsWorkThreadInput[] = []
    for (const thread of activeWorkThreadsById.values()) {
      const cached = cachedById?.get(thread.channelId)
      merged.push({
        channelId: thread.channelId,
        title: thread.title,
        projectId: thread.projectId,
        projectName: thread.projectName ?? (thread.projectId ? (projectNameById?.get(thread.projectId) ?? null) : null),
        runtime: cached?.runtime ?? null,
        model: cached?.model ?? null,
        status: "running" as const,
        archivedAt: null,
        updatedAt: thread.updatedAt,
        lastMessageAt: thread.lastMessageAt,
      })
    }
    if (workThreadsQuery.data) {
      for (const cached of workThreadsQuery.data.threads) {
        if (activeWorkThreadsById.has(cached.channelId) || cached.archivedAt || cached.status !== "running") continue
        const live = getWorkLiveTurn(cached.channelId)
        if (live && !live.terminal && live.localPendingSync) merged.push(cached)
      }
    }
    return merged.length > 0 ? merged : EMPTY_THREADS
  }, [activeWorkThreadsById, botRuntimeHydrated, workProjects, workThreadsQuery.data])

  return useMemo(
    () => (isRevealed ? buildActiveSessionsSnapshot({ ownedBots, profilesByUserId, botRuntimeById, workProjects, workThreads }) : EMPTY_ACTIVE_SESSIONS_SNAPSHOT),
    [isRevealed, ownedBots, profilesByUserId, botRuntimeById, workProjects, workThreads],
  )
}

export type ActiveSessionsDigitTransition = { from: string; to: string; direction: "up" | "down"; seq: number }

export function useActiveSessionsMeterInteraction({
  total,
  enableHover,
  persistWhenPinned,
  initialOpen,
  closeSignal = 0,
  onOpen,
}: {
  total: number
  enableHover: boolean
  persistWhenPinned: boolean
  initialOpen: boolean
  closeSignal?: number
  onOpen?: () => void
}) {
  const [mode, setMode] = useState<"closed" | "hover" | "pinned">(() => (initialOpen ? "pinned" : "closed"))
  const [prevCloseSignal, setPrevCloseSignal] = useState(closeSignal)
  const [transition, setTransition] = useState<ActiveSessionsDigitTransition | null>(null)
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const prevTotalRef = useRef(total)
  const transitionSeqRef = useRef(0)

  if (closeSignal !== prevCloseSignal) {
    setPrevCloseSignal(closeSignal)
    if (mode !== "closed") setMode("closed")
  }

  const clearCloseTimer = useCallback(() => {
    if (closeTimerRef.current !== null) { clearTimeout(closeTimerRef.current); closeTimerRef.current = null }
  }, [])
  useEffect(() => clearCloseTimer, [clearCloseTimer])
  useEffect(() => {
    if (mode === "closed") clearCloseTimer()
  }, [clearCloseTimer, mode])

  useEffect(() => {
    const prev = prevTotalRef.current
    prevTotalRef.current = total
    if (total === prev || prev <= 0 || total <= 0) return
    const from = formatActiveSessionsCount(prev), to = formatActiveSessionsCount(total)
    if (from === to) return
    transitionSeqRef.current += 1
    setTransition({ from, to, direction: total > prev ? "up" : "down", seq: transitionSeqRef.current })
    const doneTimer = setTimeout(() => setTransition(null), 640)
    return () => clearTimeout(doneTimer)
  }, [total])

  const handlePointerEnter = useCallback((e?: { pointerType?: string }) => {
    if (!enableHover || e?.pointerType === "touch") return
    clearCloseTimer()
    if (mode === "closed") onOpen?.()
    setMode((m) => (m === "closed" ? "hover" : m))
  }, [clearCloseTimer, enableHover, mode, onOpen])

  const handlePointerLeave = useCallback((e?: { pointerType?: string }) => {
    if (!enableHover || e?.pointerType === "touch") return
    clearCloseTimer()
    closeTimerRef.current = setTimeout(() => { closeTimerRef.current = null; setMode((m) => (m === "hover" ? "closed" : m)) }, 120)
  }, [clearCloseTimer, enableHover])

  const close = useCallback(() => { clearCloseTimer(); setMode("closed") }, [clearCloseTimer])

  const handleOpenChange = useCallback((nextOpen: boolean, details?: { reason?: string; cancel?: () => void }) => {
    if (details?.reason === "trigger-press") {
      clearCloseTimer()
      if (mode === "hover") { details.cancel?.(); onOpen?.(); setMode("pinned"); return }
      const nextMode = mode === "pinned" ? "closed" : "pinned"
      if (nextMode === "pinned") onOpen?.()
      setMode(nextMode)
      return
    }
    if (!nextOpen && persistWhenPinned && mode === "pinned") { details?.cancel?.(); return }
    clearCloseTimer()
    if (nextOpen) onOpen?.()
    setMode(nextOpen ? "pinned" : "closed")
  }, [clearCloseTimer, mode, onOpen, persistWhenPinned])

  return { open: mode !== "closed", pinned: mode === "pinned", transition, close, handlePointerEnter, handlePointerLeave, handleOpenChange }
}
