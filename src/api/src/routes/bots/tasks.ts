import { canonicalCommunityUserImage } from "@alook/shared"
import { queries, withD1Retry } from "@alook/shared/db"
import { Hono } from "hono"
import { requireHumanAuth } from "../../middleware/auth"
import { getDb } from "../../services/db"
import { avatarInitial } from "../../services/misc-domain"
import { requireMessageSurfaceAccess } from "../../services/permissions"
import type { AppEnv } from "../../types"

const DONE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000
const STATUS_RANK = { blocked: 0, running: 1, done: 2 } as const

type ApiBotTaskStatus = keyof typeof STATUS_RANK
type BotMeta = { id: string; name: string; avatar: string }
type ApiBotTaskParticipant = {
  botId: string; botName: string; botAvatar: string; status: ApiBotTaskStatus
  latestNote: string | null; updatedAt: string; createdAt: string
}
type TaskTargetMeta = {
  messageId: string; channelId: string; channelName: string | null; channelType: string | null
  serverId: string | null; parentChannelId: string | null; messageSeq: number
  title: string; createdAt: string
}

function clip(text: string | null | undefined, max: number): string | null {
  const t = text?.trim()
  if (!t) return null
  return t.length > max ? `${t.slice(0, max - 1)}…` : t
}

function extractTitle(content: string | null | undefined): string {
  const line = (content ?? "").split(/\r?\n/).map((l) => l.trim()).find(Boolean)
  return clip(line, 120) ?? "Untitled task"
}

function formatAvatar(u: { id: string; name: string; image?: string | null; avatarVersion?: number | null }) {
  return canonicalCommunityUserImage(u.id, u.image ?? null, u.avatarVersion ?? 0) ?? avatarInitial(u.name)
}

function formatMessage(
  m: { id: string; channelId: string; authorId: string; content: string; type: string; seq: number; replyToId: string | null; createdAt: string },
  author: { id: string; name: string; image?: string | null; avatarVersion?: number | null; isBot?: boolean | null },
) {
  return {
    id: m.id, channelId: m.channelId, authorId: author.id, authorName: author.name,
    authorAvatar: formatAvatar(author), authorIsBot: Boolean(author.isBot),
    content: m.content, type: m.type, seq: m.seq, replyToId: m.replyToId, createdAt: m.createdAt,
  }
}

function buildSummary(meta: TaskTargetMeta, byBot: Map<string, ApiBotTaskParticipant>) {
  const participants = [...byBot.values()].sort(
    (a, b) => STATUS_RANK[a.status] - STATUS_RANK[b.status] || b.updatedAt.localeCompare(a.updatedAt),
  )
  const status: ApiBotTaskStatus = participants.some((p) => p.status === "blocked")
    ? "blocked"
    : participants.some((p) => p.status === "running")
      ? "running"
      : "done"
  const notePool = (status === "blocked" ? participants.filter((p) => p.status === "blocked" && p.latestNote) : [])
  const pool = notePool.length > 0 ? notePool : participants.filter((p) => p.latestNote)
  const latestNote = pool.length > 0 ? [...pool].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0]!.latestNote : null
  const updatedAt = participants.reduce((max, p) => (p.updatedAt > max ? p.updatedAt : max), meta.createdAt)
  return { id: meta.messageId, ...meta, status, latestNote, updatedAt, participants }
}

function upsertDoneParticipant(
  byBot: Map<string, ApiBotTaskParticipant>,
  bot: BotMeta,
  note: string | null,
  createdAt: string,
) {
  const prev = byBot.get(bot.id)
  if (prev && (prev.status !== "done" || prev.updatedAt >= createdAt)) return
  byBot.set(bot.id, {
    botId: bot.id, botName: bot.name, botAvatar: bot.avatar, status: "done",
    latestNote: note ?? prev?.latestNote ?? null, updatedAt: createdAt, createdAt: prev?.createdAt ?? createdAt,
  })
}

