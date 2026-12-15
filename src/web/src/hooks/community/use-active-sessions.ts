"use client"

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { createStore, useSelector } from "@tanstack/react-store"
import type { BotCloneSummary, WorkProjectSummary, WorkThreadSummary } from "@alook/shared"
import { apiFetch } from "@/lib/api/client"
import { useCanonicalProfilesByUserId, useOptionalCommunityDbRegistry } from "@/lib/community-db/projections"
import { botsOptions } from "@/lib/community/bots/bots"
import type { Presence } from "@/lib/community/models/people"
import {
  buildActiveSessionsSnapshot,
  EMPTY_ACTIVE_SESSIONS_SNAPSHOT,
  type ActiveSessionsSnapshot,
  type OwnedBotSessionInput,
} from "@/lib/community/rail/active-sessions-model"
import { communityKeys } from "@/lib/query-keys"

type WorkThreadsCacheData = {
  projects: WorkProjectSummary[]
  threads: WorkThreadSummary[]
}

type WsOwnedSlice = {
  presenceByUserId: ReadonlyMap<string, Presence>
  botActivityById: ReadonlyMap<string, { statusEmoji: string | null; statusText: string | null } | null>
  botClonesById: ReadonlyMap<string, readonly BotCloneSummary[]>
}

type MeterPopoverMode = "closed" | "hover" | "pinned"

const EMPTY_BOTS: readonly OwnedBotSessionInput[] = Object.freeze([])
const EMPTY_PROJECTS: readonly WorkProjectSummary[] = Object.freeze([])
const EMPTY_THREADS: readonly WorkThreadSummary[] = Object.freeze([])
const INTERACTION_EVENTS = ["pointerdown", "pointermove", "keydown", "touchstart", "wheel"] as const
const HOVER_CLOSE_BUFFER_MS = 120
const VALUE_POP_DURATION_MS = 220

const absentWsStore = createStore<WsOwnedSlice>({
  presenceByUserId: new Map(),
  botActivityById: new Map(),
  botClonesById: new Map(),
})

function useDeferredWorkThreadsFetchReady(
  enabled: boolean,
  isWorkThreadsRoute: boolean,
  eagerWorkThreads: boolean,
): boolean {
  const queryClient = useQueryClient()
  const hasCachedData = queryClient.getQueryData<WorkThreadsCacheData>(communityKeys.workThreads()) !== undefined
  const [interacted, setInteracted] = useState(false)

  useEffect(() => {
    if (!enabled || isWorkThreadsRoute || eagerWorkThreads || hasCachedData || interacted) return
    if (typeof window === "undefined") return
    const activate = () => setInteracted(true)
    const opts: AddEventListenerOptions = { passive: true, once: true }
    for (const evt of INTERACTION_EVENTS) window.addEventListener(evt, activate, opts)
    return () => {
      for (const evt of INTERACTION_EVENTS) window.removeEventListener(evt, activate)
    }
  }, [eagerWorkThreads, enabled, hasCachedData, interacted, isWorkThreadsRoute])

  return enabled && (isWorkThreadsRoute || eagerWorkThreads || hasCachedData || interacted)
}

function areOwnedWsSlicesEqual(
  botIds: readonly string[],
  prev: WsOwnedSlice,
  next: WsOwnedSlice,
): boolean {
  if (prev === next || botIds.length === 0) return true
  for (const botId of botIds) {
    if (prev.presenceByUserId.get(botId) !== next.presenceByUserId.get(botId)) return false
    const prevAct = prev.botActivityById.get(botId)
    const nextAct = next.botActivityById.get(botId)
    if (prevAct !== nextAct) {
      if (!prevAct || !nextAct) return false
      if (prevAct.statusEmoji !== nextAct.statusEmoji || prevAct.statusText !== nextAct.statusText) return false
    }
    if (prev.botClonesById.get(botId) !== next.botClonesById.get(botId)) return false
  }
  return true
}

