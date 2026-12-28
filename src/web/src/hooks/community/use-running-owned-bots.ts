"use client"

import { useMemo } from "react"
import type { OwnedBotRuntimeEntry } from "@alook/shared"
import { useBots, type BotSummary } from "@/hooks/community/use-bots"
import {
  useCanonicalProfilesByUserId,
  useOptionalCommunityDbRegistry,
} from "@/lib/community-db/projections"
import type { CommunityProfile } from "@/lib/community/models/people"
import {
  deriveBotRuntimeState,
  isOwnedBotRuntimeOnline,
} from "@/lib/community/bots/bot-activity-status"
import { filterLiveBotClones } from "@/lib/community/channels/dm-cache"
import { useCommunityWsSelector } from "@/stores/community/ws-store"

type RunningOwnedBot = BotSummary & {
  activityEmoji: string
  activityText: string
}

function resolveRunningOwnedBots(
  bots: readonly BotSummary[],
  profilesByUserId: ReadonlyMap<string, CommunityProfile>,
  botRuntimeById: ReadonlyMap<string, OwnedBotRuntimeEntry>,
  channelAccessScopes: ReadonlyMap<string, { revoked?: boolean }>,
  botRuntimeHydrated: boolean,
): RunningOwnedBot[] {
  return bots.flatMap((bot) => {
    if (!bot.isActive) return []
    const profile = profilesByUserId.get(bot.id)
    const ownedRuntime = botRuntimeById.get(bot.id)
    const runtimeState = deriveBotRuntimeState(
      profile,
      profile?.presence ?? bot.presence,
      ownedRuntime,
      botRuntimeHydrated,
    )
    const hasWorkingClone = Boolean(
      isOwnedBotRuntimeOnline(ownedRuntime)
      && filterLiveBotClones(ownedRuntime.clones, channelAccessScopes).some(
        (task) => task.status === "working",
      ),
    )
    if (!runtimeState.isWorking && !hasWorkingClone) return []
    if (!ownedRuntime && (!runtimeState.statusEmoji || !runtimeState.statusText)) return []
    return [{
      ...bot,
      activityEmoji: runtimeState.statusEmoji || "⚡",
      activityText: runtimeState.statusText || "Working",
    }]
  })
}

export function useRunningOwnedBots() {
  const registry = useOptionalCommunityDbRegistry()
  const botsQuery = useBots()
  const botIds = useMemo(() => botsQuery.bots.map((bot) => bot.id), [botsQuery.bots])
  const hasBots = botIds.length > 0
  const profilesByUserId = useCanonicalProfilesByUserId(botIds, hasBots)
  const ws = registry?.runtime.ws
  const botRuntimeById = useCommunityWsSelector(ws, (s) => s.botRuntimeById, { enabled: hasBots })
  const channelAccessScopes = useCommunityWsSelector(ws, (s) => s.channelAccessScopes, { enabled: hasBots })
  const botRuntimeHydrated = useCommunityWsSelector(ws, (s) => s.botRuntimeHydrated, { enabled: hasBots })
  const runningBots = useMemo(
    () => resolveRunningOwnedBots(
      botsQuery.bots,
      profilesByUserId,
      botRuntimeById,
      channelAccessScopes,
      botRuntimeHydrated,
    ),
    [botsQuery.bots, profilesByUserId, botRuntimeById, channelAccessScopes, botRuntimeHydrated],
  )
  return {
    runningBots,
    initialLoading: botsQuery.isLoading && botsQuery.data === undefined,
    unavailable: botsQuery.isError && botsQuery.data === undefined,
  }
}
