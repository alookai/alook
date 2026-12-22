import { canonicalCommunityUserImage } from "@alook/shared"
import { queries, withD1Retry } from "@alook/shared/db"
import { Hono } from "hono"
import { requireHumanAuth } from "../../middleware/auth"
import { getDb } from "../../services/db"
import { avatarInitial } from "../../services/misc-domain"
import { requireMessageSurfaceAccess } from "../../services/permissions"
import type { AppEnv } from "../../types"

const DONE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000
const MAX_SNIPPET_CHARS = 280
const MAX_TITLE_CHARS = 120

type ApiBotTaskStatus = "blocked" | "running" | "done"

type ApiBotTaskParticipant = {
  botId: string
  botName: string
  botAvatar: string
  status: ApiBotTaskStatus
  latestNote: string | null
  updatedAt: string
  createdAt: string
}

type ApiBotTaskSummary = {
  id: string
  messageId: string
  channelId: string
  channelName: string | null
  channelType: string | null
  serverId: string | null
  parentChannelId: string | null
  messageSeq: number
  title: string
  status: ApiBotTaskStatus
  latestNote: string | null
  updatedAt: string
  createdAt: string
  participants: ApiBotTaskParticipant[]
}

function truncateSnippet(note: string | null | undefined, max = MAX_SNIPPET_CHARS): string | null {
  const trimmed = note?.trim()
  if (!trimmed) return null
  return trimmed.length > max ? `${trimmed.slice(0, max - 1)}…` : trimmed
}