export const botsTasksRoutes = new Hono<AppEnv>()
  .get("/tasks", requireHumanAuth(), async (c) => {
    const authUser = c.get("humanAuth")!
    const db = getDb(c.env.DB)

    const [ownedBots, anchorScope] = await withD1Retry(
      () => Promise.all([
        queries.communityBot.listBotsForOwner(db, authUser.userId),
        queries.communityAgentInbox.listAccessVisibleAnchorScopeForUser(db, authUser.userId),
      ]),
      { route: "community/bots/tasks:scope" },
    )
    if (ownedBots.length === 0 || anchorScope.anchorChannelIds.length === 0) return c.json({ tasks: [] }, 200)

    const botById = new Map<string, BotMeta>(ownedBots.map((b) => [b.id, { id: b.id, name: b.name, avatar: formatAvatar(b) }]))
    const doneSinceIso = new Date(Date.now() - DONE_WINDOW_MS).toISOString()
    const { activeMarks, recentDoneEvents, activeDoneParticipants } = await withD1Retry(
      () => queries.communityBotTask.listOwnerBotTaskData(db, {
        ownerUserId: authUser.userId,
        botIds: [...botById.keys()],
        visibleAnchorChannelIds: anchorScope.anchorChannelIds,
        doneSinceIso,
      }),
      { route: "community/bots/tasks:list" },
    )

    const buckets = new Map<string, { meta: TaskTargetMeta; byBot: Map<string, ApiBotTaskParticipant> }>()
    const ensureBucket = (r: {
      messageId: string; channelId: string; channelName: string | null; channelType: string | null
      serverId: string | null; parentChannelId: string | null; messageSeq: number
      messageContent: string; messageCreatedAt: string
    }) => {
      let b = buckets.get(r.messageId)
      if (!b) {
        b = {
          meta: {
            messageId: r.messageId, channelId: r.channelId, channelName: r.channelName, channelType: r.channelType,
            serverId: r.serverId, parentChannelId: r.parentChannelId, messageSeq: r.messageSeq,
            title: extractTitle(r.messageContent), createdAt: r.messageCreatedAt,
          },
          byBot: new Map(),
        }
        buckets.set(r.messageId, b)
      }
      return b
    }

    for (const m of activeMarks) {
      const bot = botById.get(m.botId)
      if (!bot) continue
      ensureBucket(m).byBot.set(bot.id, {
        botId: bot.id, botName: bot.name, botAvatar: bot.avatar,
        status: m.blocked !== 0 ? "blocked" : "running",
        latestNote: clip(m.note, 280), updatedAt: m.updatedAt ?? m.createdAt, createdAt: m.createdAt,
      })
    }
    const activeIds = new Set(buckets.keys())
    for (const d of activeDoneParticipants) {
      const bot = botById.get(d.botId)
      const b = buckets.get(d.messageId)
      if (bot && b) upsertDoneParticipant(b.byBot, bot, clip(d.note, 280), d.createdAt)
    }
    for (const d of recentDoneEvents) {
      if (activeIds.has(d.messageId)) continue
      const bot = botById.get(d.botId)
      if (bot) upsertDoneParticipant(ensureBucket(d).byBot, bot, clip(d.note, 280), d.createdAt)
    }

    const tasks = [...buckets.values()]
      .filter((b) => b.byBot.size > 0)
      .map((b) => buildSummary(b.meta, b.byBot))
      .sort((a, b) => STATUS_RANK[a.status] - STATUS_RANK[b.status] || b.updatedAt.localeCompare(a.updatedAt))
    return c.json({ tasks }, 200)
  })
  .get("/tasks/:messageId", requireHumanAuth(), async (c) => {
    const authUser = c.get("humanAuth")!
    const messageId = c.req.param("messageId")
    const db = getDb(c.env.DB)

    const [ownedBots, sourceMessage] = await withD1Retry(
      () => Promise.all([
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

    const botById = new Map<string, BotMeta>(ownedBots.map((b) => [b.id, { id: b.id, name: b.name, avatar: formatAvatar(b) }]))
    const [detailData, authors, channel, canWrite] = await withD1Retry(
      () => Promise.all([
        queries.communityBotTask.getOwnerBotTaskDetailData(db, {
          ownerUserId: authUser.userId, botIds: [...botById.keys()], messageId, channelId: sourceMessage.channelId,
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

    const byBot = new Map<string, ApiBotTaskParticipant>()
    for (const m of detailData.activeMarks) {
      const bot = botById.get(m.botId)
      if (!bot) continue
      byBot.set(bot.id, {
        botId: bot.id, botName: bot.name, botAvatar: bot.avatar,
        status: m.blocked !== 0 ? "blocked" : "running",
        latestNote: m.note ?? null, updatedAt: m.updatedAt ?? m.createdAt, createdAt: m.createdAt,
      })
    }
    for (const ev of detailData.events) {
      const bot = botById.get(ev.botId)
      if (bot) upsertDoneParticipant(byBot, bot, ev.note, ev.createdAt)
    }

    const task = buildSummary({
      messageId: sourceMessage.id, channelId: sourceMessage.channelId,
      channelName: channel?.name ?? null, channelType: channel?.type ?? null,
      serverId: channel?.serverId ?? null, parentChannelId: channel?.parentChannelId ?? null,
      messageSeq: sourceMessage.seq, title: extractTitle(sourceMessage.content), createdAt: sourceMessage.createdAt,
    }, byBot)

    const sourceAuthor = authors[0] ?? { id: sourceMessage.authorId, name: "Unknown", image: null, avatarVersion: 0, isBot: false }
    const replyMap = new Map<string, ReturnType<typeof formatMessage>>()
    for (const r of [...detailData.directReplies, ...detailData.threadReplies]) {
      if (r.id === sourceMessage.id) continue
      replyMap.set(r.id, formatMessage(r, {
        id: r.authorId, name: r.authorName, image: r.authorImage, avatarVersion: r.authorAvatarVersion, isBot: r.authorIsBot,
      }))
    }
    const replies = [...replyMap.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt))
    const events = detailData.events.flatMap((ev) => {
      const bot = botById.get(ev.botId)
      return bot ? [{ id: ev.id, botId: bot.id, botName: bot.name, botAvatar: bot.avatar, kind: ev.kind, note: ev.note, createdAt: ev.createdAt }] : []
    })

    return c.json({
      task,
      sourceMessage: formatMessage(sourceMessage, sourceAuthor),
      replies,
      events,
      canReply: Boolean(canWrite && !channel?.archived),
    }, 200)
  })
