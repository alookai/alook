import {
  buildBotMemoryUpdateEmbed,
  formatBotMemoryUpdateFallbackContent,
  WS_EVENTS,
  type BotMemoryUpdatePayload,
} from "@alook/shared"
import { queries, withD1Retry, type Database } from "@alook/shared/db"
import type { WsDurableContext } from "./internal"
import { notifyUserDO } from "./presence-typing"

interface DeliverBotMemoryUpdateDmInput {
  ownerUserId: string
  botId: string
  botName: string
  botDiscriminator: string
  eventId: string | null
  payload: BotMemoryUpdatePayload
  occurredAt: string
  notifyUser?: (userId: string, payload: unknown) => Promise<void>
}

export async function deliverBotMemoryUpdateDmMessage(
  context: WsDurableContext,
  db: Database,
  input: DeliverBotMemoryUpdateDmInput,
): Promise<boolean> {
  try {
    if (!input.ownerUserId || !input.botId || input.ownerUserId === input.botId) {
      return false
    }
    const embed = buildBotMemoryUpdateEmbed({
      botId: input.botId,
      eventId: input.eventId,
      occurredAt: input.occurredAt,
      ...input.payload,
    })
    const fallbackContent = formatBotMemoryUpdateFallbackContent(embed)
    const dm = await withD1Retry(
      () => queries.communityDm.createOrGetDM(db, {
        userId1: input.ownerUserId,
        userId2: input.botId,
      }),
      { route: "ws-do:bot-memory-dm-channel" },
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
      { route: "ws-do:bot-memory-dm-message" },
    )
    if (!created) return false

    const fetchedProfiles = await withD1Retry(
      () =>
        queries.communityUserProfile.getResourceProfiles(db, [input.botId], {
          kind: "owner_self",
          ownerUserId: input.ownerUserId,
        }),
      { route: "ws-do:bot-memory-dm-profile" },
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
    context.log.warn("bot_memory_dm_message_failed", {
      botId: input.botId,
      ownerUserId: input.ownerUserId,
      err: err instanceof Error ? err : new Error(String(err)),
    })
    return false
  }
}
