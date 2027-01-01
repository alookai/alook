import {
  canonicalCommunityUserImage,
  messagePreviewCoreText,
  messagePreviewText,
  type CommunityMessageAttachment,
} from "@alook/shared"
import { queries, withD1Retry, type Database } from "@alook/shared/db"
import { Hono } from "hono"
import { apiError } from "../../middleware/api-error"
import { requireHumanAuth } from "../../middleware/auth"
import { getDb, getPrimaryDb } from "../../services/db"
import { groupAttachments } from "../../services/member-dto"
import { stripViewerHiddenEmbeds } from "../../services/message-payload"
import { avatarInitial } from "../../services/misc-domain"
import { evaluateKernelMessageSurfaceAccess } from "../../services/permissions"
import type { AppEnv } from "../../types"

const DONE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000
const MAX_OVERVIEW_TASKS = 200
const STATUS_RANK = { blocked: 0, running: 1, hold: 2, done: 3 } as const

type ApiBotTaskStatus = keyof typeof STATUS_RANK
type BotMeta = {
  id: string
  name: string
  avatar: string
}
type ApiBotTaskBlocker = {
  id: string
  name: string
  avatar: string
}
type CursorItem = {
  createdAt: string
  id: string
}
type ReplyPreview = {
  id: string
  channelId: string
  authorId: string
  authorName: string
  text: string
}
type ApiBotTaskParticipant = {
  botId: string
  botName: string
  botAvatar: string
  status: ApiBotTaskStatus
  latestNote: string | null
  blockedBy?: ApiBotTaskBlocker[]
  holdBy?: ApiBotTaskBlocker[]
  updatedAt: string
  createdAt: string
}
type TaskTargetMeta = {
  messageId: string
  channelId: string
  channelName: string | null
  channelType: string | null
  serverId: string | null
  parentChannelId: string | null
  messageSeq: number
  title: string
  createdAt: string
  author?: ApiBotTaskBlocker
}
type UserAvatarInput = {
  id: string
  name: string
  image?: string | null
  avatarVersion?: number | null
}

function isBeforeCursor(a: CursorItem, b: CursorItem): boolean {
  return a.createdAt < b.createdAt || (a.createdAt === b.createdAt && a.id < b.id)
}

function compareDescBinary(a: CursorItem, b: CursorItem): number {
  if (a.createdAt !== b.createdAt) return a.createdAt > b.createdAt ? -1 : 1
  return a.id > b.id ? -1 : a.id < b.id ? 1 : 0
}

function parseBeforeCursor(raw: string | undefined): CursorItem | null | undefined {
  if (!raw) return undefined
  const idx = raw.indexOf("|")
  if (idx <= 0 || idx === raw.length - 1) return null
  const createdAt = raw.slice(0, idx)
  const id = raw.slice(idx + 1)
  return id && Number.isFinite(Date.parse(createdAt)) ? { createdAt, id } : null
}

function parseDetailLimit(raw: string | undefined): number | null {
  const defaultLimit = queries.communityBotTask?.BOT_TASK_DETAIL_DEFAULT_LIMIT ?? 30
  const maxLimit = queries.communityBotTask?.BOT_TASK_DETAIL_MAX_LIMIT ?? 100
  if (!raw) return defaultLimit
  if (!/^[1-9]\d*$/.test(raw)) return null
  const n = Number(raw)
  return Number.isSafeInteger(n) && n >= 1 && n <= maxLimit ? n : null
}

function clip(text: string | null | undefined, max: number): string | null {
  const t = text?.trim()
  if (!t) return null
  return t.length > max ? `${t.slice(0, max - 1)}…` : t
}

function extractTitle(content: string | null | undefined): string {
  const preview = messagePreviewCoreText({ content }, { multiline: true, maxLines: 1, maxLineLength: 120 })
  return preview || "Untitled task"
}

function formatAvatar(u: UserAvatarInput): string {
  return canonicalCommunityUserImage(u.id, u.image ?? null, u.avatarVersion ?? 0) ?? avatarInitial(u.name)
}

function formatTaskActor(u: UserAvatarInput): ApiBotTaskBlocker {
  return { id: u.id, name: u.name, avatar: formatAvatar(u) }
}

function buildBotMap(bots: ReadonlyArray<UserAvatarInput>): Map<string, BotMeta> {
  return new Map(bots.map((b) => [b.id, formatTaskActor(b)]))
}

