import { createLogger, formatHandle, messagePreview } from "@alook/shared"
import { queries, withD1Retry } from "@alook/shared/db"
import { createCommunityMessage, type ApiCreatedAttachment } from "./message-create"
import type { ApiDispatchDeps } from "./message-dispatcher"

const log = createLogger({ service: "api-bot-dm-system-event" })

export interface BotDmMirrorInput {
  authorId: string
  otherUserId: string
  content: string
  embeds?: unknown
  attachments?: readonly ApiCreatedAttachment[]
}

export async function emitBotDmSystemEvents(
  deps: ApiDispatchDeps,
  input: BotDmMirrorInput,
): Promise<void> {
  if (!input.authorId || !input.otherUserId || input.authorId === input.otherUserId) return
  if (
    typeof queries.user?.getUsersByIdsInternal !== "function"
    || typeof queries.communityDm?.createOrGetDM !== "function"
  ) {
    return
  }

  const users = await withD1Retry(
    () => queries.user.getUsersByIdsInternal(deps.db, [input.authorId, input.otherUserId]),
    { route: "bot-dm-system-event:participants" },
  )
  if (!Array.isArray(users)) return
  const author = users.find((u) => u.id === input.authorId && !u.deletedAt)
  const recipient = users.find((u) => u.id === input.otherUserId && !u.deletedAt)
  if (!author || !recipient) return

  const targets: Array<{ botId: string; ownerUserId: string; direction: "to" | "from"; peer: typeof author }> = []
  if (author.isBot && author.ownerUserId && author.ownerUserId !== recipient.id) {
    targets.push({ botId: author.id, ownerUserId: author.ownerUserId, direction: "to", peer: recipient })
  }
  if (recipient.isBot && recipient.ownerUserId && recipient.ownerUserId !== author.id) {
    targets.push({ botId: recipient.id, ownerUserId: recipient.ownerUserId, direction: "from", peer: author })
  }
  if (targets.length === 0) return

  const preview = messagePreview({
    content: input.content,
    embeds: Array.isArray(input.embeds) ? input.embeds : undefined,
    attachments: input.attachments?.map((a) => ({ id: a.id, name: a.filename, contentType: a.contentType })),
  })

  await Promise.all(
    targets.map(async (entry) => {
      try {
        const ownerDm = await withD1Retry(
          () => queries.communityDm.createOrGetDM(deps.db, { userId1: entry.ownerUserId, userId2: entry.botId }),
          { route: "bot-dm-system-event:owner-dm" },
        )
        const peerHandle = `@${formatHandle(entry.peer.name, entry.peer.discriminator)}`
        const prefix = entry.direction === "to" ? `Sent DM to ${peerHandle}` : `Received DM from ${peerHandle}`
        const res = await createCommunityMessage(deps, {
          authorId: entry.botId,
          authorKind: "bot",
          target: { kind: "dm", channelId: ownerDm.id, otherUserId: entry.ownerUserId },
          type: "system",
          body: { content: preview ? `${prefix}: ${preview}` : prefix },
          source: "web",
          explicitMentionedUserIds: [],
          skipAuthorWatermark: true,
        })
        if (!res.ok) {
          log.warn("bot_dm_system_event_rejected", { botId: entry.botId, ownerUserId: entry.ownerUserId, direction: entry.direction, status: res.status, error: res.error })
        }
      } catch (err) {
        log.warn("bot_dm_system_event_failed", { botId: entry.botId, ownerUserId: entry.ownerUserId, direction: entry.direction, err: err instanceof Error ? err.message : String(err) })
      }
    }),
  )
}
