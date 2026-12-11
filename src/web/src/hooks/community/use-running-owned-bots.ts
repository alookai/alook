"use client"

import { useMemo } from "react"
import { useBots, type BotSummary } from "@/hooks/community/use-bots"
import { useCanonicalProfilesByUserId } from "@/lib/community-db/projections"
import type { CommunityProfile } from "@/lib/community/models/people"
import { deriveBotRuntimeState } from "@/lib/community/bots/bot-activity-status"

export type RunningOwnedBot = BotSummary & {
  activityEmoji: string
  activityText: string
}

export function resolveRunningOwnedBots(
  bots: readonly BotSummary[],
  profilesByUserId: ReadonlyMap<string, CommunityProfile>,
): RunningOwnedBot[] {
  return bots.flatMap((bot) => {
    if (!bot.isActive) return []
    const profile = profilesByUserId.get(bot.id)
    const runtimeState = deriveBotRuntimeState(profile, profile?.presence ?? bot.presence)
    if (!runtimeState.isWorking || !runtimeState.statusEmoji || !runtimeState.statusText) return []
    return [{
      ...bot,
      activityEmoji: runtimeState.statusEmoji,
      activityText: runtimeState.statusText,
    }]
  })
}

export function useRunningOwnedBots() {
  const botsQuery = useBots()
  const botIds = useMemo(() => botsQuery.bots.map((bot) => bot.id), [botsQuery.bots])
  const profilesByUserId = useCanonicalProfilesByUserId(botIds, botIds.length > 0)
  const runningBots = useMemo(
    () => resolveRunningOwnedBots(botsQuery.bots, profilesByUserId),
    [botsQuery.bots, profilesByUserId],
  )
  return {
    runningBots,
    initialLoading: botsQuery.isLoading && botsQuery.data === undefined,
    unavailable: botsQuery.isError && botsQuery.data === undefined,
  }
}