function toReplyPreview(
  m: { id: string; channelId: string; authorId: string; content: string },
  authorName: string,
): ReplyPreview {
  return {
    id: m.id,
    channelId: m.channelId,
    authorId: m.authorId,
    authorName,
    text: messagePreviewText({ content: m.content }),
  }
}

function sanitizeEmbeds(raw: unknown): unknown[] | undefined {
  let arr: unknown[] | undefined
  if (Array.isArray(raw)) {
    arr = raw
  } else if (typeof raw === "string" && raw.trim()) {
    try {
      const parsed = JSON.parse(raw)
      if (Array.isArray(parsed)) arr = parsed
    } catch {
      return undefined
    }
  }
  if (!arr?.length) return undefined
  const stripped = stripViewerHiddenEmbeds(arr, true)
  return stripped.length ? stripped : undefined
}

function formatMessage(
  m: {
    id: string
    channelId: string
    authorId: string
    content: string
    type: string
    seq: number
    replyToId: string | null
    clientNonce?: string | null
    embeds?: unknown
    createdAt: string
  },
  author: UserAvatarInput,
  viewerId: string,
  attachments?: readonly CommunityMessageAttachment[],
  replyPreviewById?: ReadonlyMap<string, ReplyPreview>,
) {
  const matchedReply = m.replyToId ? replyPreviewById?.get(m.replyToId) : undefined
  const replyTo = m.replyToId
    ? matchedReply && matchedReply.channelId === m.channelId
      ? {
          id: matchedReply.id,
          authorId: matchedReply.authorId,
          authorName: matchedReply.authorName,
          text: matchedReply.text,
        }
      : { id: m.replyToId, authorName: "Deleted user", deleted: true as const }
    : undefined
  const embeds = sanitizeEmbeds(m.embeds)
  const clientNonce =
    m.authorId === viewerId && m.clientNonce && !m.clientNonce.startsWith("srv:")
      ? m.clientNonce
      : undefined
  return {
    id: m.id,
    channelId: m.channelId,
    authorId: author.id,
    authorName: author.name,
    authorAvatar: formatAvatar(author),
    content: m.content,
    type: m.type,
    seq: m.seq,
    replyToId: m.replyToId,
    createdAt: m.createdAt,
    ...(clientNonce ? { clientNonce } : {}),
    ...(replyTo ? { replyTo } : {}),
    ...(attachments?.length ? { attachments } : {}),
    ...(embeds ? { embeds } : {}),
  }
}

function parseMarkBlockedBy(raw: string | null | undefined): string[] {
  return raw ? queries.communityMessageMark.parseBlockedByIds(raw) : []
}

// Hydrate blocker display metadata in one batched query — NEVER exposes isBot or #NNNN discriminators to Web UI.
async function resolveBlockerMap(db: Database, rawIds: Iterable<string>): Promise<Map<string, ApiBotTaskBlocker>> {
  const uniqueIds = [...new Set(rawIds)]
  const out = new Map<string, ApiBotTaskBlocker>()
  if (uniqueIds.length === 0 || !queries.user?.getUsersByIdsInternal) return out
  const users = await withD1Retry(
    () => queries.user.getUsersByIdsInternal(db, uniqueIds),
    { route: "community/bots/tasks:blockers" },
  )
  for (const u of users) {
    if (u.deletedAt != null) continue
    out.set(u.id, formatTaskActor(u))
  }
  return out
}

function hydrateBlockers(raw: string | null | undefined, blockerById: ReadonlyMap<string, ApiBotTaskBlocker>): ApiBotTaskBlocker[] {
  const ids = parseMarkBlockedBy(raw)
  const out: ApiBotTaskBlocker[] = []
  for (const id of ids) {
    const meta = blockerById.get(id)
    if (meta) out.push(meta)
  }
  return out
}

