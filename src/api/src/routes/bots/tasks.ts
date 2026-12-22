import { canonicalCommunityUserImage, scopeForChannel } from "@alook/shared"
import { queries, withD1Retry, type Database } from "@alook/shared/db"
import { Hono } from "hono"
import { requireHumanAuth } from "../../middleware/auth"
import { getPrimaryDb } from "../../services/db"
import { avatarInitial } from "../../services/misc-domain"
import { requireMessageSurfaceAccess } from "../../services/permissions"
import type { AppEnv } from "../../types"

const DONE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000
const MAX_OVERVIEW_TASKS = 200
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
  return !t ? null : t.length > max ? `${t.slice(0, max - 1)}…` : t
}

function extractTitle(content: string | null | undefined): string {
  return clip((content ?? "").split(/\r?\n/).map((l) => l.trim()).find(Boolean), 120) ?? "Untitled task"
}

function formatAvatar(u: { id: string; name: string; image?: string | null; avatarVersion?: number | null }) {
  return canonicalCommunityUserImage(u.id, u.image ?? null, u.avatarVersion ?? 0) ?? avatarInitial(u.name)
}

function buildBotMap(bots: ReadonlyArray<{ id: string; name: string; image?: string | null; avatarVersion?: number | null }>) {
  return new Map<string, BotMeta>(bots.map((b) => [b.id, { id: b.id, name: b.name, avatar: formatAvatar(b) }]))
}

function formatMessage(
  m: { id: string; channelId: string; authorId: string; content: string; type: string; seq: number; replyToId: string | null; createdAt: string },
  author: { id: string; name: string; image?: string | null; avatarVersion?: number | null },
) {
  return {
    id: m.id, channelId: m.channelId, authorId: author.id, authorName: author.name,
    authorAvatar: formatAvatar(author), content: m.content, type: m.type, seq: m.seq,
    replyToId: m.replyToId, createdAt: m.createdAt,
  }
}

function applyActiveMark(
  byBot: Map<string, ApiBotTaskParticipant>,
  bot: BotMeta,
  m: { blocked: number; note: string | null; createdAt: string; updatedAt: string | null },
  noteMax?: number,
) {
  byBot.set(bot.id, {
    botId: bot.id, botName: bot.name, botAvatar: bot.avatar,
    status: m.blocked !== 0 ? "blocked" : "running",
    latestNote: noteMax ? clip(m.note, noteMax) : (m.note ?? null),
    updatedAt: m.updatedAt ?? m.createdAt, createdAt: m.createdAt,
  })
}

function upsertDoneParticipant(byBot: Map<string, ApiBotTaskParticipant>, bot: BotMeta, note: string | null, createdAt: string) {
  const prev = byBot.get(bot.id)
  if (prev && (prev.status !== "done" || prev.updatedAt >= createdAt)) return
  byBot.set(bot.id, {
    botId: bot.id, botName: bot.name, botAvatar: bot.avatar, status: "done",
    latestNote: note ?? prev?.latestNote ?? null, updatedAt: createdAt, createdAt: prev?.createdAt ?? createdAt,
  })
}

type PeerScopeEntry = { serverId: string | null; channelType: string | null; ids: Set<string> }
const peerScopeKey = (serverId: string | null, channelType: string | null) => `${serverId ?? ""}:${channelType ?? ""}`

// Fail-closed Hide-My-Bots gate: collaborating non-owned bots are ONLY visible when
// explicitly verified as active (non-deleted) bots AND not hidden for the viewer via canonical scopeForChannel.
async function resolveVisiblePeerBotsByScope(
  db: Database,
  viewerId: string,
  ownedBotMap: ReadonlyMap<string, BotMeta>,
  peerScopes: ReadonlyMap<string, PeerScopeEntry>,
): Promise<Map<string, Map<string, BotMeta>>> {
  const allForeignIds = [...new Set([...peerScopes.values()].flatMap((entry) => [...entry.ids]))]
    .filter((id) => !ownedBotMap.has(id))
  const out = new Map<string, Map<string, BotMeta>>()
  if (allForeignIds.length === 0) return out
  const users = await withD1Retry(() => queries.user.getUsersByIdsInternal(db, allForeignIds), { route: "community/bots/tasks:peer-users" })
  const foreignUserById = new Map(users.filter((u) => u.isBot === true && u.deletedAt == null).map((u) => [u.id, u]))
  const resolveHidden = queries.communityUserProfile?.resolveHiddenBotIds
  if (!resolveHidden) return out

  await Promise.all([...peerScopes.entries()].map(async ([key, { serverId, channelType, ids }]) => {
    const candidates = [...ids].map((id) => foreignUserById.get(id)).filter((u): u is NonNullable<typeof u> => Boolean(u))
    if (candidates.length === 0) return
    const scope = scopeForChannel(viewerId, { serverId, type: channelType ?? undefined })
    const hidden = await withD1Retry(
      () => resolveHidden(db, scope, candidates),
      { route: "community/bots/tasks:peer-mask" },
    )
    const visible = new Map<string, BotMeta>()
    for (const u of candidates) {
      if (!hidden.has(u.id)) visible.set(u.id, { id: u.id, name: u.name, avatar: formatAvatar(u) })
    }
    out.set(key, visible)
  }))
  return out
}

