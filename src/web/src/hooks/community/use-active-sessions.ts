"use client"

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useQuery } from "@tanstack/react-query"
import {
  useCanonicalProfilesByUserId,
  useOptionalCommunityDbRegistry,
} from "@/lib/community-db/projections"
import { useResolvedChannelTitles } from "./use-channel-title-hydration"
import { botsOptions } from "@/lib/community/bots/bots"
import { isOwnedBotRuntimeOnline } from "@/lib/community/bots/bot-activity-status"
import { filterLiveBotClones, isSyntheticCloneId } from "@/lib/community/channels/dm-cache"
import { useCommunityWsSelector } from "@/stores/community/ws-store"
import {
  buildActiveSessionsSnapshot,
  EMPTY_ACTIVE_SESSIONS_SNAPSHOT,
  formatActiveSessionsCount,
  type ActiveSessionsSnapshot,
  type OwnedBotSessionInput,
} from "@/lib/community/rail/active-sessions-model"

const EMPTY_BOTS: readonly OwnedBotSessionInput[] = Object.freeze([])
export const ACTIVE_SESSIONS_HYDRATION_FALLBACK_MS = 1_500

export function useActiveSessions({ enabled }: { enabled: boolean }): ActiveSessionsSnapshot {
  const ws = useOptionalCommunityDbRegistry()?.runtime.ws
  const botsQuery = useQuery({ ...botsOptions(), enabled })
  const ownedBots = useMemo<readonly OwnedBotSessionInput[]>(() => botsQuery.data?.bots ?? EMPTY_BOTS, [botsQuery.data?.bots])
  const ownedBotIds = useMemo(() => ownedBots.filter((b) => b.isActive !== false).map((b) => b.id), [ownedBots])
  const profilesByUserId = useCanonicalProfilesByUserId(ownedBotIds, enabled && ownedBotIds.length > 0)

  const botRuntimeById = useCommunityWsSelector(ws, (s) => s.botRuntimeById, { enabled })
  const channelAccessScopes = useCommunityWsSelector(ws, (s) => s.channelAccessScopes, { enabled })
  const botRuntimeHydrated = useCommunityWsSelector(ws, (s) => s.botRuntimeHydrated, { enabled })
  const accountEpoch = useCommunityWsSelector(ws, (s) => s.profileAccountEpoch, { enabled })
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
  const allSourcesSettled = enabled && botsReady && (!ws || botRuntimeHydrated)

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
  externalOpen = false,
  onOpen,
  onExternalClose,
}: {
  total: number
  enableHover: boolean
  persistWhenPinned: boolean
  initialOpen: boolean
  closeSignal?: number
  externalOpen?: boolean
  onOpen?: () => void
  onExternalClose?: () => void
}) {
  const [mode, setMode] = useState<"closed" | "hover" | "pinned">(
    () => (initialOpen || externalOpen ? "pinned" : "closed"),
  )
  const [prevCloseSignal, setPrevCloseSignal] = useState(closeSignal)
  const [prevExternalOpen, setPrevExternalOpen] = useState(externalOpen)
  const prevExternalNotifiedRef = useRef(false)
  const prevCloseSignalNotifiedRef = useRef(closeSignal)
  const [transition, setTransition] = useState<ActiveSessionsDigitTransition | null>(null)
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const prevTotalRef = useRef(total)
  const transitionSeqRef = useRef(0)

  if (closeSignal !== prevCloseSignal) {
    setPrevCloseSignal(closeSignal)
    if (mode !== "closed") setMode("closed")
  }

  if (externalOpen !== prevExternalOpen) {
    setPrevExternalOpen(externalOpen)
    if (externalOpen && mode !== "pinned") setMode("pinned")
    else if (!externalOpen && mode === "pinned") setMode("closed")
  }

  useEffect(() => {
    const prev = prevExternalNotifiedRef.current
    prevExternalNotifiedRef.current = externalOpen
    if (externalOpen && !prev) onOpen?.()
  }, [externalOpen, onOpen])

  useEffect(() => {
    const prev = prevCloseSignalNotifiedRef.current
    prevCloseSignalNotifiedRef.current = closeSignal
    if (closeSignal !== prev && externalOpen) {
      onExternalClose?.()
    }
  }, [closeSignal, externalOpen, onExternalClose])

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

  const close = useCallback(() => {
    clearCloseTimer()
    setMode("closed")
    onExternalClose?.()
  }, [clearCloseTimer, onExternalClose])

  const handleOpenChange = useCallback((nextOpen: boolean, details?: { reason?: string; cancel?: () => void }) => {
    if (details?.reason === "trigger-press") {
      clearCloseTimer()
      if (mode === "hover") { details.cancel?.(); onOpen?.(); setMode("pinned"); return }
      const nextMode = mode === "pinned" ? "closed" : "pinned"
      if (nextMode === "pinned") onOpen?.()
      else onExternalClose?.()
      setMode(nextMode)
      return
    }
    if (!nextOpen && persistWhenPinned && mode === "pinned" && details?.reason !== "imperative-action") {
      details?.cancel?.()
      return
    }
    clearCloseTimer()
    if (nextOpen) onOpen?.()
    else onExternalClose?.()
    setMode(nextOpen ? "pinned" : "closed")
  }, [clearCloseTimer, mode, onExternalClose, onOpen, persistWhenPinned])

  return { open: mode !== "closed", pinned: mode === "pinned", transition, close, handlePointerEnter, handlePointerLeave, handleOpenChange }
}

export function useCloseTasksPanelOnOwnershipDrop(
  ownsPopover: boolean,
  tasksPanelOpen: boolean,
  onClose: () => void,
): void {
  const prevOwnedOpenRef = useRef(false)
  useEffect(() => {
    const currentlyOwnedOpen = ownsPopover && tasksPanelOpen
    if (prevOwnedOpenRef.current && !ownsPopover && tasksPanelOpen) {
      onClose()
    }
    prevOwnedOpenRef.current = currentlyOwnedOpen
  }, [ownsPopover, tasksPanelOpen, onClose])
}

export function useDesktopVirtualAnchor(
  triggerWrapRef: { readonly current: HTMLElement | null },
  { enabled, open }: { enabled: boolean; open: boolean },
) {
  const rectRef = useRef<DOMRect | null>(null)
  const [revision, setRevision] = useState(0)

  const captureAnchorRect = useCallback(() => {
    if (!enabled) return
    const triggerEl = triggerWrapRef.current?.firstElementChild ?? triggerWrapRef.current
    if (triggerEl) rectRef.current = triggerEl.getBoundingClientRect()
  }, [enabled, triggerWrapRef])

  const clearAnchorRect = useCallback(() => {
    rectRef.current = null
  }, [])

  useEffect(() => {
    if (!enabled || !open) {
      rectRef.current = null
      return
    }
    const onResize = () => {
      captureAnchorRect()
      setRevision((value) => value + 1)
    }
    window.addEventListener("resize", onResize)
    return () => window.removeEventListener("resize", onResize)
  }, [captureAnchorRect, enabled, open])

  const desktopAnchor = useMemo(
    () => ({
      getBoundingClientRect: () => {
        void revision
        return (
          rectRef.current
          ?? (triggerWrapRef.current?.firstElementChild ?? triggerWrapRef.current)?.getBoundingClientRect()
          ?? new DOMRect(0, 0, 0, 0)
        )
      },
    }),
    [revision, triggerWrapRef],
  )

  return { desktopAnchor, captureAnchorRect, clearAnchorRect }
}
