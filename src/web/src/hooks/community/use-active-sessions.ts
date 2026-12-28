"use client"

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useQuery } from "@tanstack/react-query"
import { createStore, useSelector } from "@tanstack/react-store"
import type { OwnedBotRuntimeEntry } from "@alook/shared"
import {
  useCanonicalProfilesByUserId,
  useOptionalCommunityDbRegistry,
} from "@/lib/community-db/projections"
import { useResolvedChannelTitles } from "./use-channel-title-hydration"
import { botsOptions } from "@/lib/community/bots/bots"
import { isOwnedBotRuntimeOnline } from "@/lib/community/bots/bot-activity-status"
import { filterLiveBotClones, isSyntheticCloneId } from "@/lib/community/channels/dm-cache"
import {
  buildActiveSessionsSnapshot,
  EMPTY_ACTIVE_SESSIONS_SNAPSHOT,
  formatActiveSessionsCount,
  type ActiveSessionsSnapshot,
  type OwnedBotSessionInput,
} from "@/lib/community/rail/active-sessions-model"

const EMPTY_BOTS: readonly OwnedBotSessionInput[] = Object.freeze([])
export const ACTIVE_SESSIONS_HYDRATION_FALLBACK_MS = 1_500

const absentRuntimeStore = createStore<{
  botRuntimeById: ReadonlyMap<string, OwnedBotRuntimeEntry>
  channelAccessScopes: ReadonlyMap<string, { revoked?: boolean }>
  botRuntimeHydrated: boolean
  profileAccountEpoch: number
}>({
  botRuntimeById: new Map(),
  channelAccessScopes: new Map(),
  botRuntimeHydrated: true,
  profileAccountEpoch: 0,
})

export function useActiveSessions({ enabled }: { enabled: boolean }): ActiveSessionsSnapshot {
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
  const channelAccessScopes = useSelector(
    enabled ? wsStore : absentRuntimeStore,
    (s) => s.channelAccessScopes,
  )
  const botRuntimeHydrated = useSelector(
    enabled ? wsStore : absentRuntimeStore,
    (s) => s.botRuntimeHydrated,
  )
  const accountEpoch = useSelector(
    enabled ? wsStore : absentRuntimeStore,
    (s) => s.profileAccountEpoch,
  )
  const workingChannelIds = useMemo(() => {
    const ids: string[] = []
    for (const bot of ownedBots) {
      if (bot.isActive === false) continue
      const runtime = botRuntimeById.get(bot.id)
      if (!isOwnedBotRuntimeOnline(runtime)) continue
      const liveClones = filterLiveBotClones(runtime.clones, channelAccessScopes)
      for (const task of liveClones) {
        if (task.status === "working" && !isSyntheticCloneId(task.id)) ids.push(task.id)
      }
    }
    ids.sort()
    return ids
  }, [ownedBots, botRuntimeById, channelAccessScopes])
  const channelsById = useResolvedChannelTitles(workingChannelIds, enabled && workingChannelIds.length > 0)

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

  return useMemo(
    () => (
      isRevealed
        ? buildActiveSessionsSnapshot({
            ownedBots,
            profilesByUserId,
            botRuntimeById,
            channelAccessScopes,
            channelsById,
          })
        : EMPTY_ACTIVE_SESSIONS_SNAPSHOT
    ),
    [isRevealed, ownedBots, profilesByUserId, botRuntimeById, channelAccessScopes, channelsById],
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
