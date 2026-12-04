"use client"

import { useCallback, useEffect, useMemo, useState } from "react"
import { useQuery, type UseQueryResult } from "@tanstack/react-query"
import { isBotActivityStatus } from "@alook/shared"
import { apiFetch } from "@/lib/api/client"
import { communityKeys } from "@/lib/query-keys"
import { useCanonicalIdentitiesByUserId } from "@/lib/community-db/projections"
import { isBotActivityActive } from "@/lib/community/bot-activity-status"
import { useConversationPresentation } from "@/contexts/view-activity"
import { useCommunityOnlineAccount } from "./community-origin"

export type ChannelFollowingBot = {
  id: string
  name: string
  discriminator: string
  avatar: string | null
  running: boolean
  lastActivityAt: string
}

export type ChannelFollowingBotsResponse = {
  bots: ChannelFollowingBot[]
}

export type FollowingBotsFilter = "running" | "idle"

const EMPTY_BOTS: ChannelFollowingBot[] = []
const EMPTY_IDS: string[] = []
const FOLLOWING_BOTS_STALE_MS = 30_000
const RELATIVE_TIME_TICK_MS = 30_000

function parseIsoMs(iso: string): number {
  const parsed = Date.parse(iso)
  return Number.isNaN(parsed) ? 0 : parsed
}

export function sortFollowingBots(bots: readonly ChannelFollowingBot[]): ChannelFollowingBot[] {
  if (bots.length <= 1) return [...bots]
  return [...bots].sort((a, b) => {
    if (a.running !== b.running) return a.running ? -1 : 1
    const timeDiff = parseIsoMs(b.lastActivityAt) - parseIsoMs(a.lastActivityAt)
    if (timeDiff !== 0) return timeDiff
    return a.name.localeCompare(b.name) || a.id.localeCompare(b.id)
  })
}

export function formatFollowingBotRelativeTime(iso: string, nowMs: number = Date.now()): string {
  const targetMs = parseIsoMs(iso)
  if (!targetMs) return "—"
  const diffSec = Math.max(0, Math.floor((nowMs - targetMs) / 1000))
  if (diffSec < 10) return "just now"
  if (diffSec < 60) return `${diffSec}s ago`
  const diffMin = Math.floor(diffSec / 60)
  if (diffMin < 60) return `${diffMin}m ago`
  const diffHr = Math.floor(diffMin / 60)
  if (diffHr < 24) return `${diffHr}h ago`
  const diffDay = Math.floor(diffHr / 24)
  return `${diffDay}d ago`
}

export function formatFollowingBotAbsoluteTime(iso: string): string {
  const targetMs = parseIsoMs(iso)
  if (!targetMs) return iso
  try {
    return new Date(targetMs).toLocaleString()
  } catch {
    return iso
  }
}

export function useChannelFollowingBots(
  channelId: string | null,
  options?: { enabled?: boolean },
): UseQueryResult<ChannelFollowingBotsResponse> & {
  bots: ChannelFollowingBot[]
  runningCount: number
} {
  const presented = useConversationPresentation()
  const onlineAccount = useCommunityOnlineAccount()
  const enabled = Boolean(channelId) && (options?.enabled ?? true) && presented && onlineAccount
  const query = useQuery({
    queryKey: channelId
      ? communityKeys.channelFollowingBots(channelId)
      : communityKeys.channelFollowingBots("__none__"),
    queryFn: ({ signal }) =>
      apiFetch<ChannelFollowingBotsResponse>(
        `/api/community/channels/${encodeURIComponent(channelId!)}/following-bots`,
        { signal },
      ),
    enabled,
    staleTime: FOLLOWING_BOTS_STALE_MS,
  })

  const rawBots = Array.isArray(query.data?.bots) ? query.data.bots : EMPTY_BOTS
  const botIds = useMemo(
    () => (rawBots.length > 0 ? rawBots.map((bot) => bot.id) : EMPTY_IDS),
    [rawBots],
  )
  const liveProfiles = useCanonicalIdentitiesByUserId(botIds, enabled && botIds.length > 0)

  const bots = useMemo(() => {
    if (rawBots.length === 0) return EMPTY_BOTS
    const merged = rawBots.map((bot) => {
      const profile = liveProfiles.get(bot.id)
      if (!profile) return bot
      const hasPresetStatus = isBotActivityStatus(
        profile.statusEmoji ?? null,
        profile.statusText ?? null,
      )
      const running = hasPresetStatus
        ? isBotActivityActive(profile.statusEmoji, profile.statusText)
        : bot.running
      const name = profile.name || bot.name
      const avatar = profile.avatar ?? bot.avatar
      if (running === bot.running && name === bot.name && avatar === bot.avatar) {
        return bot
      }
      return { ...bot, name, avatar, running }
    })
    return sortFollowingBots(merged)
  }, [liveProfiles, rawBots])

  const runningCount = useMemo(
    () => bots.reduce((count, bot) => count + (bot.running ? 1 : 0), 0),
    [bots],
  )

  return {
    ...query,
    bots,
    runningCount,
  }
}

export function useChannelFollowingBotsDrawerState(channelId: string | null) {
  const [drawer, setDrawer] = useState<{
    channelId: string | null
    open: boolean
    filter: FollowingBotsFilter | null
  }>({ channelId, open: false, filter: null })
  const [nowMs, setNowMs] = useState<number>(() => Date.now())

  const isCurrent = drawer.channelId === channelId
  const open = isCurrent && drawer.open
  const filter: FollowingBotsFilter | null = isCurrent ? drawer.filter : null

  const toggle = useCallback(() => {
    setNowMs(Date.now())
    setDrawer((prev) => {
      const prevOpen = prev.channelId === channelId && prev.open
      return {
        channelId,
        open: !prevOpen,
        filter: prev.channelId === channelId ? prev.filter : null,
      }
    })
  }, [channelId])

  const close = useCallback(() => {
    setDrawer((prev) => ({
      channelId,
      open: false,
      filter: prev.channelId === channelId ? prev.filter : null,
    }))
  }, [channelId])

  const setFilter = useCallback((nextFilter: FollowingBotsFilter) => {
    setDrawer((prev) => ({
      channelId,
      open: prev.channelId === channelId && prev.open,
      filter: nextFilter,
    }))
  }, [channelId])

  useEffect(() => {
    if (!open) return
    const timer = window.setInterval(() => {
      setNowMs(Date.now())
    }, RELATIVE_TIME_TICK_MS)
    return () => window.clearInterval(timer)
  }, [open])

  useEffect(() => {
    if (!open) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation()
        close()
      }
    }
    window.addEventListener("keydown", onKeyDown)
    return () => window.removeEventListener("keydown", onKeyDown)
  }, [close, open])

  return { open, toggle, close, filter, setFilter, nowMs }
}
