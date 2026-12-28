"use client"

import { useMemo } from "react"
import { createStore, useSelector } from "@tanstack/react-store"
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

type RunningOwnedBot = BotSummary & {
  activityEmoji: string
  activityText: string
}

const absentRuntimeStore = createStore({
  botRuntimeById: new Map<string, OwnedBotRuntimeEntry>(),
  channelAccessScopes: new Map<string, { revoked?: boolean }>(),
  botRuntimeHydrated: false,
})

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
  const profilesByUserId = useCanonicalProfilesByUserId(botIds, botIds.length > 0)
  const wsStore = botIds.length > 0 ? (registry?.runtime.ws ?? absentRuntimeStore) : absentRuntimeStore
  const botRuntimeById = useSelector(wsStore, (state) => state.botRuntimeById)
  const channelAccessScopes = useSelector(wsStore, (state) => state.channelAccessScopes)
  const botRuntimeHydrated = useSelector(wsStore, (state) => state.botRuntimeHydrated)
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
