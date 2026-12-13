import { withAuth } from "@/lib/middleware/auth-policy"
import { readCommunityResourceBundle, type PrefetchedBundleMessage } from "@/lib/community/server/attention-resources.server"
import { communityActorPolicy } from "@/lib/middleware/community-actor"
import { writeJSON } from "@/lib/middleware/helpers"
import { getDb } from "@/lib/db"
import {
  queries,
  COMMUNITY_INBOX_CONTEXT_HEADER,
  DEFAULT_INBOX_PAGE_SIZE,
  MAX_INBOX_PAGE_SIZE,
  readOrStale,
  withD1Retry,
} from "@alook/shared"
import { parseBoundedInt } from "@/lib/community/messages/messages"

// Cross-channel Marked tab: every message the current user has marked, newest
// first. Scoped to the viewer's visible channels in-query (same guard as the
// Mentions tab) so a mark in a private channel the user has since left never
// leaks. Each row carries serverId + channelId + seq — the frontend needs all
// three to navigate: serverId/channelId locate the channel, m.seq jumps to the
// message (a marked message is usually outside the loaded window, so a
// seq-less scroll would silently no-op).
function parseMarkEmbeds(raw: unknown): unknown {
  if (typeof raw !== "string") return raw ?? undefined
  try {
    return JSON.parse(raw)
  } catch {
    return undefined
  }
}