function applyActiveMark(
  byBot: Map<string, ApiBotTaskParticipant>,
  bot: BotMeta,
  m: { blocked: number; hold?: number; blockedBy?: string | null; holdBy?: string | null; note: string | null; createdAt: string; updatedAt: string | null },
  blockerById: ReadonlyMap<string, ApiBotTaskBlocker>,
  noteMax?: number,
) {
  const isBlocked = m.blocked !== 0
  const isHold = !isBlocked && Boolean(m.hold)
  const blockedBy = isBlocked ? hydrateBlockers(m.blockedBy, blockerById) : []
  const holdBy = isHold ? hydrateBlockers(m.holdBy, blockerById) : []
  byBot.set(bot.id, {
    botId: bot.id,
    botName: bot.name,
    botAvatar: bot.avatar,
    status: isBlocked ? "blocked" : isHold ? "hold" : "running",
    latestNote: noteMax ? clip(m.note, noteMax) : (m.note ?? null),
    ...(blockedBy.length > 0 ? { blockedBy } : {}),
    ...(holdBy.length > 0 ? { holdBy } : {}),
    updatedAt: m.updatedAt ?? m.createdAt,
    createdAt: m.createdAt,
  })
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
    botId: bot.id,
    botName: bot.name,
    botAvatar: bot.avatar,
    status: "done",
    latestNote: note ?? prev?.latestNote ?? null,
    updatedAt: createdAt,
    createdAt: prev?.createdAt ?? createdAt,
  })
}

function buildSummary(meta: TaskTargetMeta, byBot: Map<string, ApiBotTaskParticipant>) {
  const participants = [...byBot.values()].sort(
    (a, b) => STATUS_RANK[a.status] - STATUS_RANK[b.status] || b.updatedAt.localeCompare(a.updatedAt),
  )
  const status: ApiBotTaskStatus = participants.some((p) => p.status === "blocked")
    ? "blocked"
    : participants.some((p) => p.status === "running")
      ? "running"
      : participants.some((p) => p.status === "hold")
        ? "hold"
        : "done"
  const blockedNotes = status === "blocked"
    ? participants.filter((p) => p.status === "blocked" && p.latestNote)
    : []
  const pool = blockedNotes.length > 0 ? blockedNotes : participants.filter((p) => p.latestNote)
  const latestNote = pool.length > 0
    ? [...pool].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0]!.latestNote
    : null
  const updatedAt = participants.reduce((max, p) => (p.updatedAt > max ? p.updatedAt : max), meta.createdAt)
  const collectActors = (targetStatus: "blocked" | "hold") => {
    const out: ApiBotTaskBlocker[] = []
    if (status !== targetStatus) return out
    const seen = new Set<string>()
    for (const p of participants) {
      const list = targetStatus === "blocked" ? p.blockedBy : p.holdBy
      if (p.status !== targetStatus || !list?.length) continue
      for (const b of list) {
        if (seen.has(b.id)) continue
        seen.add(b.id)
        out.push(b)
      }
    }
    return out
  }
  const blockedBy = collectActors("blocked")
  const holdBy = collectActors("hold")
  return {
    id: meta.messageId,
    ...meta,
    status,
    latestNote,
    ...(blockedBy.length > 0 ? { blockedBy } : {}),
    ...(holdBy.length > 0 ? { holdBy } : {}),
    updatedAt,
    participants,
  }
}