function buildSummary(meta: TaskTargetMeta, byBot: Map<string, ApiBotTaskParticipant>) {
  const participants = [...byBot.values()].sort(
    (a, b) => STATUS_RANK[a.status] - STATUS_RANK[b.status] || b.updatedAt.localeCompare(a.updatedAt),
  )
  const status: ApiBotTaskStatus = participants.some((p) => p.status === "blocked")
    ? "blocked" : participants.some((p) => p.status === "running") ? "running" : "done"
  const blockedNotes = status === "blocked" ? participants.filter((p) => p.status === "blocked" && p.latestNote) : []
  const pool = blockedNotes.length > 0 ? blockedNotes : participants.filter((p) => p.latestNote)
  const latestNote = pool.length > 0 ? [...pool].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0]!.latestNote : null
  const updatedAt = participants.reduce((max, p) => (p.updatedAt > max ? p.updatedAt : max), meta.createdAt)
  return { id: meta.messageId, ...meta, status, latestNote, updatedAt, participants }
}

export const botsTasksRoutes = new Hono<AppEnv>()
  .get("/tasks", requireHumanAuth(), async (c) => {
    const authUser = c.get("humanAuth")!
    const db = getPrimaryDb(c.env.DB)

    const [ownedBots, anchorScope] = await withD1Retry(
      () => Promise.all([
        queries.communityBot.listBotsForOwner(db, authUser.userId),
        queries.communityAgentInbox.listAccessVisibleAnchorScopeForUser(db, authUser.userId),
      ]),
      { route: "community/bots/tasks:scope" },
    )
    if (ownedBots.length === 0 || anchorScope.anchorChannelIds.length === 0) return c.json({ tasks: [] }, 200)

    const botById = buildBotMap(ownedBots)
    const { activeMarks, activePeerMarks = [], recentDoneEvents, activeDoneParticipants } = await withD1Retry(
      () => queries.communityBotTask.listOwnerBotTaskData(db, {
        ownerUserId: authUser.userId,
        botIds: [...botById.keys()],
        visibleAnchorChannelIds: anchorScope.anchorChannelIds,
        doneSinceIso: new Date(Date.now() - DONE_WINDOW_MS).toISOString(),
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
      if (bot) applyActiveMark(ensureBucket(m).byBot, bot, m, 280)
    }
    const activeIds = new Set(buckets.keys())
    for (const d of recentDoneEvents) {
      if (activeIds.has(d.messageId)) continue
      const bot = botById.get(d.botId)
      if (bot) upsertDoneParticipant(ensureBucket(d).byBot, bot, clip(d.note, 280), d.createdAt)
    }

    // Resolve collaborating non-owned bots strictly through Hide-My-Bots per canonical channel scope
    const peerScopes = new Map<string, PeerScopeEntry>()
    const recordPeer = (messageId: string, botId: string) => {
      if (botById.has(botId)) return
      const b = buckets.get(messageId)
      if (!b) return
      const key = peerScopeKey(b.meta.serverId, b.meta.channelType)
      let entry = peerScopes.get(key)
      if (!entry) { entry = { serverId: b.meta.serverId, channelType: b.meta.channelType, ids: new Set() }; peerScopes.set(key, entry) }
      entry.ids.add(botId)
    }
    for (const m of activePeerMarks) recordPeer(m.messageId, m.botId)
    for (const d of activeDoneParticipants) recordPeer(d.messageId, d.botId)
    const visiblePeersByScope = await resolveVisiblePeerBotsByScope(db, authUser.userId, botById, peerScopes)
    const resolveBot = (meta: TaskTargetMeta, botId: string) =>
      botById.get(botId) ?? visiblePeersByScope.get(peerScopeKey(meta.serverId, meta.channelType))?.get(botId)

    for (const m of activePeerMarks) {
      const b = buckets.get(m.messageId)
      const bot = b ? resolveBot(b.meta, m.botId) : undefined
      if (b && bot && !b.byBot.has(bot.id)) applyActiveMark(b.byBot, bot, m, 280)
    }
    for (const d of activeDoneParticipants) {
      const b = buckets.get(d.messageId)
      const bot = b ? resolveBot(b.meta, d.botId) : undefined
      if (b && bot) upsertDoneParticipant(b.byBot, bot, clip(d.note, 280), d.createdAt)
    }

    const tasks = [...buckets.values()]
      .filter((b) => b.byBot.size > 0)
      .map((b) => buildSummary(b.meta, b.byBot))
      .sort((a, b) => STATUS_RANK[a.status] - STATUS_RANK[b.status] || b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, MAX_OVERVIEW_TASKS)
    return c.json({ tasks }, 200)
  })
  .get("/tasks/:messageId", requireHumanAuth(), async (c) => {
    const authUser = c.get("humanAuth")!
    const messageId = c.req.param("messageId")
    const db = getPrimaryDb(c.env.DB)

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
      () => requireMessageSurfaceAccess(db, sourceMessage.channelId, authUser.userId, { computeCanSend: true }),
      { route: "community/bots/tasks/[messageId]:access" },
    )
    if (!access.ok) return c.json({ error: "task not found" }, 404)

    const botById = buildBotMap(ownedBots)
    const [detailData, authors] = await withD1Retry(
      () => Promise.all([
        queries.communityBotTask.getOwnerBotTaskDetailData(db, {
          botIds: [...botById.keys()], messageId, channelId: sourceMessage.channelId,
        }),
        queries.user.getUsersByIdsInternal(db, [sourceMessage.authorId]),
      ]),
      { route: "community/bots/tasks/[messageId]:hydrate" },
    )

    // Viewer's OWN bot must have participated (active mark or terminal 'done' event;
    // events are capped at the 100 most recent per task).
    const ownerParticipated =
      detailData.activeMarks.some((m) => botById.has(m.botId))
      || detailData.events.some((ev) => ev.kind === "done" && botById.has(ev.botId))
    if (!ownerParticipated) return c.json({ error: "task not found" }, 404)

    const channel = access.value.channel
    const peerIds = new Set<string>()
    for (const m of detailData.activeMarks) if (!botById.has(m.botId)) peerIds.add(m.botId)
    for (const ev of detailData.events) if (!botById.has(ev.botId)) peerIds.add(ev.botId)
    const detailScopeKey = peerScopeKey(channel.serverId ?? null, channel.type ?? null)
    const visiblePeers = peerIds.size > 0
      ? (await resolveVisiblePeerBotsByScope(db, authUser.userId, botById, new Map([[detailScopeKey, { serverId: channel.serverId ?? null, channelType: channel.type ?? null, ids: peerIds }]]))).get(detailScopeKey)
      : undefined
    const resolveBot = (botId: string) => botById.get(botId) ?? visiblePeers?.get(botId)

    const byBot = new Map<string, ApiBotTaskParticipant>()
    for (const m of detailData.activeMarks) {
      const bot = resolveBot(m.botId)
      if (bot) applyActiveMark(byBot, bot, m)
    }
    for (const ev of detailData.events) {
      if (ev.kind !== "done") continue
      const bot = resolveBot(ev.botId)
      if (bot) upsertDoneParticipant(byBot, bot, ev.note, ev.createdAt)
    }
    if (byBot.size === 0) return c.json({ error: "task not found" }, 404)

    const task = buildSummary({
      messageId: sourceMessage.id, channelId: sourceMessage.channelId,
      channelName: channel.name ?? null, channelType: channel.type ?? null,
      serverId: channel.serverId ?? null, parentChannelId: channel.parentChannelId ?? null,
      messageSeq: sourceMessage.seq, title: extractTitle(sourceMessage.content), createdAt: sourceMessage.createdAt,
    }, byBot)

    const sourceAuthor = authors[0] ?? { id: sourceMessage.authorId, name: "Unknown", image: null, avatarVersion: 0 }
    const replies = [...detailData.directReplies, ...detailData.threadReplies]
      .filter((r) => r.id !== sourceMessage.id)
      .map((r) => formatMessage(r, { id: r.authorId, name: r.authorName, image: r.authorImage, avatarVersion: r.authorAvatarVersion }))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
    const events = detailData.events.flatMap((ev) => {
      const bot = resolveBot(ev.botId)
      return bot ? [{ id: ev.id, botId: bot.id, botName: bot.name, botAvatar: bot.avatar, kind: ev.kind, note: ev.note, createdAt: ev.createdAt }] : []
    })

    return c.json({
      task,
      sourceMessage: formatMessage(sourceMessage, sourceAuthor),
      replies,
      events,
      canReply: Boolean(access.value.canSend !== false && !channel.archived && !detailData.threadArchived),
    }, 200)
  })
