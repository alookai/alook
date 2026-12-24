import {
  canonicalCommunityUserImage,
  messagePreviewText,
  scopeForChannel,
  stripPiiRedactionEmbeds,
  type CommunityMessageAttachment,
} from "@alook/shared"
import { queries, withD1Retry, type Database } from "@alook/shared/db"
import { Hono } from "hono"
import { requireHumanAuth } from "../../middleware/auth"
import { getDb, getPrimaryDb } from "../../services/db"
import { groupAttachments } from "../../services/member-dto"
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
}
type PeerScopeEntry = {
  serverId: string | null
  channelType: string | null
  ids: Set<string>
}
type PeerCandidate = {
  id: string
  name: string
  image?: string | null
  avatarVersion?: number | null
  isBot: boolean
  ownerUserId?: string | null
}
type PrefetchedPeerRow = {
  botId: string
  botName?: string
  botImage?: string | null
  botAvatarVersion?: number | null
  botIsBot?: boolean | number | null
  botOwnerUserId?: string | null
  botDeletedAt?: string | null
}
type UserAvatarInput = {
  id: string
  name: string
  image?: string | null
  avatarVersion?: number | null
}

function peerScopeKey(serverId: string | null, channelType: string | null): string {
  return `${serverId ?? ""}:${channelType ?? ""}`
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
  const firstLine = (content ?? "").split(/\r?\n/).map((line) => line.trim()).find(Boolean)
  return clip(firstLine, 120) ?? "Untitled task"
}

function formatAvatar(u: UserAvatarInput): string {
  return canonicalCommunityUserImage(u.id, u.image ?? null, u.avatarVersion ?? 0) ?? avatarInitial(u.name)
}