type TaskBucketTargetRow = {
  messageId: string
  channelId: string
  channelName: string | null
  channelType: string | null
  serverId: string | null
  parentChannelId: string | null
  messageSeq: number
  messageContent: string
  messageCreatedAt: string
  authorId?: string | null
  authorName?: string | null
  authorImage?: string | null
  authorAvatarVersion?: number | null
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
    if (ownedBots.length === 0 || anchorScope.anchorChannelIds.length === 0) {
      return c.json({ tasks: [] }, 200)
    }

    const botById = buildBotMap(ownedBots)
    const { activeMarks, recentDoneEvents } = await withD1Retry(
      () => queries.communityBotTask.listOwnerBotTaskData(db, {
        ownerUserId: authUser.userId,
        botIds: [...botById.keys()],
        visibleAnchorChannelIds: anchorScope.anchorChannelIds,
        doneSinceIso: new Date(Date.now() - DONE_WINDOW_MS).toISOString(),
      }),
      { route: "community/bots/tasks:list" },
    )

    const eligibleActiveMarks = activeMarks.filter(
      (m) =>
        botById.has(m.botId)
        && (!m.messageAuthorIsVisibleBot
          || (m.blocked !== 0 && parseMarkBlockedBy(m.blockedBy).includes(authUser.userId))),
    )
    const blockerIds = new Set<string>()
    for (const m of eligibleActiveMarks) {
      const rawIds = m.blocked !== 0 ? m.blockedBy : m.hold ? m.holdBy : null
      for (const id of parseMarkBlockedBy(rawIds)) blockerIds.add(id)
    }
    const blockerById = await resolveBlockerMap(db, blockerIds)

    const buckets = new Map<string, { meta: TaskTargetMeta; byBot: Map<string, ApiBotTaskParticipant> }>()
    const ensureBucket = (r: TaskBucketTargetRow) => {
      let b = buckets.get(r.messageId)
      if (!b) {
        const author = r.authorId
          ? formatTaskActor({
              id: r.authorId,
              name: r.authorName ?? "Unknown",
              image: r.authorImage ?? null,
              avatarVersion: r.authorAvatarVersion ?? 0,
            })
          : undefined
        b = {
          meta: {
            messageId: r.messageId,
            channelId: r.channelId,
            channelName: r.channelName,
            channelType: r.channelType,
            serverId: r.serverId,
            parentChannelId: r.parentChannelId,
            messageSeq: r.messageSeq,
            title: extractTitle(r.messageContent),
            createdAt: r.messageCreatedAt,
            ...(author ? { author } : {}),
          },
          byBot: new Map(),
        }
        buckets.set(r.messageId, b)
      }
      return b
    }

    for (const m of eligibleActiveMarks) {
      const bot = botById.get(m.botId)
      if (bot) applyActiveMark(ensureBucket(m).byBot, bot, m, blockerById, 280)
    }
    for (const d of recentDoneEvents) {
      if (d.messageAuthorIsVisibleBot) continue
      const bot = botById.get(d.botId)
      if (bot) upsertDoneParticipant(ensureBucket(d).byBot, bot, clip(d.note, 280), d.createdAt)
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
    const beforeCursor = parseBeforeCursor(c.req.query("before"))
    if (beforeCursor === null) return apiError(c, 400, "invalid_before_cursor", "invalid before cursor")
    const pageLimit = parseDetailLimit(c.req.query("limit"))
    if (pageLimit === null) return apiError(c, 400, "invalid_limit", "invalid limit")
    const db = beforeCursor ? getDb(c.env.DB) : getPrimaryDb(c.env.DB)

    const { ownedBots, sourceMessage, authRow } = await withD1Retry(
      () => queries.communityBotTask.getOwnerBotTaskDetailPreflight(db, authUser.userId, messageId),
      { route: "community/bots/tasks/[messageId]:preflight" },
    )
    if (!sourceMessage || sourceMessage.deletedAt !== null || ownedBots.length === 0) {
      return apiError(c, 404, "task_not_found", "task not found")
    }

    const access = evaluateKernelMessageSurfaceAccess(authRow, authUser.userId, { computeCanSend: true })
    if (!access.ok) return apiError(c, 404, "task_not_found", "task not found")

    const botById = buildBotMap(ownedBots)
    const isHumanOrHiddenAuthor = !sourceMessage.authorIsVisibleBot

    const detailData = await withD1Retry(
      () => queries.communityBotTask.getOwnerBotTaskDetailData(db, {
        ownerUserId: authUser.userId,
        includeOwnerUser: sourceMessage.authorId !== authUser.userId,
        botIds: [...botById.keys()],
        messageId,
        channelId: sourceMessage.channelId,
        includeDoneEvents: isHumanOrHiddenAuthor,
        sourceReplyToId: sourceMessage.replyToId,
        ...(beforeCursor ? { before: beforeCursor } : {}),
        limit: pageLimit,
      }),
      { route: "community/bots/tasks/[messageId]:hydrate" },
    )
    const ownerUser = detailData.ownerUser ?? null

    const eligibleActiveMarks = detailData.activeMarks.filter(
      (m) =>
        botById.has(m.botId)
        && (isHumanOrHiddenAuthor || (m.blocked !== 0 && parseMarkBlockedBy(m.blockedBy).includes(authUser.userId))),
    )
    const doneEvents = isHumanOrHiddenAuthor
      ? (detailData.doneEvents ?? detailData.events.filter((ev) => ev.kind === "done"))
          .filter((ev) => botById.has(ev.botId))
      : []
    if (eligibleActiveMarks.length === 0 && doneEvents.length === 0) {
      return apiError(c, 404, "task_not_found", "task not found")
    }

    const channel = access.value.channel
    const sourceAuthor: UserAvatarInput = {
      id: sourceMessage.authorId,
      name: sourceMessage.authorName ?? "Unknown",
      image: sourceMessage.authorImage ?? null,
      avatarVersion: sourceMessage.authorAvatarVersion ?? 0,
    }
    const dedupReplies = new Map<string, (typeof detailData.directReplies)[number]>()
    for (const r of [...detailData.directReplies, ...detailData.threadReplies]) {
      if (r.id !== sourceMessage.id && !dedupReplies.has(r.id)) dedupReplies.set(r.id, r)
    }
    const allReplies = [...dedupReplies.values()]
    const replyPreviewById = new Map<string, ReplyPreview>([
      [sourceMessage.id, toReplyPreview(sourceMessage, sourceAuthor.name)],
      ...allReplies.map((r) => [r.id, toReplyPreview(r, r.authorName)] as const),
    ])
    if (detailData.sourceReplyTo) {
      replyPreviewById.set(
        detailData.sourceReplyTo.id,
        toReplyPreview(detailData.sourceReplyTo, detailData.sourceReplyTo.authorName),
      )
    }
    const threadChannelId = detailData.threadChannelId ?? null
    const replyLookupChannels =
      threadChannelId && threadChannelId !== sourceMessage.channelId
        ? [sourceMessage.channelId, threadChannelId]
        : [sourceMessage.channelId]

    const visibleEvents = detailData.events.flatMap((ev) => {
      const bot = botById.get(ev.botId)
      if (!bot) return []
      return [{
        id: ev.id,
        botId: bot.id,
        botName: bot.name,
        botAvatar: bot.avatar,
        kind: ev.kind,
        note: ev.note,
        rawBlockedBy: ev.blockedBy ?? null,
        createdAt: ev.createdAt,
      }]
    })
    const combined = [
      ...allReplies.map((reply) => ({ kind: "reply" as const, id: reply.id, createdAt: reply.createdAt, reply })),
      ...visibleEvents.map((event) => ({ kind: "event" as const, id: event.id, createdAt: event.createdAt, event })),
    ]
    const eligible = beforeCursor ? combined.filter((item) => isBeforeCursor(item, beforeCursor)) : combined
    eligible.sort(compareDescBinary)
    const selectedAsc = eligible.slice(0, pageLimit).reverse()
    const oldest = selectedAsc[0] ?? null
    const hasMoreOlder =
      Boolean(oldest)
      && (eligible.length > pageLimit || Boolean(detailData.hasMoreEvents) || Boolean(detailData.hasMoreThreadReplies))
    const nextBeforeCursor = hasMoreOlder && oldest ? `${oldest.createdAt}|${oldest.id}` : null
    const pageRawReplies = selectedAsc.flatMap((e) => (e.kind === "reply" ? [e.reply] : []))
    const slicedPageEvents = selectedAsc.flatMap((e) => (e.kind === "event" ? [e.event] : []))

    const blockerIds = new Set<string>()
    for (const m of eligibleActiveMarks) {
      const rawIds = m.blocked !== 0 ? m.blockedBy : m.hold ? m.holdBy : null
      for (const id of parseMarkBlockedBy(rawIds)) blockerIds.add(id)
    }
    for (const ev of slicedPageEvents) {
      if (ev.kind === "blocked" || ev.kind === "hold") {
        for (const id of parseMarkBlockedBy(ev.rawBlockedBy)) blockerIds.add(id)
      }
    }

    const knownBlockers = new Map<string, ApiBotTaskBlocker>()
    for (const bot of ownedBots) {
      knownBlockers.set(bot.id, formatTaskActor(bot))
    }
    if (ownerUser) {
      knownBlockers.set(ownerUser.id, formatTaskActor(ownerUser))
    } else if (sourceAuthor.id === authUser.userId) {
      knownBlockers.set(sourceAuthor.id, formatTaskActor(sourceAuthor))
    }
    const missingBlockerIds = [...blockerIds].filter((id) => !knownBlockers.has(id))

    const attachmentMessageIds = pageRawReplies.filter((r) => r.hasAttachments !== false).map((r) => r.id)
    const missingReplyIds = [
      ...new Set(
        pageRawReplies
          .map((m) => m.replyToId)
          .filter((id): id is string => Boolean(id && !replyPreviewById.has(id))),
      ),
    ]
    type AttachmentRows = Awaited<ReturnType<typeof queries.communityAttachment.listByMessageIds>>
    type HydratedReplyRows = Awaited<ReturnType<typeof queries.communityMessage.getMessagesByIdsInChannels>>
    const [[attachmentRows, hydratedReplyTargets], fetchedBlockers] = await Promise.all([
      attachmentMessageIds.length === 0 && missingReplyIds.length === 0
        ? Promise.resolve<[AttachmentRows, HydratedReplyRows]>([[], []])
        : withD1Retry(
            () => Promise.all([
              attachmentMessageIds.length > 0 && queries.communityAttachment?.listByMessageIds
                ? queries.communityAttachment.listByMessageIds(db, attachmentMessageIds)
                : Promise.resolve<AttachmentRows>([]),
              missingReplyIds.length > 0 && queries.communityMessage?.getMessagesByIdsInChannels
                ? queries.communityMessage.getMessagesByIdsInChannels(db, missingReplyIds, replyLookupChannels)
                : Promise.resolve<HydratedReplyRows>([]),
            ]),
            { route: "community/bots/tasks/[messageId]:hydrate-page" },
          ),
      resolveBlockerMap(db, missingBlockerIds),
    ])
    const blockerById = fetchedBlockers.size === 0
      ? knownBlockers
      : new Map([...knownBlockers, ...fetchedBlockers])

    const byBot = new Map<string, ApiBotTaskParticipant>()
    for (const m of eligibleActiveMarks) {
      const bot = botById.get(m.botId)
      if (bot) applyActiveMark(byBot, bot, m, blockerById)
    }
    for (const ev of doneEvents) {
      const bot = botById.get(ev.botId)
      if (bot) upsertDoneParticipant(byBot, bot, ev.note, ev.createdAt)
    }

    const task = buildSummary(
      {
        messageId: sourceMessage.id,
        channelId: sourceMessage.channelId,
        channelName: channel.name ?? null,
        channelType: channel.type ?? null,
        serverId: channel.serverId ?? null,
        parentChannelId: channel.parentChannelId ?? null,
        messageSeq: sourceMessage.seq,
        title: extractTitle(sourceMessage.content),
        createdAt: sourceMessage.createdAt,
        author: formatTaskActor(sourceAuthor),
      },
      byBot,
    )

    const pageEvents = slicedPageEvents.map(({ rawBlockedBy, ...ev }) => {
      const blockedBy = ev.kind === "blocked" ? hydrateBlockers(rawBlockedBy, blockerById) : []
      const holdBy = ev.kind === "hold" ? hydrateBlockers(rawBlockedBy, blockerById) : []
      return {
        ...ev,
        ...(blockedBy.length > 0 ? { blockedBy } : {}),
        ...(holdBy.length > 0 ? { holdBy } : {}),
      }
    })

    const attachmentsByMessage = groupAttachments([
      ...(detailData.sourceAttachments ?? []),
      ...attachmentRows,
    ])
    for (const target of hydratedReplyTargets) {
      if (target.deletedAt === null) {
        replyPreviewById.set(target.id, toReplyPreview(target, target.authorName))
      }
    }

    const replies = pageRawReplies.map((r) => formatMessage(
      r,
      {
        id: r.authorId,
        name: r.authorName,
        image: r.authorImage,
        avatarVersion: r.authorAvatarVersion,
      },
      authUser.userId,
      attachmentsByMessage[r.id],
      replyPreviewById,
    ))
    const replyChannelId = channel.type === "forum" ? threadChannelId : sourceMessage.channelId
    const isArchivedForumPostTarget =
      access.value.surface === "channel"
      && (
        (
          channel.type === "forum"
          && !channel.archived
          && replyChannelId === threadChannelId
          && Boolean(detailData.threadArchived)
        )
        || (
          channel.type === "thread"
          && Boolean(channel.archived)
          && Boolean(channel.parentMessageId)
          && access.value.parentChannel?.type === "forum"
          && !access.value.parentChannel.archived
        )
      )
    const replyTargetArchived =
      !isArchivedForumPostTarget
      && (Boolean(channel.archived) || (replyChannelId === threadChannelId && detailData.threadArchived))

    return c.json({
      task,
      sourceMessage: formatMessage(
        sourceMessage,
        sourceAuthor,
        authUser.userId,
        attachmentsByMessage[sourceMessage.id],
        replyPreviewById,
      ),
      replies,
      events: pageEvents,
      canReply: Boolean(access.value.canSend !== false && replyChannelId !== null && !replyTargetArchived),
      replyChannelId,
      threadChannelId,
      threadArchived: Boolean(detailData.threadArchived),
      hasMoreOlder,
      nextBeforeCursor,
    }, 200)
  })
