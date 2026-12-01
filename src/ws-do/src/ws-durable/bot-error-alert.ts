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

const BOT_ERROR_CODE_WINDOW_MS = 60_000
const BOT_ERROR_CODE_MAX = 1
const BOT_ERROR_STORM_WINDOW_MS = 5 * 60_000
const BOT_ERROR_STORM_MAX = 5

async function checkBotErrorRateLimit(
  env: Env,
  name: string,
  key: string,
  windowMs: number,
  max: number,
): Promise<boolean> {
  const doId = env.RATE_LIMIT_DO.idFromName(`${name}:${key}`)
  const stub = env.RATE_LIMIT_DO.get(doId)
  const response = await stub.fetch(
    new Request("http://internal/check", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ windowMs, max }),
    }),
  )
  if (!response.ok) {
    throw new Error(`rate limit check failed (${response.status})`)
  }
  const result = (await response.json()) as { allowed?: unknown }
  if (typeof result?.allowed !== "boolean") {
    throw new Error("rate limit check returned invalid payload")
  }
  return result.allowed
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
}

/**
 * Emits a bot_error alert card into the owner <-> bot DM, authored by the bot.
 * Enforces durable per-(botId, code) 60s and per-botId 5m storm throttling via
 * `RATE_LIMIT_DO`, passes `skipAuthorWatermark: true` so unread owner DMs sent
 * before the bot failed are preserved, and fans out WS events strictly to
 * `ownerUserId` so the bot never wakes on or pulls its own error cards. All
 * errors are caught and logged so audit writes and acks are never disrupted.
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

    const codeAllowed = await checkBotErrorRateLimit(
      context.env,
      "bot-error-alert-code",
      `${input.botId}:${embed.code}`,
      BOT_ERROR_CODE_WINDOW_MS,
      BOT_ERROR_CODE_MAX,
    )
    if (!codeAllowed) return false

    const stormAllowed = await checkBotErrorRateLimit(
      context.env,
      "bot-error-alert-storm",
      input.botId,
      BOT_ERROR_STORM_WINDOW_MS,
      BOT_ERROR_STORM_MAX,
    )
    if (!stormAllowed) return false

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
    if (!created) return false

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
