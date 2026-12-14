import { withAuth } from "@/lib/middleware/auth-policy"
import { readCommunityResourceBundle, type PrefetchedBundleChannel, type PrefetchedBundleMessage } from "@/lib/community/server/attention-resources.server"
import { NextRequest } from "next/server"
import { humanAuthPolicy } from "@/lib/middleware/auth"
import { writeJSON, writeError } from "@/lib/middleware/helpers"
import { parseJsonBody } from "@/lib/middleware/route-guards"
import { getDb, getPrimaryDb } from "@/lib/db"
import { queries } from "@alook/shared/db"
import { isUniqueConstraintError, WS_EVENTS } from "@alook/shared"
import { fanOutToChannel } from "@/lib/community/server/fanout.server"
import { requireChannelMember, requireServerAdmin } from "@/lib/community/server/permissions.server"
import { requirePinnableSurface } from "@/lib/community/channels/channel-write-guard"

function parsePinEmbeds(raw: unknown): unknown {
  if (typeof raw !== "string") return raw ?? undefined
  try {
    return JSON.parse(raw)
  } catch {
    return undefined
  }
}

export const GET = withAuth(humanAuthPolicy, async (_req: NextRequest, ctx) => {
  const channelId = ctx.params?.id
  if (!channelId) return writeError("missing channel id", 400)

  const db = getDb(ctx.env.DB)
  const auth = await requireChannelMember(db, channelId, ctx.userId)
  if (!auth.ok) return writeError(auth.error, auth.status)

  const rows = await queries.communityPin.listPins(db, channelId)
  const pins = rows.map(row => ({ id: row.message.id }))
  const canPrefetch = typeof (db as unknown as { select?: unknown })?.select === "function"
  const channelRow = auth.value
  // Never prefetch DM channels from `requireChannelMember` — it checks
  // `channelReadableSql` without `dmPeerReadableSql`, so DMs MUST still flow
  // through `readCommunityResourceBundle`'s `listReadableMessageChannelsForUser`
  // to enforce blocked-DM isolation.
  const canPrefetchSurface = canPrefetch
    && Boolean(channelRow)
    && "type" in channelRow
    && "createdAt" in channelRow
    && channelRow.type !== "dm"
  const prefetchedChannels: PrefetchedBundleChannel[] | undefined =
    canPrefetchSurface ? [channelRow] : undefined
  const canPrefetchMessages = canPrefetchSurface && rows.length > 0 && rows.every((row) => (
    row.message
    && row.author
    && typeof row.message.channelId === "string"
    && typeof row.message.authorId === "string"
    && typeof row.message.seq === "number"
    && typeof row.author.name === "string"
  ))
  const prefetchedMessages: PrefetchedBundleMessage[] | undefined = canPrefetchMessages
    ? rows.map((row) => ({
        id: row.message.id,
        channelId: row.message.channelId,
        authorId: row.message.authorId,
        authorName: row.author.name,
        authorImage: row.author.image,
        authorAvatarVersion: row.author.avatarVersion,
        authorOwnerUserId: row.author.ownerUserId,
        content: row.message.content,
        type: row.message.type,
        mentionType: row.message.mentionType,
        replyToId: row.message.replyToId,
        embeds: parsePinEmbeds(row.message.embeds),
        seq: row.message.seq,
        createdAt: row.message.createdAt,
        clientNonce: row.message.clientNonce,
        friendshipId: row.message.friendshipId,
        deletedAt: row.message.deletedAt,
      }))
    : undefined
  const resources = await readCommunityResourceBundle(db, ctx.userId, {
    channelIds: [channelId],
    messageIds: pins.map(row => row.id),
    ...(prefetchedChannels ? { prefetchedChannels } : {}),
    ...(prefetchedMessages ? { prefetchedMessages } : {}),
  })
  return writeJSON({ pins, resources })
})

export const POST = withAuth(humanAuthPolicy, async (req: NextRequest, ctx) => {
  const channelId = ctx.params?.id
  if (!channelId) return writeError("missing channel id", 400)

  const db = getPrimaryDb(ctx.env.DB)

  const channel = await queries.communityChannel.getChannel(db, channelId)
  if (!channel || (channel.type === "work_thread" && channel.creatorId !== ctx.userId)) {
    return writeError("channel not found", 404)
  }

  const pinnable = requirePinnableSurface(channel.type)
  if (!pinnable.ok) return writeError(pinnable.error, pinnable.status)

  const access = await requireChannelMember(db, channelId, ctx.userId)
  if (!access.ok) return writeError(access.error, access.status)

  // Pinning is a moderation action — require server admin / owner.
  const adminCheck = await requireServerAdmin(db, channel.serverId, ctx.userId)
  if (!adminCheck.ok) return writeError(adminCheck.error, adminCheck.status)

  const [body, bodyErr] = await parseJsonBody<{ messageId: string }>(req)
  if (bodyErr) return bodyErr
  if (!body.messageId) return writeError("missing messageId", 400)

  // Ensure the target message belongs to this channel.
  const target = await queries.communityMessage.getMessage(db, body.messageId)
  if (!target || target.channelId !== channelId || target.deletedAt) {
    return writeError("message not found", 404)
  }

  let pin
  try {
    pin = await queries.communityPin.pinMessage(db, {
      channelId,
      messageId: body.messageId,
      pinnedBy: ctx.userId,
    })
  } catch (e: unknown) {
    if (isUniqueConstraintError(e)) return writeError("message already pinned", 409)
    throw e
  }

  void fanOutToChannel(channelId, {
    type: WS_EVENTS.PIN_ADD,
    channelId,
    messageId: body.messageId,
  })

  return writeJSON(pin, 201)
})
