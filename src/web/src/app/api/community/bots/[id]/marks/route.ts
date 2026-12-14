import { withAuth } from "@/lib/middleware/auth-policy"
import type { NextRequest } from "next/server"
import { queries, withD1Retry } from "@alook/shared/db"
import { getDb } from "@/lib/db"
import { humanAuthPolicy } from "@/lib/middleware/auth"
import { writeError, writeJSON } from "@/lib/middleware/helpers"
import { avatarInitial } from "@/lib/community/media/avatar"
import { canonicalUserImage } from "@/lib/community/storage"

const MARKS_LIMIT = 50

export const GET = withAuth(humanAuthPolicy, async (_req: NextRequest, ctx) => {
  const botId = ctx.params?.id as string
  const db = getDb(ctx.env.DB)
  const bot = await withD1Retry(
    () => queries.communityBot.getBotOwnedBy(db, botId, ctx.userId),
    { route: "community/bots/[id]/marks:bot" },
  )
  if (!bot) return writeError("bot not found", 404)

  const anchorScope = await withD1Retry(
    () => queries.communityAgentInbox.listAccessVisibleAnchorScopeForUser(db, botId),
    { route: "community/bots/[id]/marks:visibility" },
  )
  if (anchorScope.anchorChannelIds.length === 0) {
    return writeJSON({ marked: [] })
  }

  const rows = await withD1Retry(
    () => queries.communityMessageMark.listMarksForUser(db, botId, {
      limit: MARKS_LIMIT,
      visibleAnchorChannelIds: anchorScope.anchorChannelIds,
    }),
    { route: "community/bots/[id]/marks:list" },
  )
  const channelIds = [...new Set(rows.map(({ mark }) => mark.channelId))]
  const channels = channelIds.length > 0
    ? await withD1Retry(
        () => queries.communityChannel.getChannelsByIds(db, channelIds),
        { route: "community/bots/[id]/marks:channels" },
      )
    : []
  const serverIds = [...new Set(channels.flatMap((channel) =>
    channel.serverId ? [channel.serverId] : []))]
  const servers = serverIds.length > 0
    ? await withD1Retry(
        () => queries.communityServer.getServersByIds(db, serverIds),
        { route: "community/bots/[id]/marks:servers" },
      )
    : []
  const channelsById = new Map(channels.map((channel) => [channel.id, channel]))
  const serversById = new Map(servers.map((server) => [server.id, server]))

  return writeJSON({
    marked: rows.map(({ mark, message, author }) => {
      const channel = channelsById.get(mark.channelId)
      const server = channel?.serverId ? serversById.get(channel.serverId) : undefined
      return {
        id: mark.id,
        server: server?.name ?? "",
        serverId: channel?.serverId ?? null,
        channel: channel?.name ?? "",
        channelId: mark.channelId,
        parentChannelId: channel?.parentChannelId ?? null,
        note: mark.note ?? null,
        markedAt: mark.createdAt,
        noteUpdatedAt: mark.updatedAt,
        m: {
          id: message.id,
          authorId: author.id,
          authorName: author.name,
          authorAvatar: canonicalUserImage(author.id, author.image, author.avatarVersion)
            ?? avatarInitial(author.name),
          authorAvatarVersion: author.avatarVersion,
          content: message.content,
          seq: message.seq,
          createdAt: message.createdAt,
        },
      }
    }),
  })
})
