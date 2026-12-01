import {
  buildBotErrorEmbed,
  formatBotErrorFallbackContent,
  queries,
  withD1Retry,
  WS_EVENTS,
  type Database,
} from "@alook/shared"
import type { WsDurableContext } from "./internal"
import { notifyUserDO } from "./presence-typing"

const BOT_ERROR_CODE_COOLDOWN_MS = 60_000
const BOT_ERROR_STORM_WINDOW_MS = 5 * 60_000
const BOT_ERROR_STORM_MAX_PER_WINDOW = 5
const BOT_ERROR_MAX_TRACKED_KEYS = 256

export interface BotErrorAlertState {
  readonly lastByBotCode: Map<string, number>
  readonly recentByBot: Map<string, number[]>
}

export function createBotErrorAlertState(): BotErrorAlertState {
  return {
    lastByBotCode: new Map(),
    recentByBot: new Map(),
  }
}

function pruneAlertState(state: BotErrorAlertState, nowMs: number): void {
  if (state.lastByBotCode.size > BOT_ERROR_MAX_TRACKED_KEYS) {
    for (const [key, ts] of state.lastByBotCode) {
      if (nowMs - ts >= BOT_ERROR_CODE_COOLDOWN_MS) {
        state.lastByBotCode.delete(key)
      }
    }
  }
  if (state.recentByBot.size > BOT_ERROR_MAX_TRACKED_KEYS) {
    for (const [botId, timestamps] of state.recentByBot) {
      const kept = timestamps.filter((ts) => nowMs - ts < BOT_ERROR_STORM_WINDOW_MS)
      if (kept.length === 0) {
        state.recentByBot.delete(botId)
      } else {
        state.recentByBot.set(botId, kept)
      }
    }
  }
}

function shouldEmitBotErrorAlert(
  state: BotErrorAlertState,
  botId: string,
  code: string,
  nowMs: number,
): boolean {
  pruneAlertState(state, nowMs)
  const pairKey = `${botId}\u0000${code}`
  const lastPairTs = state.lastByBotCode.get(pairKey)
  if (lastPairTs !== undefined && nowMs - lastPairTs < BOT_ERROR_CODE_COOLDOWN_MS) {
    return false
  }
  const existing = state.recentByBot.get(botId)
  if (existing) {
    const recent = existing.filter((ts) => nowMs - ts < BOT_ERROR_STORM_WINDOW_MS)
    if (recent.length === 0) {
      state.recentByBot.delete(botId)
    } else {
      state.recentByBot.set(botId, recent)
      if (recent.length >= BOT_ERROR_STORM_MAX_PER_WINDOW) {
        return false
      }
    }
  }
  return true
}

function recordBotErrorAlertEmitted(
  state: BotErrorAlertState,
  botId: string,
  code: string,
  nowMs: number,
): void {
  state.lastByBotCode.set(`${botId}\u0000${code}`, nowMs)
  const existing = state.recentByBot.get(botId) ?? []
  const recent = existing.filter((ts) => nowMs - ts < BOT_ERROR_STORM_WINDOW_MS)
  recent.push(nowMs)
  state.recentByBot.set(botId, recent)
}

interface DeliverBotErrorDmAlertInput {
  ownerUserId: string
  botId: string
  botName: string
  botDiscriminator: string
  eventId: string | null
  scope: string | null
  code: string | null
  message: string
  model: string | null
  occurredAt: string
  notifyUser?: (userId: string, payload: unknown) => Promise<void>
  nowMs?: number
}

/**
 * Emits a bot_error alert card into the owner <-> bot DM, authored by the bot.
 * Authoring via `createMessage` advances the bot's own read watermark past the
 * card, and WS fan-out targets only `ownerUserId` so the bot never wakes on or
 * pulls its own error cards. All errors are caught and logged so audit writes
 * and acks are never disrupted.
 */
export async function deliverBotErrorDmAlert(
  context: WsDurableContext,
  db: Database,
  input: DeliverBotErrorDmAlertInput,
): Promise<boolean> {
  try {
    if (!input.ownerUserId || !input.botId || input.ownerUserId === input.botId) {
      return false
    }
    const embed = buildBotErrorEmbed({
      botId: input.botId,
      eventId: input.eventId,
      scope: input.scope,
      code: input.code,
      message: input.message,
      model: input.model,
      occurredAt: input.occurredAt,
    })
    const nowMs = input.nowMs ?? Date.now()
    if (!shouldEmitBotErrorAlert(context.botErrorAlertState, input.botId, embed.code, nowMs)) {
      return false
    }

    const fallbackContent = formatBotErrorFallbackContent(embed)
    const dm = await withD1Retry(
      () => queries.communityDm.createOrGetDM(db, {
        userId1: input.ownerUserId,
        userId2: input.botId,
      }),
      { route: "ws-do:bot-error-dm-channel" },
    )
    const created = await withD1Retry(
      () => queries.communityMessage.createMessage(db, {
        authorId: input.botId,
        authorKind: "bot",
        channelId: dm.id,
        content: fallbackContent,
        embeds: JSON.stringify([embed]),
      }),
      { route: "ws-do:bot-error-dm-message" },
    )
    if (!created) return false

    recordBotErrorAlertEmitted(context.botErrorAlertState, input.botId, embed.code, nowMs)

    const fetchedProfiles = await withD1Retry(
      () => queries.communityUserProfile.getResourceProfiles(db, [input.botId]),
      { route: "ws-do:bot-error-dm-profile" },
    ).catch(() => [])
    const existingProfile = fetchedProfiles.find((profile) => profile.id === input.botId)
    const botProfile = existingProfile ?? {
      id: input.botId,
      name: input.botName,
      discriminator: input.botDiscriminator,
      avatar: null,
      avatarVersion: 0,
    }
    const profiles = existingProfile ? fetchedProfiles : [botProfile]

    const notify = input.notifyUser ?? ((userId, payload) => notifyUserDO(context, userId, payload))
    await notify(input.ownerUserId, {
      type: WS_EVENTS.MESSAGE_CREATE,
      channelId: dm.id,
      message: {
        id: created.id,
        channelId: dm.id,
        seq: created.seq,
        authorId: input.botId,
        authorName: botProfile.name,
        authorAvatar: botProfile.avatar ?? null,
        authorAvatarVersion: botProfile.avatarVersion,
        createdAt: created.createdAt,
        type: "chat",
        content: created.content,
        replyToId: null,
        clientNonce: null,
        attachments: [],
        embeds: [embed],
      },
      profiles,
    }).catch(() => { })

    await notify(input.ownerUserId, {
      type: WS_EVENTS.UNREAD_BUMP,
      userId: input.ownerUserId,
      channelId: dm.id,
      isMention: false,
    }).catch(() => { })

    return true
  } catch (err) {
    context.log.warn("bot_error_dm_alert_failed", {
      botId: input.botId,
      ownerUserId: input.ownerUserId,
      code: input.code,
      err: err instanceof Error ? err : new Error(String(err)),
    })
    return false
  }
}
