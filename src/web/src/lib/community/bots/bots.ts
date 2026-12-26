import { queryOptions } from "@tanstack/react-query"
import { parseCommunityBotsProfileRead, CommunityBotProfileSummarySchema, type CommunityBotsProfileRead } from "@alook/shared"
import type { BotCapacitySummary, DailyUsageBreakdownEntry, DailyUsageMetric, ReasoningEffort, StoredModelObservation } from "@alook/shared"
import { webSdk } from "@/lib/alook-sdk"
import type { CommunityProfilePatch } from "../models/people"
import { getCommunityDbRegistry } from "@/lib/community-db/collections"
import { communityKeys } from "@/lib/query-keys"
import { loadAndSeedProfiles } from "../account-cache-lifecycle"
import { retireBotDirectoryScopes } from "./bot-directory-lifecycle"

export type BotUsageDay = {
  day: string
  period: "closed" | "in_progress"
  metrics: {
    input: DailyUsageMetric
    output: DailyUsageMetric
    cache: DailyUsageMetric
    activeMs?: DailyUsageMetric
  }
  breakdowns?: DailyUsageBreakdownEntry[]
}

export type BotTokenUsage = {
  capability: "supported" | "unsupported" | "unknown"
  days: BotUsageDay[]
}

export type BotSummary = {
  id: string
  name: string
  discriminator?: string
  description: string
  image: string | null
  avatarVersion: number
  machineId: string
  runtime: string
  modelName: string | null
  modelObservation?: StoredModelObservation
  modelPending?: boolean
  reasoningEffort: ReasoningEffort | null
  runtimeConfigRevision: number
  allowRemoteMachines?: boolean
  isActive?: boolean
  presence?: "online" | "offline"
  statusEmoji?: string | null
  statusText?: string | null
  // Context lifecycle (my-bots #516): when the agent last refreshed its context
  // (nap, session reset, or provider switch), ISO string, null if it never has. Rendered as the
  // awake-duration "Awake 17h" (Gus #672/#674 — how long the agent has been
  // awake since that refresh, not "X ago"); null (never refreshed) omits it.
  lastRefreshContextAt?: string | null
  // Owner-only 30-day provider telemetry. Older optimistic mutation payloads
  // can omit it until the bots query refetches, which renders the unknown-state
  // placeholder instead of inventing zero usage.
  usage?: BotTokenUsage
}
export type { BotCapacitySummary } from "@alook/shared"

export type ChannelFollowingBot = {
  id: string
  name: string
  discriminator: string
  avatar: string | null
  running: boolean
  lastActivityAt: string
}

type BotResource = Omit<BotSummary, "name" | "description" | "image" | "avatarVersion" | "presence" | "statusEmoji" | "statusText">
export type BotsResourceResponse = Partial<BotCapacitySummary> & { bots: BotResource[]; observed?: boolean; source?: "network" | "rsc" | "restored_idb" }

export type BotsResponse = BotCapacitySummary & { bots: Array<BotSummary & CommunityBotsProfileRead["bots"][number]> }

export function botProfilePatch(bot: Pick<BotSummary, "id" | "name" | "image" | "avatarVersion"> & { description?: string; runtime?: string; statusEmoji?: string | null; statusText?: string | null }): CommunityProfilePatch {
  const identity = CommunityBotProfileSummarySchema.parse(bot)
  const status = identity.statusEmoji === undefined && identity.statusText === undefined
    ? undefined
    : { ...(identity.statusEmoji !== undefined ? { statusEmoji: identity.statusEmoji } : {}), ...(identity.statusText !== undefined ? { statusText: identity.statusText } : {}) }
  return { id: identity.id, identityAbout: { name: identity.name, kind: "bot", ...(identity.discriminator === undefined ? {} : { discriminator: identity.discriminator }), ...(identity.description === undefined ? {} : { aboutMe: identity.description }) }, avatar: { avatar: identity.image, avatarVersion: identity.avatarVersion }, ...(bot.runtime === undefined ? {} : { card: { botRuntime: bot.runtime } }), ...(identity.presence === undefined ? {} : { presence: identity.presence }), ...(status ? { status } : {}) }
}

function botsResource(data: BotsResponse): BotsResourceResponse {
  return { ...data, bots: data.bots.map(({ name: _name, description: _description, image: _image, avatarVersion: _avatarVersion, presence: _presence, statusEmoji: _statusEmoji, statusText: _statusText, discriminator: _discriminator, ownerUserId: _ownerUserId, ...resource }) => resource) }
}

export const botsOptions = () => queryOptions({
  queryKey: communityKeys.bots(),
  queryFn: async ({ client, signal }): Promise<BotsResourceResponse> => {
    const registry = getCommunityDbRegistry(client)
    const previous = client.getQueryData<BotsResourceResponse>(communityKeys.bots())?.bots ?? []
    const data = await loadAndSeedProfiles<BotsResponse>(
      (options) => webSdk.bots.list<BotsResponse>({ ...options, signal }),
      data => {
        const runtimeById = new Map(data.bots.map(bot => [bot.id, bot.runtime]))
        return parseCommunityBotsProfileRead(data, registry!.accountId!).bots.map(bot => {
          const patch = botProfilePatch({ ...bot, runtime: runtimeById.get(bot.id) })
          return { ...patch, identityAbout: { ...patch.identityAbout, ownerUserId: bot.ownerUserId } }
        })
      },
      registry,
      signal,
    )
    if (registry) {
      const present = new Set(data.bots.map(bot => bot.id))
      await retireBotDirectoryScopes(registry, previous.filter(bot => !present.has(bot.id)).map(bot => ({ kind: "bot", id: bot.id })))
        .catch(error => console.error("Bot directory retirement failed", error))
    }
    const result = botsResource(data)
    const latest = new Map(client.getQueryData<BotsResourceResponse>(communityKeys.bots())?.bots.map(bot => [bot.id, bot]))
    return { ...result, source: "network", bots: result.bots.map(bot => {
      const saved = latest.get(bot.id)
      if (!saved || saved.machineId !== bot.machineId) return bot
      if (saved.runtimeConfigRevision > bot.runtimeConfigRevision) return saved
      return bot
    }) }
  },
  staleTime: query => query.state.data?.observed === false ? 0 : 5_000,
})

export type BotUsageResponse = {
  usageByBotId: Record<string, BotTokenUsage>
}

export const botUsageOptions = () => queryOptions({
  queryKey: communityKeys.botUsage(),
  queryFn: ({ signal }) => webSdk.bots.getUsage<BotUsageResponse>({ signal }),
  staleTime: 30_000,
})