function extractTaskTitle(content: string | null | undefined): string {
  const firstLine = (content ?? "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean)
  if (!firstLine) return "Untitled task"
  return firstLine.length > MAX_TITLE_CHARS ? `${firstLine.slice(0, MAX_TITLE_CHARS - 1)}…` : firstLine
}

function aggregateStatus(participants: readonly ApiBotTaskParticipant[]): ApiBotTaskStatus {
  if (participants.some((p) => p.status === "blocked")) return "blocked"
  if (participants.some((p) => p.status === "running")) return "running"
  return "done"
}

const STATUS_RANK: Record<ApiBotTaskStatus, number> = { blocked: 0, running: 1, done: 2 }

function pickLatestNote(
  status: ApiBotTaskStatus,
  participants: readonly ApiBotTaskParticipant[],
): string | null {
  const preferred = status === "blocked"
    ? participants.filter((p) => p.status === "blocked" && p.latestNote)
    : participants.filter((p) => p.latestNote)
  const pool = preferred.length > 0 ? preferred : participants.filter((p) => p.latestNote)
  if (pool.length === 0) return null
  pool.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  return pool[0]!.latestNote
}

function formatBotAvatar(bot: { id: string; name: string; image?: string | null; avatarVersion?: number | null }) {
  return canonicalCommunityUserImage(bot.id, bot.image ?? null, bot.avatarVersion ?? 0) ?? avatarInitial(bot.name)
}

function formatMessageRow(
  message: {
    id: string
    channelId: string
    authorId: string
    content: string
    type: string
    seq: number
    replyToId: string | null
    createdAt: string
  },
  author: { id: string; name: string; image?: string | null; avatarVersion?: number | null; isBot?: boolean | null },
) {
  return {
    id: message.id,
    channelId: message.channelId,
    authorId: author.id,
    authorName: author.name,
    authorAvatar: formatBotAvatar(author),
    authorIsBot: Boolean(author.isBot),
    content: message.content,
    type: message.type,
    seq: message.seq,
    replyToId: message.replyToId,
    createdAt: message.createdAt,
  }
}

export const botsTasksRoutes = new Hono<AppEnv>()
  .get("/tasks", requireHumanAuth(), async (c) => {
    const authUser = c.get("humanAuth")!
    const db = getDb(c.env.DB)

    const [ownedBots, anchorScope] = await withD1Retry(
      () =>
        Promise.all([
          queries.communityBot.listBotsForOwner(db, authUser.userId),
          queries.communityAgentInbox.listAccessVisibleAnchorScopeForUser(db, authUser.userId),
        ]),
      { route: "community/bots/tasks:scope" },
    )
    if (ownedBots.length === 0 || anchorScope.anchorChannelIds.length === 0) {
      return c.json({ tasks: [] }, 200)
    }

    const botById = new Map(
      ownedBots.map((bot) => [bot.id, { id: bot.id, name: bot.name, avatar: formatBotAvatar(bot) }]),
    )
    const doneSinceIso = new Date(Date.now() - DONE_WINDOW_MS).toISOString()

    const { activeMarks, recentDoneEvents, activeDoneParticipants } = await withD1Retry(
      () =>
        queries.communityBotTask.listOwnerBotTaskData(db, {
          ownerUserId: authUser.userId,
          botIds: [...botById.keys()],
          visibleAnchorChannelIds: anchorScope.anchorChannelIds,
          doneSinceIso,
        }),
      { route: "community/bots/tasks:list" },
    )

    type Bucket = {
      messageId: string
      channelId: string
      channelName: string | null
      channelType: string | null
      serverId: string | null
      parentChannelId: string | null
      messageSeq: number
      title: string
      createdAt: string
      participantsByBot: Map<string, ApiBotTaskParticipant>
    }
    const buckets = new Map<string, Bucket>()

    const ensureBucket = (row: {
      messageId: string
      channelId: string
      channelName: string | null
      channelType: string | null
      serverId: string | null
      parentChannelId: string | null
      messageSeq: number
      messageContent: string
      messageCreatedAt: string
    }) => {
      let bucket = buckets.get(row.messageId)
      if (!bucket) {
        bucket = {
          messageId: row.messageId,
          channelId: row.channelId,
          channelName: row.channelName,
          channelType: row.channelType,
          serverId: row.serverId,
          parentChannelId: row.parentChannelId,
          messageSeq: row.messageSeq,
          title: extractTaskTitle(row.messageContent),
          createdAt: row.messageCreatedAt,
          participantsByBot: new Map(),
        }
        buckets.set(row.messageId, bucket)
      }
      return bucket
    }

    for (const mark of activeMarks) {
      const bot = botById.get(mark.botId)
      if (!bot) continue
      const bucket = ensureBucket(mark)
      bucket.participantsByBot.set(bot.id, {
        botId: bot.id,
        botName: bot.name,
        botAvatar: bot.avatar,
        status: mark.blocked !== 0 ? "blocked" : "running",
        latestNote: truncateSnippet(mark.note),
        updatedAt: mark.updatedAt ?? mark.createdAt,
        createdAt: mark.createdAt,
      })
    }

    const activeMessageIds = new Set(buckets.keys())

    for (const doneRow of activeDoneParticipants) {
      const bot = botById.get(doneRow.botId)
      const bucket = buckets.get(doneRow.messageId)
      if (!bot || !bucket) continue
      const existing = bucket.participantsByBot.get(bot.id)
      if (existing && existing.status !== "done") continue
      if (existing && existing.updatedAt >= doneRow.createdAt) continue
      bucket.participantsByBot.set(bot.id, {
        botId: bot.id,
        botName: bot.name,
        botAvatar: bot.avatar,
        status: "done",
        latestNote: truncateSnippet(doneRow.note),
        updatedAt: doneRow.createdAt,
        createdAt: doneRow.createdAt,
      })
    }

    for (const doneRow of recentDoneEvents) {
      if (activeMessageIds.has(doneRow.messageId)) continue
      const bot = botById.get(doneRow.botId)
      if (!bot) continue
      const bucket = ensureBucket(doneRow)
      const existing = bucket.participantsByBot.get(bot.id)
      if (existing && existing.updatedAt >= doneRow.createdAt) continue
      bucket.participantsByBot.set(bot.id, {
        botId: bot.id,
        botName: bot.name,
        botAvatar: bot.avatar,
        status: "done",
        latestNote: truncateSnippet(doneRow.note),
        updatedAt: doneRow.createdAt,
        createdAt: doneRow.createdAt,
      })
    }

    const tasks: ApiBotTaskSummary[] = []
    for (const bucket of buckets.values()) {
      const participants = [...bucket.participantsByBot.values()].sort(
        (a, b) => STATUS_RANK[a.status] - STATUS_RANK[b.status] || b.updatedAt.localeCompare(a.updatedAt),
      )
      if (participants.length === 0) continue
      const status = aggregateStatus(participants)
      const updatedAt = participants.reduce(
        (max, p) => (p.updatedAt > max ? p.updatedAt : max),
        bucket.createdAt,
      )
      tasks.push({
        id: bucket.messageId,
        messageId: bucket.messageId,
        channelId: bucket.channelId,
        channelName: bucket.channelName,
        channelType: bucket.channelType,
        serverId: bucket.serverId,
        parentChannelId: bucket.parentChannelId,
        messageSeq: bucket.messageSeq,
        title: bucket.title,
        status,
        latestNote: pickLatestNote(status, participants),
        updatedAt,
        createdAt: bucket.createdAt,
        participants,
      })
    }

    tasks.sort(
      (a, b) => STATUS_RANK[a.status] - STATUS_RANK[b.status] || b.updatedAt.localeCompare(a.updatedAt),
    )

    return c.json({ tasks }, 200)
  })
  .get("/tasks/:messageId", requireHumanAuth(), async (c) => {
    const authUser = c.get("humanAuth")!
    const messageId = c.req.param("messageId")
    const db = getDb(c.env.DB)

    const [ownedBots, sourceMessage] = await withD1Retry(
      () =>
        Promise.all([
          queries.communityBot.listBotsForOwner(db, authUser.userId),
          queries.communityMessage.getMessage(db, messageId),
        ]),
      { route: "community/bots/tasks/[messageId]:lookup" },
    )
    if (!sourceMessage || sourceMessage.deletedAt !== null || ownedBots.length === 0) {
      return c.json({ error: "task not found" }, 404)
    }

    const access = await withD1Retry(
      () => requireMessageSurfaceAccess(db, sourceMessage.channelId, authUser.userId),
      { route: "community/bots/tasks/[messageId]:access" },
    )
    if (!access.ok) return c.json({ error: access.error }, access.status)

    const botById = new Map(
      ownedBots.map((bot) => [bot.id, { id: bot.id, name: bot.name, avatar: formatBotAvatar(bot) }]),
    )
    const [detailData, authors, channel, canWrite] = await withD1Retry(
      () =>
        Promise.all([
          queries.communityBotTask.getOwnerBotTaskDetailData(db, {
            ownerUserId: authUser.userId,
            botIds: [...botById.keys()],
            messageId,
            channelId: sourceMessage.channelId,
          }),
          queries.user.getUsersByIdsInternal(db, [sourceMessage.authorId]),
          queries.communityChannel.getChannel(db, sourceMessage.channelId),
          queries.communityChannel.canUserWriteChannel(db, sourceMessage.channelId, authUser.userId),
        ]),
      { route: "community/bots/tasks/[messageId]:hydrate" },
    )

    if (detailData.activeMarks.length === 0 && detailData.events.length === 0) {
      return c.json({ error: "task not found" }, 404)
    }

    const participantsByBot = new Map<string, ApiBotTaskParticipant>()
    for (const mark of detailData.activeMarks) {
      const bot = botById.get(mark.botId)
      if (!bot) continue
      participantsByBot.set(bot.id, {
        botId: bot.id,
        botName: bot.name,
        botAvatar: bot.avatar,
        status: mark.blocked !== 0 ? "blocked" : "running",
        latestNote: mark.note ?? null,
        updatedAt: mark.updatedAt ?? mark.createdAt,
        createdAt: mark.createdAt,
      })
    }
    for (const ev of detailData.events) {
      const bot = botById.get(ev.botId)
      if (!bot) continue
      const existing = participantsByBot.get(bot.id)
      if (existing && existing.status !== "done") continue
      participantsByBot.set(bot.id, {
        botId: bot.id,
        botName: bot.name,
        botAvatar: bot.avatar,
        status: "done",
        latestNote: ev.note ?? existing?.latestNote ?? null,
        updatedAt: ev.createdAt,
        createdAt: existing?.createdAt ?? ev.createdAt,
      })
    }

    const participants = [...participantsByBot.values()].sort(
      (a, b) => STATUS_RANK[a.status] - STATUS_RANK[b.status] || b.updatedAt.localeCompare(a.updatedAt),
    )
    const status = aggregateStatus(participants)
    const updatedAt = participants.reduce(
      (max, p) => (p.updatedAt > max ? p.updatedAt : max),
      sourceMessage.createdAt,
    )
    const sourceAuthor = authors[0] ?? {
      id: sourceMessage.authorId,
      name: "Unknown",
      image: null,
      avatarVersion: null,
      isBot: false,
    }

    const replyMap = new Map<string, ReturnType<typeof formatMessageRow>>()
    for (const row of [...detailData.directReplies, ...detailData.threadReplies]) {
      if (row.id === sourceMessage.id) continue
      replyMap.set(
        row.id,
        formatMessageRow(row, {
          id: row.authorId,
          name: row.authorName,
          image: row.authorImage,
          avatarVersion: row.authorAvatarVersion,
          isBot: row.authorIsBot,
        }),
      )
    }
    const replies = [...replyMap.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt))

    const events = detailData.events
      .map((ev) => {
        const bot = botById.get(ev.botId)
        if (!bot) return null
        return {
          id: ev.id,
          botId: bot.id,
          botName: bot.name,
          botAvatar: bot.avatar,
          kind: ev.kind,
          note: ev.note,
          createdAt: ev.createdAt,
        }
      })
      .filter((ev): ev is NonNullable<typeof ev> => ev !== null)

    return c.json(
      {
        task: {
          id: sourceMessage.id,
          messageId: sourceMessage.id,
          channelId: sourceMessage.channelId,
          channelName: channel?.name ?? null,
          channelType: channel?.type ?? null,
          serverId: channel?.serverId ?? null,
          parentChannelId: channel?.parentChannelId ?? null,
          messageSeq: sourceMessage.seq,
          title: extractTaskTitle(sourceMessage.content),
          status,
          latestNote: pickLatestNote(status, participants),
          updatedAt,
          createdAt: sourceMessage.createdAt,
          participants,
        } satisfies ApiBotTaskSummary,
        sourceMessage: formatMessageRow(sourceMessage, sourceAuthor),
        replies,
        events,
        canReply: Boolean(canWrite && !channel?.archived),
      },
      200,
    )
  })