function buildBotMap(bots: ReadonlyArray<UserAvatarInput>): Map<string, BotMeta> {
  return new Map(bots.map((b) => [b.id, { id: b.id, name: b.name, avatar: formatAvatar(b) }]))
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
  const stripped = stripPiiRedactionEmbeds(arr)?.filter(
    (item) => !(item && typeof item === "object" && (item as { kind?: unknown }).kind === "bot_trigger_request"),
  )
  return stripped?.length ? stripped : undefined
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
    out.set(u.id, { id: u.id, name: u.name, avatar: formatAvatar(u) })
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

function collectPrefetchedPeers(
  target: Map<string, PeerCandidate | null>,
  rows: ReadonlyArray<PrefetchedPeerRow>,
) {
  for (const r of rows) {
    if (r.botName === undefined || target.has(r.botId)) continue
    const activeBot = (r.botIsBot === true || r.botIsBot === 1) && r.botDeletedAt == null
    target.set(
      r.botId,
      activeBot
        ? {
            id: r.botId,
            name: r.botName,
            image: r.botImage ?? null,
            avatarVersion: r.botAvatarVersion ?? 0,
            isBot: true,
            ownerUserId: r.botOwnerUserId ?? null,
          }
        : null,
    )
  }
}

// Fail-closed Hide-My-Bots gate: non-owned bots are ONLY visible when verified active AND unhidden for viewer scope.
async function resolveVisiblePeerBotsByScope(
  db: Database,
  viewerId: string,
  ownedBotMap: ReadonlyMap<string, BotMeta>,
  peerScopes: ReadonlyMap<string, PeerScopeEntry>,
  prefetched?: ReadonlyMap<string, PeerCandidate | null>,
): Promise<Map<string, Map<string, BotMeta>>> {
  const allForeignIds = [...new Set([...peerScopes.values()].flatMap((e) => [...e.ids]))]
    .filter((id) => !ownedBotMap.has(id))
  const out = new Map<string, Map<string, BotMeta>>()
  const resolveHidden = queries.communityUserProfile?.resolveHiddenBotIds
  if (allForeignIds.length === 0 || !resolveHidden) return out

  const missingIds = allForeignIds.filter((id) => !prefetched?.has(id))
  const fetchedUsers = missingIds.length > 0
    ? await withD1Retry(
        () => queries.user.getUsersByIdsInternal(db, missingIds),
        { route: "community/bots/tasks:peer-users" },
      )
    : []

  const foreignUserById = new Map<string, PeerCandidate>()
  for (const id of allForeignIds) {
    const pre = prefetched?.get(id)
    if (pre) foreignUserById.set(id, pre)
  }
  for (const u of fetchedUsers) {
    if (u.isBot === true && u.deletedAt == null) {
      foreignUserById.set(u.id, {
        id: u.id,
        name: u.name,
        image: u.image,
        avatarVersion: u.avatarVersion,
        isBot: true,
        ownerUserId: u.ownerUserId,
      })
    }
  }

  await Promise.all(
    [...peerScopes.entries()].map(async ([key, { serverId, channelType, ids }]) => {
      const candidates = [...ids]
        .map((id) => foreignUserById.get(id))
        .filter((u): u is PeerCandidate => Boolean(u))
      if (candidates.length === 0) return
      const hidden = await withD1Retry(
        () => resolveHidden(db, scopeForChannel(viewerId, { serverId, type: channelType ?? undefined }), candidates),
        { route: "community/bots/tasks:peer-mask" },
      )
      out.set(
        key,
        new Map(
          candidates
            .filter((u) => !hidden.has(u.id))
            .map((u) => [u.id, { id: u.id, name: u.name, avatar: formatAvatar(u) }]),
        ),
      )
    }),
  )
  return out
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
    const ensureBucket = (r: TaskBucketTargetRow) => {
      let b = buckets.get(r.messageId)
      if (!b) {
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
          },
          byBot: new Map(),
        }
        buckets.set(r.messageId, b)
      }
      return b
    }

    const activeIds = new Set<string>()
    for (const m of activeMarks) {
      if (botById.has(m.botId)) {
        ensureBucket(m)
        activeIds.add(m.messageId)
      }
    }
    for (const d of recentDoneEvents) {
      if (activeIds.has(d.messageId)) continue
      const bot = botById.get(d.botId)
      if (bot) upsertDoneParticipant(ensureBucket(d).byBot, bot, clip(d.note, 280), d.createdAt)
    }

    const peerScopes = new Map<string, PeerScopeEntry>()
    for (const r of [...activePeerMarks, ...activeDoneParticipants]) {
      if (botById.has(r.botId)) continue
      const b = buckets.get(r.messageId)
      if (!b) continue
      const key = peerScopeKey(b.meta.serverId, b.meta.channelType)
      const entry = peerScopes.get(key) ?? {
        serverId: b.meta.serverId,
        channelType: b.meta.channelType,
        ids: new Set(),
      }
      entry.ids.add(r.botId)
      peerScopes.set(key, entry)
    }

    const collectMarkActorIds = (
      m: { blocked: number; hold?: number; blockedBy?: string | null; holdBy?: string | null },
      target: Set<string>,
    ) => {
      const rawIds = m.blocked !== 0 ? m.blockedBy : m.hold ? m.holdBy : null
      for (const id of parseMarkBlockedBy(rawIds)) target.add(id)
    }

    const ownBlockerIds = new Set<string>()
    for (const m of activeMarks) {
      if (botById.has(m.botId)) collectMarkActorIds(m, ownBlockerIds)
    }

    const hasActorPeerMarks = activePeerMarks.some(
      (m) => (m.blocked !== 0 || Boolean(m.hold)) && !botById.has(m.botId) && buckets.has(m.messageId),
    )

    let visiblePeersByScope: Map<string, Map<string, BotMeta>>
    let blockerById: Map<string, ApiBotTaskBlocker>
    if (!hasActorPeerMarks) {
      ;[visiblePeersByScope, blockerById] = await Promise.all([
        resolveVisiblePeerBotsByScope(db, authUser.userId, botById, peerScopes),
        resolveBlockerMap(db, ownBlockerIds),
      ])
    } else {
      visiblePeersByScope = await resolveVisiblePeerBotsByScope(db, authUser.userId, botById, peerScopes)
      const blockerIdsToHydrate = new Set(ownBlockerIds)
      for (const m of activePeerMarks) {
        if (m.blocked === 0 && !m.hold) continue
        const b = buckets.get(m.messageId)
        if (!b) continue
        const isVisiblePeer =
          botById.has(m.botId)
          || visiblePeersByScope.get(peerScopeKey(b.meta.serverId, b.meta.channelType))?.has(m.botId)
        if (!isVisiblePeer) continue
        collectMarkActorIds(m, blockerIdsToHydrate)
      }
      blockerById = await resolveBlockerMap(db, blockerIdsToHydrate)
    }
    const resolveBot = (meta: TaskTargetMeta, botId: string) =>
      botById.get(botId) ?? visiblePeersByScope.get(peerScopeKey(meta.serverId, meta.channelType))?.get(botId)

    for (const m of activeMarks) {
      const bot = botById.get(m.botId)
      if (bot) applyActiveMark(ensureBucket(m).byBot, bot, m, blockerById, 280)
    }
    for (const m of activePeerMarks) {
      const b = buckets.get(m.messageId)
      const bot = b ? resolveBot(b.meta, m.botId) : undefined
      if (b && bot && !b.byBot.has(bot.id)) applyActiveMark(b.byBot, bot, m, blockerById, 280)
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
    const beforeCursor = parseBeforeCursor(c.req.query("before"))
    if (beforeCursor === null) return c.json({ error: "invalid before cursor" }, 400)
    const pageLimit = parseDetailLimit(c.req.query("limit"))
    if (pageLimit === null) return c.json({ error: "invalid limit" }, 400)
    const db = beforeCursor ? getDb(c.env.DB) : getPrimaryDb(c.env.DB)

    const { ownedBots, sourceMessage, authRow } = await withD1Retry(
      () => queries.communityBotTask.getOwnerBotTaskDetailPreflight(db, authUser.userId, messageId),
      { route: "community/bots/tasks/[messageId]:preflight" },
    )
    if (!sourceMessage || sourceMessage.deletedAt !== null || ownedBots.length === 0) {
      return c.json({ error: "task not found" }, 404)
    }

    const access = evaluateKernelMessageSurfaceAccess(authRow, authUser.userId, { computeCanSend: true })
    if (!access.ok) return c.json({ error: "task not found" }, 404)

    const botById = buildBotMap(ownedBots)
    const detailData = await withD1Retry(
      () => queries.communityBotTask.getOwnerBotTaskDetailData(db, {
        ownerUserId: authUser.userId,
        botIds: [...botById.keys()],
        messageId,
        channelId: sourceMessage.channelId,
        ...(sourceMessage.replyToId ? { sourceReplyToId: sourceMessage.replyToId } : {}),
        ...(beforeCursor ? { before: beforeCursor } : {}),
        limit: pageLimit,
      }),
      { route: "community/bots/tasks/[messageId]:hydrate" },
    )

    const doneEvents = detailData.doneEvents ?? detailData.events.filter((ev) => ev.kind === "done")
    const hasOwnedTaskEvidence =
      detailData.activeMarks.some((m) => botById.has(m.botId))
      || detailData.ownerDoneHit
      || doneEvents.some((ev) => botById.has(ev.botId))
    if (!hasOwnedTaskEvidence) {
      return c.json({ error: "task not found" }, 404)
    }

    const channel = access.value.channel
    const detailScopeKey = peerScopeKey(channel.serverId ?? null, channel.type ?? null)
    const visiblePeers = new Map<string, BotMeta>()
    const hiddenPeerBotIds = new Set<string>()
    const prefetchedPeers = new Map<string, PeerCandidate | null>()
    collectPrefetchedPeers(prefetchedPeers, detailData.activeMarks)
    collectPrefetchedPeers(prefetchedPeers, doneEvents)
    collectPrefetchedPeers(prefetchedPeers, detailData.events)

    const eventBotIds = detailData.eventBotIds ?? detailData.events.map((ev) => ev.botId)
    const allPeerIds = new Set(
      [
        ...detailData.activeMarks.map((m) => m.botId),
        ...doneEvents.map((ev) => ev.botId),
        ...eventBotIds,
      ].filter((id) => !botById.has(id)),
    )

    const resolvePeersOnce = async () => {
      if (allPeerIds.size === 0) return
      const scopes = new Map([
        [detailScopeKey, { serverId: channel.serverId ?? null, channelType: channel.type ?? null, ids: allPeerIds }],
      ])
      const resolved = (await resolveVisiblePeerBotsByScope(
        db,
        authUser.userId,
        botById,
        scopes,
        prefetchedPeers,
      )).get(detailScopeKey)
      for (const id of allPeerIds) {
        const meta = resolved?.get(id)
        if (meta) visiblePeers.set(id, meta)
        else hiddenPeerBotIds.add(id)
      }
    }
    const resolveBot = (botId: string) => botById.get(botId) ?? visiblePeers.get(botId)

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

    let currentEvents = detailData.events
    let hasMoreEvents = Boolean(detailData.hasMoreEvents)

    const collectDetailBlockerIds = (
      eventsList: ReadonlyArray<{ kind: string; rawBlockedBy?: string | null }>,
      marksList: ReadonlyArray<{ botId: string; blocked: number; hold?: number; blockedBy?: string | null; holdBy?: string | null }>,
    ) => {
      const ids = new Set<string>()
      for (const m of marksList) {
        const rawIds = m.blocked !== 0 ? m.blockedBy : m.hold ? m.holdBy : null
        for (const id of parseMarkBlockedBy(rawIds)) {
          ids.add(id)
        }
      }
      for (const ev of eventsList) {
        if (ev.kind === "blocked" || ev.kind === "hold") {
          for (const id of parseMarkBlockedBy(ev.rawBlockedBy)) {
            ids.add(id)
          }
        }
      }
      return ids
    }

    const slicePage = (resolveEventBot: (botId: string) => BotMeta | undefined = resolveBot) => {
      const visibleEvents = currentEvents.flatMap((ev) => {
        const bot = resolveEventBot(ev.botId)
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
        && (eligible.length > pageLimit || hasMoreEvents || Boolean(detailData.hasMoreThreadReplies))
      return {
        pageRawReplies: selectedAsc.flatMap((e) => (e.kind === "reply" ? [e.reply] : [])),
        pageEvents: selectedAsc.flatMap((e) => (e.kind === "event" ? [e.event] : [])),
        hasMoreOlder,
        nextBeforeCursor: hasMoreOlder && oldest ? `${oldest.createdAt}|${oldest.id}` : null,
      }
    }

    type AttachmentRows = Awaited<ReturnType<typeof queries.communityAttachment.listByMessageIds>>
    type HydratedReplyRows = Awaited<ReturnType<typeof queries.communityMessage.getMessagesByIdsInChannels>>
    const hydrateFor = (
      pageRawReplies: ReadonlyArray<(typeof allReplies)[number]>,
    ): Promise<[AttachmentRows, HydratedReplyRows]> => {
      const attachmentMessageIds = pageRawReplies.filter((r) => r.hasAttachments !== false).map((r) => r.id)
      const missingReplyIds = [
        ...new Set(
          pageRawReplies
            .map((m) => m.replyToId)
            .filter((id): id is string => Boolean(id && !replyPreviewById.has(id))),
        ),
      ]
      if (attachmentMessageIds.length === 0 && missingReplyIds.length === 0) {
        return Promise.resolve([[], []])
      }
      return withD1Retry(
        () => Promise.all([
          attachmentMessageIds.length > 0 && queries.communityAttachment?.listByMessageIds
            ? queries.communityAttachment.listByMessageIds(db, attachmentMessageIds)
            : Promise.resolve<AttachmentRows>([]),
          missingReplyIds.length > 0 && queries.communityMessage?.getMessagesByIdsInChannels
            ? queries.communityMessage.getMessagesByIdsInChannels(db, missingReplyIds, replyLookupChannels)
            : Promise.resolve<HydratedReplyRows>([]),
        ]),
        { route: "community/bots/tasks/[messageId]:hydrate-page" },
      )
    }

    // Owned-only slice is a guaranteed superset of final pageRawReplies under steady state,
    // letting peer visibility, reply hydration, and owned blocker hydration execute in 1 parallel wave.
    const ownedSlice = slicePage((botId) => botById.get(botId))
    const ownedActiveMarks = detailData.activeMarks.filter((m) => botById.has(m.botId))
    const ownedBlockerIds = collectDetailBlockerIds(ownedSlice.pageEvents, ownedActiveMarks)
    const [, [attachmentRows, hydratedReplyTargets], blockerById] = await Promise.all([
      resolvePeersOnce(),
      hydrateFor(ownedSlice.pageRawReplies),
      resolveBlockerMap(db, ownedBlockerIds),
    ])

    // Single SQL re-fetch excluding every hidden bot BEFORE LIMIT+1 so hidden bots never leak via +1 sentinels
    if (hasMoreEvents && hiddenPeerBotIds.size > 0 && queries.communityBotTask.listBotTaskEventsPage) {
      const nextPage = await withD1Retry(
        () => queries.communityBotTask.listBotTaskEventsPage(db, {
          messageId,
          ...(beforeCursor ? { before: beforeCursor } : {}),
          limit: pageLimit,
          excludeBotIds: [...hiddenPeerBotIds],
        }),
        { route: "community/bots/tasks/[messageId]:visible-events" },
      )
      currentEvents = nextPage.events
      hasMoreEvents = nextPage.hasMoreEvents
    }

    const sliced = visiblePeers.size === 0 && currentEvents === detailData.events ? ownedSlice : slicePage()
    const visibleActiveMarks = detailData.activeMarks.filter((m) => Boolean(resolveBot(m.botId)))
    const missingBlockerIds = [...collectDetailBlockerIds(sliced.pageEvents, visibleActiveMarks)]
      .filter((id) => !ownedBlockerIds.has(id))
    const ownedReplyIds = new Set(ownedSlice.pageRawReplies.map((r) => r.id))
    const extraReplies = sliced.pageRawReplies.filter((r) => !ownedReplyIds.has(r.id))
    if (missingBlockerIds.length > 0 || extraReplies.length > 0) {
      const [[extraAttRows, extraReplyTargets], extraBlockers] = await Promise.all([
        hydrateFor(extraReplies),
        resolveBlockerMap(db, missingBlockerIds),
      ])
      attachmentRows.push(...extraAttRows)
      hydratedReplyTargets.push(...extraReplyTargets)
      for (const [id, meta] of extraBlockers) blockerById.set(id, meta)
    }

    const byBot = new Map<string, ApiBotTaskParticipant>()
    for (const m of detailData.activeMarks) {
      const bot = resolveBot(m.botId)
      if (bot) applyActiveMark(byBot, bot, m, blockerById)
    }
    for (const ev of doneEvents) {
      const bot = resolveBot(ev.botId)
      if (bot) upsertDoneParticipant(byBot, bot, ev.note, ev.createdAt)
    }
    const hasOwnedParticipant = [...byBot.keys()].some((botId) => botById.has(botId))
    if (byBot.size === 0 || !hasOwnedParticipant) {
      return c.json({ error: "task not found" }, 404)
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
      },
      byBot,
    )

    const pageEvents = sliced.pageEvents.map(({ rawBlockedBy, ...ev }) => {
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

    const replies = sliced.pageRawReplies.map((r) => formatMessage(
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
    const replyChannelId = channel.type === "work_thread"
      ? null
      : channel.type === "forum"
        ? threadChannelId
        : sourceMessage.channelId
    const replyTargetArchived =
      Boolean(channel.archived) || (replyChannelId === threadChannelId && detailData.threadArchived)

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
      hasMoreOlder: sliced.hasMoreOlder,
      nextBeforeCursor: sliced.nextBeforeCursor,
    }, 200)
  })
