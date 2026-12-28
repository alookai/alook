import {
  currentModelObservation,
  type BotCloneSummary,
  type OwnedBotRuntimeEntry,
  type ReasoningEffort,
  type StoredModelObservation,
} from "@alook/shared"
import { resolveKnownRuntimeLogoProvider } from "@/lib/community/bots/model-logo-provider"
import { isOwnedBotRuntimeOnline } from "@/lib/community/bots/bot-activity-status"
import { runtimeLabel } from "@/lib/community/bots/runtime-label"
import { filterLiveBotClones, resolveBotClonePurpose } from "@/lib/community/channels/dm-cache"
import type { CommunityProfile } from "@/lib/community/models/people"

export type ActiveSessionsHeatTier = "warm" | "charged" | "astral" | "liftoff"
export type ActiveSessionsComboBand = "calm" | "charged" | "ignition" | "solar" | "surge" | "supercharge" | "liftoff"
export type OwnedBotSessionInput = {
  id: string
  isActive?: boolean
  runtime?: string | null
  modelName?: string | null
  modelObservation?: StoredModelObservation
  reasoningEffort?: ReasoningEffort | null
  machineId?: string
  runtimeConfigRevision?: number
}

export type ActiveSessionsSnapshot = {
  total: number
  tier: ActiveSessionsHeatTier
  botGroups: Array<{
    botId: string
    name: string
    avatar: string | null
    isWorking: boolean
    modelProvider?: string | null
    modelLabel?: string | null
    tasks: BotCloneSummary[]
  }>
}

export const EMPTY_ACTIVE_SESSIONS_SNAPSHOT: ActiveSessionsSnapshot = Object.freeze({
  total: 0, tier: "warm", botGroups: [],
})

export const resolveActiveSessionsHeatTier = (total: number): ActiveSessionsHeatTier =>
  total >= 20 ? "liftoff" : total >= 9 ? "astral" : total >= 4 ? "charged" : "warm"

export const resolveActiveSessionsComboBand = (total: number): ActiveSessionsComboBand =>
  total >= 20 ? "liftoff"
    : total >= 18 ? "supercharge"
      : total >= 15 ? "surge"
        : total >= 12 ? "solar"
          : total >= 9 ? "ignition"
            : total >= 4 ? "charged"
              : "calm"

export const resolveActiveSessionsAscent = (total: number): number =>
  total < 9 ? 0 : Math.min(1, (total - 9) / 11)

export const formatActiveSessionsCount = (total: number): string => {
  const safe = Math.max(0, Math.floor(total))
  return safe > 99 ? "99+" : String(safe)
}

const resolveModelMeta = (model: string | null | undefined, runtime: string | null | undefined) => ({
  modelProvider: resolveKnownRuntimeLogoProvider(runtime),
  modelLabel: model?.trim() || (runtime ? runtimeLabel(runtime) : null),
})

export function resolveOwnedBotSessionModelMeta(
  bot: OwnedBotSessionInput | null | undefined,
  fallbackRuntime?: string | null,
): { modelProvider: string | null; modelLabel: string | null } {
  const botRuntime = bot?.runtime ?? fallbackRuntime ?? null
  const observedModel = bot?.machineId && bot.runtime && bot.runtimeConfigRevision !== undefined
    ? currentModelObservation(
        {
          id: bot.id,
          machineId: bot.machineId,
          runtime: bot.runtime,
          runtimeConfigRevision: bot.runtimeConfigRevision,
          modelName: bot.modelName ?? null,
          ...(bot.reasoningEffort !== undefined ? { reasoningEffort: bot.reasoningEffort } : {}),
        },
        bot.modelObservation,
      )?.model
    : undefined
  return resolveModelMeta(observedModel ?? bot?.modelName ?? null, botRuntime)
}

export function buildActiveSessionsSnapshot(input: {
  ownedBots: readonly OwnedBotSessionInput[]
  profilesByUserId: ReadonlyMap<string, CommunityProfile>
  botRuntimeById: ReadonlyMap<string, OwnedBotRuntimeEntry>
  channelAccessScopes?: ReadonlyMap<string, { revoked?: boolean }>
  channelsById?: ReadonlyMap<string, { name?: string | null }>
}): ActiveSessionsSnapshot {
  let total = 0
  const botGroups: ActiveSessionsSnapshot["botGroups"] = []

  for (const bot of input.ownedBots) {
    if (bot.isActive === false) continue
    const runtime = input.botRuntimeById.get(bot.id)
    if (!isOwnedBotRuntimeOnline(runtime)) continue
    const isWorking = runtime.state === "working"
    const liveClones = input.channelAccessScopes
      ? filterLiveBotClones(runtime.clones, input.channelAccessScopes)
      : runtime.clones
    const tasks = liveClones
      .filter((task) => task.status === "working")
      .map((task) => {
        const purpose = resolveBotClonePurpose(task, input.channelsById?.get(task.id)?.name)
        return purpose === task.purpose ? task : { ...task, purpose }
      })
      .sort((a, b) => {
        const aTime = a.workingSince ?? a.createdAt
        const bTime = b.workingSince ?? b.createdAt
        return aTime.localeCompare(bTime) || a.id.localeCompare(b.id)
      })
    if (!isWorking && tasks.length === 0) continue

    const profile = input.profilesByUserId.get(bot.id)
    total += tasks.length + Number(isWorking)
    botGroups.push({
      botId: bot.id,
      name: profile?.name?.trim() || "Bot",
      avatar: profile?.avatar ?? null,
      isWorking,
      ...resolveOwnedBotSessionModelMeta(bot, profile?.botRuntime),
      tasks,
    })
  }

  botGroups.sort((a, b) => {
    const aWorking = a.tasks.length + Number(a.isWorking)
    const bWorking = b.tasks.length + Number(b.isWorking)
    return bWorking - aWorking
      || b.tasks.length - a.tasks.length
      || Number(b.isWorking) - Number(a.isWorking)
      || a.name.localeCompare(b.name)
  })

  if (total === 0) return EMPTY_ACTIVE_SESSIONS_SNAPSHOT

  return { total, tier: resolveActiveSessionsHeatTier(total), botGroups }
}