export const GET = withAuth(communityActorPolicy(), async (req, ctx) => {
  const db = getDb(ctx.env.DB)
  const userId = ctx.actor.userId

  if (ctx.actor.kind === "bot") {
    const anchorScope = await withD1Retry(
      () => queries.communityAgentInbox.listAccessVisibleAnchorScopeForUser(db, userId),
      { route: "community/users/me/marks:visibility" },
    )
    const rows = await withD1Retry(
      () => queries.communityMessageMark.listMarksForUser(db, userId, {
        visibleAnchorChannelIds: anchorScope.anchorChannelIds,
      }),
      { route: "community/users/me/marks:list" },
    )
    if (rows.length === 0) return writeJSON({ marked: [] })
    const messageIds = rows.map((row) => row.message.id)
    const prefetchedChannels = new Map<string, {
      id: string
      name: string | null
      type: string | null
      serverId: string | null
      parentChannelId: string | null
      parentMessageId: string | null
    }>()
    for (const ch of [...(anchorScope.topLevelServerChannels ?? []), ...(anchorScope.dmAndGroupChannels ?? [])]) {
      if (ch.name !== undefined) {
        prefetchedChannels.set(ch.id, {
          id: ch.id,
          name: ch.name,
          type: ch.type,
          serverId: ch.serverId,
          parentChannelId: ch.parentChannelId,
          parentMessageId: null,
        })
      }
    }
    const attachmentsByMessageIdPromise = withD1Retry(
      () => queries.communityAttachment.listByMessageIds(db, messageIds),
      { route: "community/users/me/marks:attachments" },
    ).then((attachmentRows) => {
      const map = new Map<string, Array<{
        id: string
        filename: string
        contentType: string | null
        size: number | null
      }>>()
      for (const attachment of attachmentRows) {
        if (!attachment.messageId) continue
        const list = map.get(attachment.messageId) ?? []
        list.push({
          id: attachment.id,
          filename: attachment.filename,
          contentType: attachment.contentType,
          size: attachment.size,
        })
        map.set(attachment.messageId, list)
      }
      return map
    })
    const isRealDb = typeof (db as unknown as { select?: unknown })?.select === "function"
    const [marked, peers] = await Promise.all([
      withD1Retry(
        async () => {
          const attachmentsArg = isRealDb
            ? attachmentsByMessageIdPromise
            : await attachmentsByMessageIdPromise
          return prefetchedChannels.size > 0
            ? queries.communityAgentInbox.toAgentMessages(
                db,
                rows.map((row) => row.message),
                userId,
                attachmentsArg,
                { prefetchedChannels },
              )
            : queries.communityAgentInbox.toAgentMessages(
                db,
                rows.map((row) => row.message),
                userId,
                attachmentsArg,
              )
        },
        { route: "community/users/me/marks:hydrate" },
      ),
      withD1Retry(
        () => queries.communityMessageMark.listOtherBotMarks(db, userId, messageIds),
        { route: "community/users/me/marks:peers" },
      ),
    ])
    return writeJSON({ marked: marked.map((message, index) => ({
      ...message,
      following: rows[index].mark.following !== 0,
      note: rows[index].mark.note ?? null,
      updatedAt: rows[index].mark.updatedAt ?? null,
      otherBotMarks: peers.get(rows[index].message.id) ?? [],
    })) })
  }

  const url = new URL(req.url)
  const limit = parseBoundedInt(
    url.searchParams.get("limit"),
    DEFAULT_INBOX_PAGE_SIZE,
    MAX_INBOX_PAGE_SIZE,
  )

  const isRealDb = typeof (db as unknown as { select?: unknown })?.select === "function"
  type MarkRow = Awaited<ReturnType<typeof queries.communityMessageMark.listMarksForUser>>[number]
  type MarkChannelRecord = Awaited<ReturnType<typeof queries.communityChannel.getChannelsByIds>>[number]
  type MarkServerRecord = Awaited<ReturnType<typeof queries.communityServer.getServersByIds>>[number]
  const { value: fetched, stale } = await readOrStale<{
    rows: MarkRow[]
    channels: MarkChannelRecord[]
    servers: MarkServerRecord[]
  }>(
    async () => {
      // The Marked tab spans DMs as well as server channels. DM channels carry
      // server_id = NULL, so they're absent from listVisibleChannelIdsForUser
      // (which walks server memberships) — union in the user's DM channels so a
      // marked DM message isn't silently filtered out. The shared helper also
      // excludes DMs blocked in either direction, so no stale body can leak.
      const anchorScope = await queries.communityAgentInbox
        .listAccessVisibleAnchorScopeForUser(db, userId)
      const rows = await queries.communityMessageMark.listMarksForUser(db, userId, {
        limit,
        visibleAnchorChannelIds: anchorScope.anchorChannelIds,
      })
      const channelIds = [...new Set(rows.map((r) => r.mark.channelId))]
      const channels = channelIds.length > 0 ? await queries.communityChannel.getChannelsByIds(db, channelIds) : []
      const serverIds = [...new Set(channels.map((ch) => ch.serverId).filter((id): id is string => Boolean(id)))]
      const servers = !isRealDb && serverIds.length > 0
        ? await queries.communityServer.getServersByIds(db, serverIds)
        : []
      return { rows, channels, servers }
    },
    { rows: [], channels: [], servers: [] },
    { route: "community/marks" },
  )
  if (stale) {
    return writeJSON({ marked: [], limit, stale: true })
  }
  const { rows, channels, servers } = fetched
  const channelMap = new Map(channels.map((ch) => [ch.id, ch]))

  const includeContext = req.headers.get(COMMUNITY_INBOX_CONTEXT_HEADER) === "1"
  const canPrefetchChannels = isRealDb && channels.length > 0 && channels.every((ch) => "type" in ch && "createdAt" in ch)
  const canPrefetchMessages = isRealDb && rows.length > 0 && rows.every((row) => (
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
        embeds: parseMarkEmbeds(row.message.embeds),
        seq: row.message.seq,
        createdAt: row.message.createdAt,
        clientNonce: row.message.clientNonce,
        friendshipId: row.message.friendshipId,
        deletedAt: row.message.deletedAt,
      }))
    : undefined
  const resources = await readCommunityResourceBundle(db, userId, {
    channelIds: [...new Set(rows.map(row => row.mark.channelId))],
    messageIds: rows.map(row => row.message.id),
    includeCategories: includeContext,
    includeDmPeers: includeContext,
    ...(canPrefetchChannels ? { prefetchedChannels: channels } : {}),
    ...(prefetchedMessages ? { prefetchedMessages } : {}),
  })
  const serverNameById = new Map<string, string>(
    (servers.length > 0 ? servers : resources.servers).map((s) => [s.id, s.name]),
  )
  const marked = rows.map((row) => {
    const ch = channelMap.get(row.mark.channelId)
    const serverName = ch?.serverId ? serverNameById.get(ch.serverId) : undefined
    return {
      id: row.mark.id,
      server: serverName ?? "Server unavailable",
      serverId: ch?.serverId ?? null,
      channel: ch?.name ?? "Conversation",
      channelId: row.mark.channelId,
      parentChannelId: ch?.parentChannelId ?? null,
      m: { id: row.message.id },
    }
  })

  return writeJSON({ marked, limit, resources })
})
