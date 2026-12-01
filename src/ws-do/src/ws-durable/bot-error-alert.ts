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

interface CooldownReservation {
  readonly pairKey: string
  readonly previousPairTs: number | undefined
  readonly botId: string
  readonly reservedTs: number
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

function reserveBotErrorAlertSlot(
  state: BotErrorAlertState,
  botId: string,
  code: string,
  nowMs: number,
): CooldownReservation | null {
  pruneAlertState(state, nowMs)
  const pairKey = `${botId}\u0000${code}`
  const previousPairTs = state.lastByBotCode.get(pairKey)
  if (previousPairTs !== undefined && nowMs - previousPairTs < BOT_ERROR_CODE_COOLDOWN_MS) {
    return null
  }
  const existing = state.recentByBot.get(botId) ?? []
  const recent = existing.filter((ts) => nowMs - ts < BOT_ERROR_STORM_WINDOW_MS)
  if (recent.length >= BOT_ERROR_STORM_MAX_PER_WINDOW) {
    state.recentByBot.set(botId, recent)
    return null
  }
  state.lastByBotCode.set(pairKey, nowMs)
  recent.push(nowMs)
  state.recentByBot.set(botId, recent)
  return { pairKey, previousPairTs, botId, reservedTs: nowMs }
}

function rollbackBotErrorAlertSlot(
  state: BotErrorAlertState,
  reservation: CooldownReservation,
): void {
  if (state.lastByBotCode.get(reservation.pairKey) === reservation.reservedTs) {
    if (reservation.previousPairTs === undefined) {
      state.lastByBotCode.delete(reservation.pairKey)
    } else {
      state.lastByBotCode.set(reservation.pairKey, reservation.previousPairTs)
    }
  }
  const existing = state.recentByBot.get(reservation.botId)
  if (!existing) return
  const idx = existing.lastIndexOf(reservation.reservedTs)
  if (idx !== -1) {
    existing.splice(idx, 1)
    if (existing.length === 0) {
      state.recentByBot.delete(reservation.botId)
    }
  }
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
 * Passes `skipAuthorWatermark: true` so unread owner DMs sent before the bot
 * failed are preserved; bot inbox/alignment queries already exclude
 * self-authored rows (`ne(authorId, botUserId)`), and WS fan-out targets only
 * `ownerUserId` so the bot never wakes on or pulls its own error cards.
 * Cooldown slots are reserved synchronously before awaiting D1 and rolled back
 * if persistence fails. All errors are caught and logged so audit writes and
 * acks are never disrupted.
 */
export async function deliverBotErrorDmAlert(
  context: WsDurableContext,
  db: Database,
  input: DeliverBotErrorDmAlertInput,
): Promise<boolean> {
  let reservation: CooldownReservation | null = null
  let committed = false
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
    reservation = reserveBotErrorAlertSlot(context.botErrorAlertState, input.botId, embed.code, nowMs)
    if (!reservation) {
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
        skipAuthorWatermark: true,
      }),
      { route: "ws-do:bot-error-dm-message" },
    )
    if (!created) {
      rollbackBotErrorAlertSlot(context.botErrorAlertState, reservation)
      return false
    }
    committed = true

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
    if (!committed && reservation) {
      rollbackBotErrorAlertSlot(context.botErrorAlertState, reservation)
    }
    context.log.warn("bot_error_dm_alert_failed", {
      botId: input.botId,
      ownerUserId: input.ownerUserId,
      code: input.code,
      err: err instanceof Error ? err : new Error(String(err)),
    })
    return false
  }
}
