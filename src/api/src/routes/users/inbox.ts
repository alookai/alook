import { ATTACHMENT_DISPLAY_MODE_STICKER, COMMUNITY_INBOX_CONTEXT_HEADER, CommunityAgentAckRequestSchema, CommunityAgentInboxPullRequestSchema, createLogger, DECISION_CARD_MESSAGE_TYPE, DEFAULT_INBOX_PAGE_SIZE, MAX_INBOX_PAGE_SIZE, WS_EVENTS, type AgentAttachmentRef } from "@alook/shared"
import { queries, readOrStale, withD1Retry } from "@alook/shared/db"
import { Hono } from "hono"
import { flattenError } from "zod"
import { isAgentActor, requireCommunityActor, requireHumanAuth } from "../../middleware/auth"
import {
  hydrateAttentionResources,
  readCommunityResourceBundle,
  type ApiPrefetchedBundleMessage,
} from "../../services/attention-resources"
import { applyBotAckCursors, mergeAckCursorResults } from "../../services/bot-inbox-ack"
import { getDb, getPrimaryDb } from "../../services/db"
import { broadcastToUserSafe } from "../../services/fanout"
import { parseBoundedInt } from "../../services/member-dto"
import { getAccountReadState, parseSinceRevision } from "../../services/read-state"
import { emitWorkThreadAckReceipt } from "../../services/work-thread-system-event"
import type { AppEnv } from "../../types"
import { makeDispatchDeps, makeFanoutDeps, requireBotOrWorkThreadActor } from "../route-helpers"

const MAX_PULL = 200
const log = createLogger({ service: "api-community-inbox" })
const textEncoder = new TextEncoder()

function groupAttachmentRefsByMessageId(
  rows: ReadonlyArray<{
    id: string
    messageId: string | null
    filename: string
    contentType: string | null
    size: number | null
    displayMode?: string | null
  }>,
): Map<string, AgentAttachmentRef[]> {
  const map = new Map<string, AgentAttachmentRef[]>()
  for (const row of rows) {
    if (!row.messageId) continue
    const list = map.get(row.messageId) ?? []
    list.push({
      id: row.id,
      filename: row.filename,
      contentType: row.contentType,
      size: row.size,
      ...(row.displayMode === ATTACHMENT_DISPLAY_MODE_STICKER
        ? { displayMode: ATTACHMENT_DISPLAY_MODE_STICKER }
        : {}),
    })
    map.set(row.messageId, list)
  }
  return map
}

function parseMarkEmbeds(raw: unknown): unknown {
  if (typeof raw !== "string") return raw ?? undefined
  try {
    return JSON.parse(raw)
  } catch {
    return undefined
  }
}