export function useActiveSessions({
  enabled,
  isWorkThreadsRoute = false,
  eagerWorkThreads = false,
}: {
  enabled: boolean
  isWorkThreadsRoute?: boolean
  eagerWorkThreads?: boolean
}): ActiveSessionsSnapshot {
  const queryClient = useQueryClient()
  const registry = useOptionalCommunityDbRegistry()

  const botsQuery = useQuery({ ...botsOptions(), enabled })
  const ownedBots = useMemo<readonly OwnedBotSessionInput[]>(
    () => botsQuery.data?.bots ?? EMPTY_BOTS,
    [botsQuery.data?.bots],
  )
  const ownedBotIds = useMemo(
    () => ownedBots.filter((bot) => bot.isActive !== false).map((bot) => bot.id),
    [ownedBots],
  )
  const profilesByUserId = useCanonicalProfilesByUserId(ownedBotIds, enabled && ownedBotIds.length > 0)

  const wsSlice = useSelector(
    enabled && registry?.runtime.ws ? registry.runtime.ws : absentWsStore,
    (state): WsOwnedSlice => ({
      presenceByUserId: state.presenceByUserId,
      botActivityById: state.botActivityById,
      botClonesById: state.botClonesById,
    }),
    { compare: (prev, next) => areOwnedWsSlicesEqual(ownedBotIds, prev, next) },
  )

  const workThreadsFetchEnabled = useDeferredWorkThreadsFetchReady(
    enabled,
    isWorkThreadsRoute,
    eagerWorkThreads,
  )

  const workThreadsQuery = useQuery<WorkThreadsCacheData>({
    queryKey: communityKeys.workThreads(),
    queryFn: async ({ signal }) => {
      const [incoming, { reconcileCloudWorkThreadSummary }] = await Promise.all([
        apiFetch<WorkThreadsCacheData>("/api/work/threads?includeArchived=1", { signal }),
        import("@/lib/community/ws/work-events"),
      ])
      const prev = queryClient.getQueryData<WorkThreadsCacheData>(communityKeys.workThreads())
      const prevById = new Map((prev?.threads ?? []).map((t) => [t.channelId, t]))
      return {
        ...incoming,
        threads: incoming.threads.map((thread) =>
          reconcileCloudWorkThreadSummary(prevById.get(thread.channelId), thread, queryClient),
        ),
      }
    },
    enabled: workThreadsFetchEnabled,
    staleTime: 60_000,
  })

  const workProjects = workThreadsQuery.data?.projects ?? EMPTY_PROJECTS
  const workThreads = workThreadsQuery.data?.threads ?? EMPTY_THREADS

  return useMemo(() => {
    if (!enabled) return EMPTY_ACTIVE_SESSIONS_SNAPSHOT
    return buildActiveSessionsSnapshot({
      ownedBots,
      profilesByUserId,
      presenceByUserId: wsSlice.presenceByUserId,
      botActivityById: wsSlice.botActivityById,
      botClonesById: wsSlice.botClonesById,
      workProjects,
      workThreads,
    })
  }, [enabled, ownedBots, profilesByUserId, wsSlice, workProjects, workThreads])
}

export function useActiveSessionsMeterInteraction({
  total,
  enableHover,
  initialOpen,
}: {
  total: number
  enableHover: boolean
  initialOpen: boolean
}) {
  const [mode, setMode] = useState<MeterPopoverMode>(() => (initialOpen ? "pinned" : "closed"))
  const [popping, setPopping] = useState(false)
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const popTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const prevTotalRef = useRef(total)

  const clearCloseTimer = useCallback(() => {
    if (closeTimerRef.current !== null) {
      clearTimeout(closeTimerRef.current)
      closeTimerRef.current = null
    }
  }, [])

  useEffect(() => () => {
    clearCloseTimer()
    if (popTimerRef.current !== null) clearTimeout(popTimerRef.current)
  }, [clearCloseTimer])

  useEffect(() => {
    const prev = prevTotalRef.current
    prevTotalRef.current = total
    if (total > prev && prev > 0) {
      setPopping(true)
      if (popTimerRef.current !== null) clearTimeout(popTimerRef.current)
      popTimerRef.current = setTimeout(() => {
        popTimerRef.current = null
        setPopping(false)
      }, VALUE_POP_DURATION_MS)
    }
  }, [total])

  const handlePointerEnter = useCallback(() => {
    if (!enableHover) return
    clearCloseTimer()
    setMode((prev) => (prev === "closed" ? "hover" : prev))
  }, [clearCloseTimer, enableHover])

  const handlePointerLeave = useCallback(() => {
    if (!enableHover) return
    clearCloseTimer()
    closeTimerRef.current = setTimeout(() => {
      closeTimerRef.current = null
      setMode((prev) => (prev === "hover" ? "closed" : prev))
    }, HOVER_CLOSE_BUFFER_MS)
  }, [clearCloseTimer, enableHover])

  const handleOpenChange = useCallback(
    (nextOpen: boolean, details?: { reason?: string }) => {
      clearCloseTimer()
      if (details?.reason === "trigger-press") {
        setMode((prev) => (prev === "pinned" ? "closed" : "pinned"))
        return
      }
      setMode(nextOpen ? "pinned" : "closed")
    },
    [clearCloseTimer],
  )

  return {
    open: mode !== "closed",
    popping,
    handlePointerEnter,
    handlePointerLeave,
    handleOpenChange,
  }
}
