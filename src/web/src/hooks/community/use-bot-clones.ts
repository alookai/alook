"use client"

import { useCallback, useContext, useEffect, useMemo, useState, useSyncExternalStore } from "react"
import { QueryClientContext } from "@tanstack/react-query"
import { useSelector } from "@tanstack/react-store"
import { createStore } from "@tanstack/store"
import {
  BOT_ACTIVITY_PRESETS,
  type BotCloneSummary,
  type OwnedBotRuntimeEntry,
} from "@alook/shared"
import {
  useCanonicalCommunityProfile,
  useOptionalCommunityDbRegistry,
} from "@/lib/community-db/projections"
import { useResolvedChannelTitles } from "./use-channel-title-hydration"
import { deriveBotRuntimeState, isBotActivityActive } from "@/lib/community/bots/bot-activity-status"
import type { BotsResourceResponse } from "@/lib/community/bots/bots"
import {
  filterLiveBotClones,
  isSyntheticCloneId,
  resolveBotClonePurpose,
} from "@/lib/community/channels/dm-cache"
import { resolveOwnedBotSessionModelMeta } from "@/lib/community/rail/active-sessions-model"
import { isViewerOwnedBotProfile } from "@/lib/community/social/bot-ownership"
import { communityKeys } from "@/lib/query-keys"

const EMPTY_BOT_CLONES: readonly BotCloneSummary[] = Object.freeze([])

const absentRuntimeStore = createStore({
  botRuntimeById: new Map<string, OwnedBotRuntimeEntry>(),
  channelAccessScopes: new Map<string, { revoked?: boolean }>(),
  botRuntimeHydrated: false,
})

const EMPTY_OWNED_RUNTIME_SELECTION: {
  entry: OwnedBotRuntimeEntry | undefined
  clones: readonly BotCloneSummary[]
  hydrated: boolean
} = Object.freeze({ entry: undefined, clones: EMPTY_BOT_CLONES, hydrated: false })

export { isSyntheticCloneId }

function sameCloneList(a: readonly BotCloneSummary[], b: readonly BotCloneSummary[]): boolean {
  return a === b || (a.length === b.length && a.every((task, index) => task === b[index]))
}

function sameOwnedRuntimeSelection(
  a: { entry: OwnedBotRuntimeEntry | undefined; clones: readonly BotCloneSummary[]; hydrated: boolean },
  b: { entry: OwnedBotRuntimeEntry | undefined; clones: readonly BotCloneSummary[]; hydrated: boolean },
): boolean {
  return a.entry === b.entry && a.hydrated === b.hydrated && sameCloneList(a.clones, b.clones)
}

function useCanonicalOwnedBotRuntime(botId: string | null | undefined): {
  entry: OwnedBotRuntimeEntry | undefined
  clones: readonly BotCloneSummary[]
  hydrated: boolean
} {
  const registry = useOptionalCommunityDbRegistry()
  const selection = useSelector(
    botId ? (registry?.runtime.ws ?? absentRuntimeStore) : absentRuntimeStore,
    (state) => {
      if (!botId) return EMPTY_OWNED_RUNTIME_SELECTION
      const entry = state.botRuntimeById.get(botId)
      if (!entry) {
        return state.botRuntimeHydrated
          ? { entry: undefined, clones: EMPTY_BOT_CLONES, hydrated: true }
          : EMPTY_OWNED_RUNTIME_SELECTION
      }
      const clones = entry.clones.length
        ? filterLiveBotClones(entry.clones, state.channelAccessScopes)
        : EMPTY_BOT_CLONES
      return { entry, clones, hydrated: state.botRuntimeHydrated }
    },
    { compare: sameOwnedRuntimeSelection },
  )
  const rawClones = selection.clones
  const channelIds = useMemo(
    () => rawClones.filter((task) => !isSyntheticCloneId(task.id)).map((task) => task.id).sort(),
    [rawClones],
  )
  const channelsById = useResolvedChannelTitles(channelIds, Boolean(botId) && channelIds.length > 0)
  const clones = useMemo(() => {
    if (rawClones.length === 0) return rawClones
    let changed = false
    const resolved = rawClones.map((task) => {
      const purpose = resolveBotClonePurpose(task, channelsById.get(task.id)?.name)
      if (purpose === task.purpose) return task
      changed = true
      return { ...task, purpose }
    })
    return changed ? resolved : rawClones
  }, [rawClones, channelsById])
  return useMemo(
    () => ({ entry: selection.entry, clones, hydrated: selection.hydrated }),
    [selection.entry, selection.hydrated, clones],
  )
}

export function useCanonicalBotClones(botId: string | null | undefined): readonly BotCloneSummary[] {
  return useCanonicalOwnedBotRuntime(botId).clones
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
  botRuntime: string | null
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
  const { entry: ownedRuntime, clones: tasks, hydrated: ownedRuntimeHydrated } = useCanonicalOwnedBotRuntime(
    ownedByViewer ? userId : null,
  )

  if (!isBot) {
    return {
      isBot: false,
      isWorking: false,
      statusEmoji: null,
      statusLabel: "",
      ownedByViewer: false,
      activeTaskCount: 0,
      tasks: EMPTY_BOT_CLONES,
      botRuntime: null,
    }
  }

  const runtimeState = deriveBotRuntimeState(
    profile,
    profile?.presence,
    ownedRuntime,
    ownedByViewer && ownedRuntimeHydrated,
  )
  const activeTaskCount = ownedByViewer
    ? tasks.reduce((count, task) => (task.status === "working" ? count + 1 : count), 0)
    : 0
  const isWorking = runtimeState.isWorking || activeTaskCount > 0
  const hideIdlePreset = isWorking
    && runtimeState.statusEmoji === BOT_ACTIVITY_PRESETS.idle.emoji
    && runtimeState.statusText === BOT_ACTIVITY_PRESETS.idle.text
  const statusEmoji = hideIdlePreset ? null : (runtimeState.statusEmoji?.trim() || null)
  const statusLabel = hideIdlePreset ? "Working" : (runtimeState.statusText?.trim() || "Working")

  return {
    isBot: true,
    isWorking,
    statusEmoji,
    statusLabel,
    ownedByViewer,
    activeTaskCount,
    tasks,
    botRuntime: profile?.botRuntime ?? null,
  }
}

export function useCachedOwnedBotModelMeta(
  botId: string | null | undefined,
  fallbackRuntime?: string | null,
): { modelProvider: string | null; modelLabel: string | null } {
  const queryClient = useContext(QueryClientContext)
  const bots = useSyncExternalStore(
    useCallback(
      (onStoreChange) => {
        if (!queryClient || !botId) return () => {}
        const botsKey = communityKeys.bots()[0]
        return queryClient.getQueryCache().subscribe((event) => {
          if (event.query.queryKey[0] === botsKey) onStoreChange()
        })
      },
      [botId, queryClient],
    ),
    () => (queryClient && botId ? queryClient.getQueryData<BotsResourceResponse>(communityKeys.bots())?.bots : undefined),
    () => undefined,
  )
  return useMemo(() => {
    const ownedBot = botId ? bots?.find((entry) => entry.id === botId) : undefined
    return resolveOwnedBotSessionModelMeta(ownedBot, fallbackRuntime)
  }, [botId, bots, fallbackRuntime])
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