export const usersInboxRoutes = new Hono<AppEnv>()
  .get("/me/attention", requireHumanAuth(), async (c) => {
    const auth = c.get("humanAuth")!
    const db = getPrimaryDb(c.env.DB)
    const limit = parseBoundedInt(
      c.req.query("limit") ?? null,
      DEFAULT_INBOX_PAGE_SIZE,
      MAX_INBOX_PAGE_SIZE,
    )
    const includeCategories = c.req.raw.headers.get(COMMUNITY_INBOX_CONTEXT_HEADER) === "1"
    const includeReadState = c.req.query("includeReadState") === "1"
    const sinceReadRevision = includeReadState ? parseSinceRevision(c.req.query("sinceReadRevision")) : undefined
    const { value, stale } = await readOrStale(
      async () => {
        if (typeof queries.communityAttention.getAccountAttentionProjectionWithChannels === "function") {
          const result = await queries.communityAttention.getAccountAttentionProjectionWithChannels(
            db,
            auth.userId,
            limit,
            ...(includeReadState ? [{ includeReadState: true as const, sinceReadRevision }] : []),
          )
          return hydrateAttentionResources(db, auth.userId, result.projection, includeCategories, result.prefetchedChannels, {
            prefetchedMessages: result.prefetchedMessages,
            preloadedViewerServerIds: result.viewerServerIds,
            readState: result.readState,
          })
        }
        const [projection, readState] = await Promise.all([
          queries.communityAttention.getAccountAttentionProjection(db, auth.userId, limit),
          includeReadState ? getAccountReadState(db, auth.userId, sinceReadRevision) : Promise.resolve(undefined),
        ])
        return hydrateAttentionResources(db, auth.userId, projection, includeCategories, undefined, { readState })
      },
      {
        resources: {
          viewerId: auth.userId,
          servers: [],
          serverMemberships: [],
          channels: [],
          memberships: [],
          profiles: [],
          messages: [],
        },
        scopes: [],
        items: [],
        limit,
        truncated: false,
        included: {
          servers: [],
          channels: [],
          dms: [],
          profiles: [],
          messages: [],
        },
      },
      { route: "community/attention" },
    )
    if (stale) return c.json({ ...value, stale: true }, 200)
    return c.json(value, 200)
  })
  .get("/me/marks", requireCommunityActor({ allowWorkThreadMachine: true }), async (c) => {
    const db = getDb(c.env.DB)
    const actor = c.get("actor")!
    const userId = actor.userId

    if (isAgentActor(actor)) {
      const anchorScope = await withD1Retry(
        () => queries.communityAgentInbox.listAccessVisibleAnchorScopeForUser(db, userId),
        { route: "community/users/me/marks:visibility" },
      )
      const rows = await withD1Retry(
        () =>
          queries.communityMessageMark.listMarksForUser(db, userId, {
            visibleAnchorChannelIds: anchorScope.anchorChannelIds,
          }),
        { route: "community/users/me/marks:list" },
      )
      if (rows.length === 0) return c.json({ marked: [] }, 200)
      const messageIds = rows.map((row) => row.message.id)
      const prefetchedChannels = new Map<
        string,
        {
          id: string
          name: string | null
          type: string | null
          serverId: string | null
          parentChannelId: string | null
          parentMessageId: string | null
        }
      >()
      for (const ch of [
        ...(anchorScope.topLevelServerChannels ?? []),
        ...(anchorScope.dmAndGroupChannels ?? []),
      ]) {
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
      const isRealDb = typeof (db as unknown as { select?: unknown })?.select === "function"
      const [marked, peers] = await withD1Retry(
        async () => {
          const attachmentsByMessageIdPromise = queries.communityAttachment
            .listByMessageIds(db, messageIds)
            .then(groupAttachmentRefsByMessageId)
          const attachmentsArg = isRealDb
            ? attachmentsByMessageIdPromise
            : await attachmentsByMessageIdPromise
          return Promise.all([
            prefetchedChannels.size > 0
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
                ),
            queries.communityMessageMark.listOtherBotMarks(db, userId, messageIds),
          ])
        },
        { route: "community/users/me/marks:hydrate" },
      )
      return c.json(
        {
          marked: marked.map((message, index) => ({
            ...message,
            following: rows[index]!.mark.following !== 0,
            note: rows[index]!.mark.note ?? null,
            updatedAt: rows[index]!.mark.updatedAt ?? null,
            otherBotMarks: peers.get(rows[index]!.message.id) ?? [],
          })),
        },
        200,
      )
    }

    const limit = parseBoundedInt(
      c.req.query("limit") ?? null,
      DEFAULT_INBOX_PAGE_SIZE,
      MAX_INBOX_PAGE_SIZE,
    )
    const isRealDb = typeof (db as unknown as { select?: unknown })?.select === "function"
    type MarkRow = Awaited<ReturnType<typeof queries.communityMessageMark.listMarksForUser>>[number]
    type MarkChannelRecord = Awaited<
      ReturnType<typeof queries.communityChannel.getChannelsByIds>
    >[number]
    type MarkServerRecord = Awaited<
      ReturnType<typeof queries.communityServer.getServersByIds>
    >[number]

    const { value: fetched, stale } = await readOrStale<{
      rows: MarkRow[]
      channels: MarkChannelRecord[]
      servers: MarkServerRecord[]
    }>(
      async () => {
        const anchorScope = await queries.communityAgentInbox.listAccessVisibleAnchorScopeForUser(
          db,
          userId,
        )
        const rows = await queries.communityMessageMark.listMarksForUser(db, userId, {
          limit,
          visibleAnchorChannelIds: anchorScope.anchorChannelIds,
        })
        const channelIds = [...new Set(rows.map((r) => r.mark.channelId))]
        const channels =
          channelIds.length > 0 ? await queries.communityChannel.getChannelsByIds(db, channelIds) : []
        const serverIds = [
          ...new Set(channels.map((ch) => ch.serverId).filter((id): id is string => Boolean(id))),
        ]
        const servers =
          !isRealDb && serverIds.length > 0
            ? await queries.communityServer.getServersByIds(db, serverIds)
            : []
        return { rows, channels, servers }
      },
      { rows: [], channels: [], servers: [] },
      { route: "community/marks" },
    )
    if (stale) {
      return c.json({ marked: [], limit, stale: true }, 200)
    }

    const { rows, channels, servers } = fetched
    const channelMap = new Map(channels.map((ch) => [ch.id, ch]))
    const includeContext = c.req.raw.headers.get(COMMUNITY_INBOX_CONTEXT_HEADER) === "1"
    const canPrefetchChannels =
      isRealDb && channels.length > 0 && channels.every((ch) => "type" in ch && "createdAt" in ch)
    const canPrefetchMessages =
      isRealDb
      && rows.length > 0
      && rows.every(
        (row) =>
          row.message
          && row.author
          && typeof row.message.channelId === "string"
          && typeof row.message.authorId === "string"
          && typeof row.message.seq === "number"
          && typeof row.author.name === "string",
      )
    const prefetchedMessages: ApiPrefetchedBundleMessage[] | undefined = canPrefetchMessages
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
      channelIds: [...new Set(rows.map((row) => row.mark.channelId))],
      messageIds: rows.map((row) => row.message.id),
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

    return c.json({ marked, limit, resources }, 200)
  })
  .get(
    "/me/inbox/snapshot",
    requireCommunityActor({ allowInactiveBot: true, allowWorkThreadMachine: true }),
    async (c) => {
      const gate = requireBotOrWorkThreadActor(c.get("actor")!)
      if (!gate.ok) return gate.response
      const actor = gate.actor
      const botUserId = actor.userId
      const isActive = actor.kind === "bot" ? actor.isActive : true

      if (!isActive) {
        return c.json({ rows: [], pendingChannels: 0, pendingMessages: 0 }, 200)
      }

      const db = getDb(c.env.DB)
      const snapshot = await withD1Retry(
        () => queries.communityAgentInbox.getInboxSnapshotForAgent(db, botUserId),
        { route: "community/users/me/inbox/snapshot:snapshot" },
      )
      const rows = await withD1Retry(
        () => queries.communityAgentInbox.toInboxRows(db, snapshot, botUserId),
        { route: "community/users/me/inbox/snapshot:rows" },
      )

      return c.json(
        {
          rows,
          pendingChannels: rows.length,
          pendingMessages: rows.reduce((n, r) => n + r.pendingCount, 0),
        },
        200,
      )
    },
  )
  .post(
    "/me/inbox/pull",
    requireCommunityActor({ allowInactiveBot: true, allowWorkThreadMachine: true }),
    async (c) => {
      const gate = requireBotOrWorkThreadActor(c.get("actor")!)
      if (!gate.ok) return gate.response
      const actor = gate.actor
      const isWorkThread = actor.kind === "work_thread_machine"
      const botUserId = actor.userId
      const isActive = actor.kind === "bot" ? actor.isActive : true

      if (!isActive) {
        return c.json({ messages: [], hasMore: false, markedCount: 0 }, 200)
      }

      const db = getPrimaryDb(c.env.DB)
      const fanoutDeps = isWorkThread ? makeFanoutDeps(c, db) : undefined
      let raw: unknown = {}
      try {
        const text = await c.req.raw.text()
        if (text) raw = JSON.parse(text)
      } catch {
        return c.json({ error: "invalid JSON body" }, 400)
      }
      const parsed = CommunityAgentInboxPullRequestSchema.safeParse(raw)
      if (!parsed.success) {
        return c.json({ error: "invalid payload", details: flattenError(parsed.error) }, 400)
      }

      const max = Math.min(parsed.data.max ?? MAX_PULL, MAX_PULL)
      const maxBytes = parsed.data.maxBytes
      const preAckCursors = parsed.data.ackCursors ?? []
      // Work threads read the owner's unread without clearing red dots until explicit --ack.
      const ackPulled = !isWorkThread && parsed.data.ackPulled === true
      const shouldReturnAckResult = isWorkThread || preAckCursors.length > 0 || ackPulled

      const preAckChangedChannelIds = isWorkThread ? new Set<string>() : undefined
      const [preAckResult, anchorScope, notificationSettings] = await Promise.all([
        preAckCursors.length > 0
          ? applyBotAckCursors(db, botUserId, preAckCursors, {
              isolateTransientErrors: true,
              callerKind: isWorkThread ? "human" : "bot",
              ...(fanoutDeps
                ? { syncOwnerReadState: { fanoutDeps, changedChannelIds: preAckChangedChannelIds } }
                : {}),
            })
          : Promise.resolve(null),
        withD1Retry(
          () => queries.communityAgentInbox.listAccessVisibleAnchorScopeForUser(db, botUserId),
          { route: "community/users/me/inbox/pull:visibility" },
        ),
        withD1Retry(
          () =>
            queries.communityNotificationEligibility.loadUserNotificationSettingLookup(db, botUserId, {
              includeServerDefaults: true,
            }),
          { route: "community/users/me/inbox/pull:notification-settings" },
        ),
      ])
      if (preAckResult) {
        await emitWorkThreadAckReceipt(
          makeDispatchDeps(c, db),
          actor,
          preAckResult.applied,
          preAckChangedChannelIds,
        )
      }
    const resolvedChannels: NonNullable<
      Parameters<typeof queries.communityAgentInbox.listUnreadMessagesForAgent>[2]["resolvedChannels"]
    > = new Map()
    const markedCountPromise = withD1Retry(
      () =>
        queries.communityMessageMark.countMarksForUser(db, botUserId, {
          visibleAnchorChannelIds: anchorScope.anchorChannelIds,
        }),
      { route: "community/users/me/inbox/pull:count-marks" },
    ).catch((err: unknown) => {
      log.warn("community_inbox_marked_count_failed", {
        botUserId,
        err: err instanceof Error ? err.message : String(err),
      })
      return 0
    })
    const [rows, markedCount] = await Promise.all([
      withD1Retry(
        () =>
          queries.communityAgentInbox.listUnreadMessagesForAgent(db, botUserId, {
            max: max + 1,
            anchorScope,
            settings: notificationSettings,
            resolvedChannels,
          }),
        { route: "community/users/me/inbox/pull:list-unread" },
      ),
      markedCountPromise,
    ])
    let hasMore = rows.length > max
    let page = hasMore ? rows.slice(0, max) : rows
    if (page.length === 0) {
      const mergedAck = shouldReturnAckResult ? mergeAckCursorResults(preAckResult) : null
      return c.json(
        {
          messages: [],
          hasMore: false,
          markedCount,
          ...(mergedAck ? { ackApplied: mergedAck.applied, ackFailed: mergedAck.failed } : {}),
        },
        200,
      )
    }

    const messageIds = page.map((r) => r.id)
    const attachmentsByMessageIdPromise = withD1Retry(
      () => queries.communityAttachment.listByMessageIds(db, messageIds),
      { route: "community/users/me/inbox/pull:attachments" },
    ).then(groupAttachmentRefsByMessageId)

    let messages = await withD1Retry(
      () =>
        queries.communityAgentInbox.toAgentMessages(
          db,
          page,
          botUserId,
          attachmentsByMessageIdPromise,
          { prefetchedChannels: resolvedChannels },
        ),
      { route: "community/users/me/inbox/pull:hydrate" },
    )
    if (maxBytes !== undefined && messages.length > 0) {
      let totalBytes = 0
      let fittedCount = 0
      for (const msg of messages) {
        const lineBytes = textEncoder.encode(JSON.stringify(msg)).byteLength + (fittedCount > 0 ? 1 : 0)
        if (totalBytes + lineBytes > maxBytes) break
        totalBytes += lineBytes
        fittedCount += 1
      }
      if (fittedCount < messages.length) {
        hasMore = true
        page = page.slice(0, fittedCount)
        messages = messages.slice(0, fittedCount)
      }
    }
    const ackCursorByChannelId = new Map<
      string,
      { channel: string; channelId: string; seq: number; id?: string; createdAt?: string }
    >()
    for (let i = 0; i < page.length && i < messages.length; i += 1) {
      const row = page[i]
      const msg = messages[i]
      if (!row?.channelId || !msg?.channel || typeof row.seq !== "number" || row.seq < 1) continue
      const existing = ackCursorByChannelId.get(row.channelId)
      if (!existing || row.seq > existing.seq) {
        ackCursorByChannelId.set(row.channelId, {
          channel: msg.channel,
          channelId: row.channelId,
          seq: row.seq,
          id: row.id,
          createdAt: row.createdAt,
        })
      }
    }
    const ackCursorEntries = [...ackCursorByChannelId.values()]
    const ackCursors = ackCursorEntries.map(({ channel, channelId, seq }) => ({
      channel,
      channelId,
      seq,
    }))
    let postAckResult: Awaited<ReturnType<typeof applyBotAckCursors>> | null = null
    if (ackPulled && ackCursorEntries.length > 0) {
      const directTargets = ackCursorEntries.filter(
        (entry): entry is Required<typeof entry> =>
          typeof entry.id === "string" && entry.id.length > 0 && typeof entry.createdAt === "string",
      )
      if (
        directTargets.length === ackCursorEntries.length
        && typeof (db as unknown as { select?: unknown })?.select === "function"
      ) {
        try {
          await withD1Retry(
            () => queries.communityReadState.bumpReadCursorsBatch(db, botUserId, directTargets),
            { route: "community/users/me/inbox/pull:ack-batch" },
          )
          postAckResult = { ok: true, applied: ackCursors, failed: [] }
        } catch {
          postAckResult = await applyBotAckCursors(db, botUserId, ackCursors, {
            isolateTransientErrors: true,
          })
        }
      } else {
        postAckResult = await applyBotAckCursors(db, botUserId, ackCursors, {
          isolateTransientErrors: true,
        })
      }
    }
    const mergedAck = shouldReturnAckResult
      ? mergeAckCursorResults(preAckResult, postAckResult)
      : null

      return c.json(
        {
          messages,
          hasMore,
          markedCount,
          ...(ackCursors.length > 0 ? { ackCursors } : {}),
          ...(mergedAck ? { ackApplied: mergedAck.applied, ackFailed: mergedAck.failed } : {}),
        },
        200,
      )
    },
  )
  .post("/me/inbox/ack", requireCommunityActor({ allowWorkThreadMachine: true }), async (c) => {
    const gate = requireBotOrWorkThreadActor(c.get("actor")!)
    if (!gate.ok) return gate.response
    const actor = gate.actor
    const isWorkThread = actor.kind === "work_thread_machine"

    const db = getPrimaryDb(c.env.DB)
    let raw: unknown
    try {
      raw = await c.req.raw.json()
    } catch {
      return c.json({ error: "invalid JSON body" }, 400)
    }
    const parsed = CommunityAgentAckRequestSchema.safeParse(raw)
    if (!parsed.success) {
      return c.json({ error: "invalid payload", details: flattenError(parsed.error) }, 400)
    }

    const changedChannelIds = isWorkThread ? new Set<string>() : undefined
    const response = await applyBotAckCursors(db, actor.userId, parsed.data.cursors, {
      callerKind: isWorkThread ? "human" : "bot",
      ...(isWorkThread
        ? { syncOwnerReadState: { fanoutDeps: makeFanoutDeps(c, db), changedChannelIds } }
        : {}),
    })
    await emitWorkThreadAckReceipt(makeDispatchDeps(c, db), actor, response.applied, changedChannelIds)
    return c.json(response, 200)
  })
  .post("/me/inbox/dms/read-all", requireHumanAuth(), async (c) => {
    const auth = c.get("humanAuth")!
    const db = getPrimaryDb(c.env.DB)
    const { count, changed, revision } = await queries.communityReadState.markAllDmsRead(
      db,
      auth.userId,
    )
    if (changed) {
      await broadcastToUserSafe(makeFanoutDeps(c, db), auth.userId, {
        type: WS_EVENTS.INBOX_CHANGED,
        revision,
        inboxChanged: true,
        reason: "read_all",
      })
    }
    return c.json({ ok: true, count, changed, revision }, 200)
  })
  .post("/me/inbox/mentions/read-all", requireHumanAuth(), async (c) => {
    const auth = c.get("humanAuth")!
    const db = getPrimaryDb(c.env.DB)
    const result = await queries.communityMention.markAllMentionsReadWithRevision(db, auth.userId)
    if (result.changed) {
      await broadcastToUserSafe(makeFanoutDeps(c, db), auth.userId, {
        type: WS_EVENTS.INBOX_CHANGED,
        reason: "mention_read_all",
        inboxChanged: true,
        revision: result.revision,
      })
    }
    return c.json({ ok: true, ...result }, 200)
  })
  .delete("/me/inbox/mentions/:id", requireHumanAuth(), async (c) => {
    const mentionId = c.req.param("id")
    if (!mentionId) return c.json({ error: "missing mention id" }, 400)
    const auth = c.get("humanAuth")!

    const db = getPrimaryDb(c.env.DB)
    const result = await queries.communityMention.dismissMentionWithRevision(
      db,
      auth.userId,
      mentionId,
    )
    if (!result.changed) return c.json({ error: "mention not found" }, 404)

    await broadcastToUserSafe(makeFanoutDeps(c, db), auth.userId, {
      type: WS_EVENTS.INBOX_CHANGED,
      reason: "mention_dismiss",
      inboxChanged: true,
      revision: result.revision,
    })
    return c.json({ ok: true, ...result }, 200)
  })
  .delete("/me/inbox/todos/:id", requireHumanAuth(), async (c) => {
    const messageId = c.req.param("id")
    if (!messageId) return c.json({ error: "missing todo message id" }, 400)
    const auth = c.get("humanAuth")!

    const db = getPrimaryDb(c.env.DB)
    const message = await queries.communityMessage.getMessage(db, messageId)
    if (
      !message
      || message.deletedAt
      || message.type !== DECISION_CARD_MESSAGE_TYPE
      || message.authorId === auth.userId
    ) {
      return c.json({ error: "question message not found" }, 404)
    }

    const readable = await queries.communityChannel.listReadableMessageChannelsForUser(
      db,
      auth.userId,
      [message.channelId],
    )
    if (readable.length === 0) {
      return c.json({ error: "question message not found" }, 404)
    }

    const result = await queries.communityInbox.dismissQuestionTodoWithRevision(
      db,
      auth.userId,
      messageId,
    )
    if (result.changed) {
      await broadcastToUserSafe(makeFanoutDeps(c, db), auth.userId, {
        type: WS_EVENTS.INBOX_CHANGED,
        reason: "todo_dismiss",
        inboxChanged: true,
        revision: result.revision,
      })
    }
    return c.json({ ok: true, ...result }, 200)
  })
  .post("/me/inbox/unreads/read-all", requireHumanAuth(), async (c) => {
    const auth = c.get("humanAuth")!
    const db = getPrimaryDb(c.env.DB)
    const visibleChannelIds = await queries.communityChannel.listVisibleChannelIdsForUser(
      db,
      auth.userId,
    )
    const { count, changed, revision } = await queries.communityReadState.markAllServerChannelsRead(
      db,
      auth.userId,
      visibleChannelIds,
    )
    if (changed) {
      await broadcastToUserSafe(makeFanoutDeps(c, db), auth.userId, {
        type: WS_EVENTS.INBOX_CHANGED,
        revision,
        inboxChanged: true,
        reason: "read_all",
      })
    }
    return c.json({ ok: true, count, changed, revision }, 200)
  })
