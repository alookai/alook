"use client"

import { useEffect, useState } from "react"
import { useSelector } from "@tanstack/react-store"
import { createStore } from "@tanstack/store"
import type { BotCloneSummary, OwnedBotRuntimeEntry } from "@alook/shared"
import {
  useCanonicalCommunityProfile,
  useOptionalCommunityDbRegistry,
} from "@/lib/community-db/projections"
import { deriveBotRuntimeState, isBotActivityActive } from "@/lib/community/bots/bot-activity-status"
import { isViewerOwnedBotProfile } from "@/lib/community/social/bot-ownership"

const EMPTY_BOT_CLONES: readonly BotCloneSummary[] = Object.freeze([])

const absentRuntimeStore = createStore({
  botRuntimeById: new Map<string, OwnedBotRuntimeEntry>(),
})

export function useCanonicalBotClones(botId: string | null | undefined): readonly BotCloneSummary[] {
  const registry = useOptionalCommunityDbRegistry()
  return useSelector(
    botId ? (registry?.runtime.ws ?? absentRuntimeStore) : absentRuntimeStore,
    (state) => (botId ? (state.botRuntimeById.get(botId)?.clones ?? EMPTY_BOT_CLONES) : EMPTY_BOT_CLONES),
  )
}

export function useBotWorkingBadgeState(
  userId: string | null | undefined,
  viewerUserIdOverride?: string | null,
): {
  isBot: boolean
  isWorking: boolean
  statusEmoji: string | null
  statusLabel: string
  ownedByViewer: boolean
  activeTaskCount: number
  tasks: readonly BotCloneSummary[]
} {
  const registry = useOptionalCommunityDbRegistry()
  const profile = useCanonicalCommunityProfile(userId)
  const isBot = Boolean(
    userId && (
      profile?.kind === "bot"
      || (profile?.kind !== "human" && isBotActivityActive(profile?.statusEmoji, profile?.statusText))
    ),
  )
  const viewerId = viewerUserIdOverride ?? registry?.accountId ?? null
  const ownedByViewer = isBot && isViewerOwnedBotProfile(profile, viewerId)
  const tasks = useCanonicalBotClones(ownedByViewer ? userId : null)

  if (!isBot) {
    return {
      isBot: false,
      isWorking: false,
      statusEmoji: null,
      statusLabel: "",
      ownedByViewer: false,
      activeTaskCount: 0,
      tasks: EMPTY_BOT_CLONES,
    }
  }

  const runtimeState = deriveBotRuntimeState(profile, profile?.presence)
  const activeTaskCount = ownedByViewer
    ? tasks.reduce((count, task) => (task.status === "working" ? count + 1 : count), 0)
    : 0
  const isWorking = runtimeState.isWorking || activeTaskCount > 0
  const statusEmoji = runtimeState.statusEmoji?.trim() || null
  const statusLabel = runtimeState.statusText?.trim() || "Working"

  return {
    isBot: true,
    isWorking,
    statusEmoji,
    statusLabel,
    ownedByViewer,
    activeTaskCount,
    tasks,
  }
}

export function useParallelTaskClockMs(active: boolean): number {
  const [nowMs, setNowMs] = useState<number>(() => Date.now())
  useEffect(() => {
    if (!active) return
    const timer = globalThis.setInterval(() => {
      setNowMs(Date.now())
    }, 10_000)
    return () => globalThis.clearInterval(timer)
  }, [active])
  return nowMs
}

export function formatParallelTaskElapsed(
  iso: string | null | undefined,
  nowMs: number = Date.now(),
): string {
  if (!iso) return ""
  const startMs = Date.parse(iso)
  if (!Number.isFinite(startMs)) return ""
  const diffSec = Math.max(0, Math.floor((nowMs - startMs) / 1000))
  if (diffSec < 60) return `${diffSec}s`
  const diffMin = Math.floor(diffSec / 60)
  if (diffMin < 60) return `${diffMin}m`
  const diffHr = Math.floor(diffMin / 60)
  const remMin = diffMin % 60
  return remMin > 0 ? `${diffHr}h ${remMin}m` : `${diffHr}h`
}
