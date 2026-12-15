"use client"

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { createStore, useSelector } from "@tanstack/react-store"
import type { BotCloneSummary, WorkProjectSummary, WorkThreadSummary } from "@alook/shared"
import { apiFetch } from "@/lib/api/client"
import { useCanonicalProfilesByUserId, useOptionalCommunityDbRegistry } from "@/lib/community-db/projections"
import { botsOptions } from "@/lib/community/bots/bots"
import {
  buildActiveSessionsSnapshot,
  EMPTY_ACTIVE_SESSIONS_SNAPSHOT,
  type ActiveSessionsSnapshot,
  type OwnedBotSessionInput,
} from "@/lib/community/rail/active-sessions-model"
import { communityKeys } from "@/lib/query-keys"

type WorkThreadsCacheData = { projects: WorkProjectSummary[]; threads: WorkThreadSummary[] }

const EMPTY_BOTS: readonly OwnedBotSessionInput[] = Object.freeze([])
const EMPTY_PROJECTS: readonly WorkProjectSummary[] = Object.freeze([])
const EMPTY_THREADS: readonly WorkThreadSummary[] = Object.freeze([])
const INTERACTION_EVENTS = ["pointerdown", "pointermove", "keydown", "touchstart", "wheel"] as const
const absentClonesStore = createStore<{ botClonesById: ReadonlyMap<string, readonly BotCloneSummary[]> }>({ botClonesById: new Map() })

export function useActiveSessions({ enabled, isWorkThreadsRoute = false }: { enabled: boolean; isWorkThreadsRoute?: boolean }): ActiveSessionsSnapshot {
  const queryClient = useQueryClient()
  const registry = useOptionalCommunityDbRegistry()
  const botsQuery = useQuery({ ...botsOptions(), enabled })
  const ownedBots = useMemo<readonly OwnedBotSessionInput[]>(() => botsQuery.data?.bots ?? EMPTY_BOTS, [botsQuery.data?.bots])
  const ownedBotIds = useMemo(() => ownedBots.filter((b) => b.isActive !== false).map((b) => b.id), [ownedBots])
  const profilesByUserId = useCanonicalProfilesByUserId(ownedBotIds, enabled && ownedBotIds.length > 0)

  const ownedBotClones = useSelector(
    enabled && ownedBotIds.length > 0 && registry?.runtime.ws ? registry.runtime.ws : absentClonesStore,
    (s) => ownedBotIds.map((id) => s.botClonesById.get(id)),
    { compare: (a, b) => a.length === b.length && a.every((v, i) => v === b[i]) },
  )
  const botClonesById = useMemo(
    () => new Map(ownedBotIds.flatMap((id, i) => (ownedBotClones[i]?.length ? [[id, ownedBotClones[i]!] as const] : []))),
    [ownedBotIds, ownedBotClones],
  )

  const hasCachedThreads = queryClient.getQueryData<WorkThreadsCacheData>(communityKeys.workThreads()) !== undefined
  const [interacted, setInteracted] = useState(false)
  useEffect(() => {
    if (!enabled || isWorkThreadsRoute || hasCachedThreads || interacted || typeof window === "undefined") return
    const activate = () => setInteracted(true)
    for (const evt of INTERACTION_EVENTS) window.addEventListener(evt, activate, { passive: true, once: true })
    return () => { for (const evt of INTERACTION_EVENTS) window.removeEventListener(evt, activate) }
  }, [enabled, hasCachedThreads, interacted, isWorkThreadsRoute])

  const workThreadsQuery = useQuery<WorkThreadsCacheData>({
    queryKey: communityKeys.workThreads(),
    queryFn: async ({ signal }) => {
      const [incoming, { reconcileCloudWorkThreadSummary }] = await Promise.all([
        apiFetch<WorkThreadsCacheData>("/api/work/threads?includeArchived=1", { signal }),
        import("@/lib/community/ws/work-events"),
      ])
      const prevById = new Map((queryClient.getQueryData<WorkThreadsCacheData>(communityKeys.workThreads())?.threads ?? []).map((t) => [t.channelId, t]))
      return { ...incoming, threads: incoming.threads.map((t) => reconcileCloudWorkThreadSummary(prevById.get(t.channelId), t, queryClient)) }
    },
    enabled: enabled && (isWorkThreadsRoute || hasCachedThreads || interacted),
    staleTime: 60_000,
  })

  const workProjects = workThreadsQuery.data?.projects ?? EMPTY_PROJECTS
  const workThreads = workThreadsQuery.data?.threads ?? EMPTY_THREADS
  return useMemo(
    () => (enabled ? buildActiveSessionsSnapshot({ ownedBots, profilesByUserId, botClonesById, workProjects, workThreads }) : EMPTY_ACTIVE_SESSIONS_SNAPSHOT),
    [enabled, ownedBots, profilesByUserId, botClonesById, workProjects, workThreads],
  )
}

export function useActiveSessionsMeterInteraction({ total, enableHover, initialOpen }: { total: number; enableHover: boolean; initialOpen: boolean }) {
  const [mode, setMode] = useState<"closed" | "hover" | "pinned">(() => (initialOpen ? "pinned" : "closed"))
  const [popping, setPopping] = useState(false)
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const prevTotalRef = useRef(total)

  const clearCloseTimer = useCallback(() => {
    if (closeTimerRef.current !== null) { clearTimeout(closeTimerRef.current); closeTimerRef.current = null }
  }, [])

  useEffect(() => clearCloseTimer, [clearCloseTimer])

  useEffect(() => {
    const prev = prevTotalRef.current
    prevTotalRef.current = total
    if (total <= prev || prev <= 0) return
    setPopping(true)
    const timer = setTimeout(() => setPopping(false), 220)
    return () => clearTimeout(timer)
  }, [total])

  const handlePointerEnter = useCallback((e?: { pointerType?: string }) => {
    if (!enableHover || e?.pointerType === "touch") return
    clearCloseTimer()
    setMode((m) => (m === "closed" ? "hover" : m))
  }, [clearCloseTimer, enableHover])

  const handlePointerLeave = useCallback((e?: { pointerType?: string }) => {
    if (!enableHover || e?.pointerType === "touch") return
    clearCloseTimer()
    closeTimerRef.current = setTimeout(() => { closeTimerRef.current = null; setMode((m) => (m === "hover" ? "closed" : m)) }, 120)
  }, [clearCloseTimer, enableHover])

  const handleOpenChange = useCallback((nextOpen: boolean, details?: { reason?: string }) => {
    clearCloseTimer()
    setMode((m) => (details?.reason === "trigger-press" ? (m === "pinned" ? "closed" : "pinned") : (nextOpen ? "pinned" : "closed")))
  }, [clearCloseTimer])

  return { open: mode !== "closed", popping, handlePointerEnter, handlePointerLeave, handleOpenChange }
}
