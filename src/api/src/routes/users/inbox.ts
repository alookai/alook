import {
  ATTACHMENT_DISPLAY_MODE_STICKER,
  COMMUNITY_INBOX_CONTEXT_HEADER,
  CommunityAgentAckRequestSchema,
  CommunityAgentInboxPullRequestSchema,
  DECISION_CARD_MESSAGE_TYPE,
  DEFAULT_INBOX_PAGE_SIZE,
  formatHandle,
  MAX_INBOX_PAGE_SIZE,
  WS_EVENTS,
  type AgentAttachmentRef,
} from "@alook/shared"
import {
  discoverVisibleChannelIdsForUser,
  resolveAndAuthorize,
} from "@alook/shared/messaging-kernel"
import { queries, readOrStale, withD1Retry } from "@alook/shared/db"
import { Hono, type Context } from "hono"
import { flattenError } from "zod"
import { isAgentActor, requireCommunityActor, requireHumanAuth } from "../../middleware/auth"
import {
  hydrateAttentionResources,
  readCommunityResourceBundle,
} from "../../services/attention-resources"
import { applyBotAckCursors, mergeAckCursorResults } from "../../services/bot-inbox-ack"
import { getDb, getPrimaryDb } from "../../services/db"
import { broadcastToUserSafe } from "../../services/fanout"
import { parseBoundedInt } from "../../services/member-dto"
import { parseSinceRevision } from "../../services/read-state"
import { emitWorkThreadAckReceipt } from "../../services/work-thread-system-event"
import type { AppEnv } from "../../types"
import {
  buildPrefetchedBundleMessages,
  makeDispatchDeps,
  makeFanoutDeps,
  parseJsonBody,
  requireBotOrWorkThreadActor,
} from "../route-helpers"

async function broadcastInboxChangedIfNeeded(
  c: Context<AppEnv>,
  db: ReturnType<typeof getPrimaryDb>,
  userId: string,
  changed: boolean,
  revision: number,
  reason: "read_all" | "mention_read_all" | "mention_dismiss" | "todo_dismiss",
) {
  if (!changed) return
  await broadcastToUserSafe(makeFanoutDeps(c, db), userId, {
    type: WS_EVENTS.INBOX_CHANGED,
    revision,
    inboxChanged: true,
    reason,
  })
}

const MAX_PULL = 200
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
        const result = await queries.communityAttention.getAccountAttentionProjectionWithChannels(
          db,
          auth.userId,
          limit,
          ...(includeReadState ? [{ includeReadState: true as const, sinceReadRevision }] : []),
        )
        return hydrateAttentionResources(
          db,
          auth.userId,
          result.projection,
          includeCategories,
          result.prefetchedChannels,
          {
            preloadedViewerServerIds: result.viewerServerIds,
            ...(result.accessMemberships
              ? { preloadedAccessMemberships: result.accessMemberships }
              : {}),
            readState: result.readState,
          },
        )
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
      const rowActorIds = rows.map((row) => {
        const raw = row.mark?.blocked !== 0 ? row.mark?.blockedBy : row.mark?.hold !== 0 ? row.mark?.holdBy : null
        return raw && queries.communityMessageMark?.parseBlockedByIds
          ? queries.communityMessageMark.parseBlockedByIds(raw)
          : []
      })
      const uniqueBlockerIds = [...new Set(rowActorIds.flat())]
      const isRealDb = typeof (db as unknown as { select?: unknown })?.select === "function"
      const [marked, peers, blockerUsers] = await withD1Retry(
        async () => {
          const attachmentsByMessageIdPromise = queries.communityAttachment
            .listByMessageIds(db, messageIds)
            .then(groupAttachmentRefsByMessageId)
          const attachmentsArg = isRealDb
            ? attachmentsByMessageIdPromise
            : await attachmentsByMessageIdPromise
          return Promise.all([
            queries.communityAgentInbox.toAgentMessages(
              db,
              rows.map((row) => row.message),
              userId,
              attachmentsArg,
              prefetchedChannels.size > 0 ? { prefetchedChannels } : undefined,
            ),
            queries.communityMessageMark.listOtherBotMarks(db, userId, messageIds),
            uniqueBlockerIds.length > 0 && queries.user?.getUsersByIdsInternal
              ? queries.user.getUsersByIdsInternal(db, uniqueBlockerIds)
              : Promise.resolve([]),
          ])
        },
        { route: "community/users/me/marks:hydrate" },
      )
      const blockerHandleById = new Map(
        blockerUsers
          .filter((u) => u.deletedAt == null && typeof u.discriminator === "string" && u.discriminator.length > 0)
          .map((u) => [u.id, `@${formatHandle(u.name, u.discriminator)}`]),
      )
      return c.json(
        {
          marked: marked.map((message, index) => {
            const blocked = rows[index]!.mark.blocked !== 0
            const hold = !blocked && rows[index]!.mark.hold !== 0
            const actorHandles = blocked || hold
              ? rowActorIds[index]!.map((id) => blockerHandleById.get(id)).filter((h): h is string => Boolean(h))
              : []
            return {
              ...message,
              following: rows[index]!.mark.following !== 0,
              blocked,
              ...(blocked && actorHandles.length > 0 ? { blockedBy: actorHandles } : {}),
              hold,
              ...(hold && actorHandles.length > 0 ? { holdBy: actorHandles } : {}),
              note: rows[index]!.mark.note ?? null,
              updatedAt: rows[index]!.mark.updatedAt ?? null,
              otherBotMarks: peers.get(rows[index]!.message.id) ?? [],
            }
          }),
        },
        200,
      )
    }

    const limit = parseBoundedInt(
      c.req.query("limit") ?? null,
      DEFAULT_INBOX_PAGE_SIZE,
      MAX_INBOX_PAGE_SIZE,
    )
    type MarkRow = Awaited<ReturnType<typeof queries.communityMessageMark.listMarksForUser>>[number]
    type MarkChannelRecord = Awaited<
      ReturnType<typeof queries.communityChannel.getChannelsByIds>
    >[number]

    const { value: fetched, stale } = await readOrStale<{
      rows: MarkRow[]
      channels: MarkChannelRecord[]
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
        return { rows, channels }
      },
      { rows: [], channels: [] },
      { route: "community/marks" },
    )
    if (stale) {
      return c.json({ marked: [], limit, stale: true }, 200)
    }

    const { rows, channels } = fetched
    const servers: Awaited<ReturnType<typeof queries.communityServer.getServersByIds>> = []
    const channelMap = new Map(channels.map((ch) => [ch.id, ch]))
    const includeContext = c.req.raw.headers.get(COMMUNITY_INBOX_CONTEXT_HEADER) === "1"
    const canPrefetchChannels =
      channels.length > 0 && channels.every((ch) => "type" in ch && "createdAt" in ch)
    const prefetchedMessages = buildPrefetchedBundleMessages(rows)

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
      const targetChannelId = parsed.data.channelId
      const preAckCursors = parsed.data.ackCursors ?? []
      // Work threads read the owner's unread without clearing red dots until explicit --ack.
      const ackPulled = !isWorkThread && parsed.data.ackPulled === true
      const shouldReturnAckResult = isWorkThread || preAckCursors.length > 0 || ackPulled

      const preAckChangedChannelIds = isWorkThread ? new Set<string>() : undefined
      const prefetchedUsers = new Map<string, { id: string; name: string; discriminator: string }>()
      let preAckResult: Awaited<ReturnType<typeof applyBotAckCursors>> | null = null
      let markedCount = 0
      let allIds: string[] = []
      let mentionsIds: string[] = []
      let resolvedChannels = new Map<string, queries.communityAgentInbox.PrefetchedScopeChannel>()
      let prefetchedScopeRefs = new Map<string, queries.communityAgentInbox.PrefetchedScopeInfo>()

      if (targetChannelId) {
        const auth = await withD1Retry(
          () => resolveAndAuthorize(db, { kind: "channel_id", channelId: targetChannelId, accountId: botUserId }),
          { route: "community/users/me/inbox/pull:target-auth" },
        )
        if (!auth.ok) {
          return c.json({ error: auth.error }, auth.status)
        }
        const ch = auth.resolved.channel
        if (preAckCursors.length > 0) {
          preAckResult = await applyBotAckCursors(db, botUserId, preAckCursors, {
            isolateTransientErrors: true,
            callerKind: isWorkThread ? "human" : "bot",
            ...(fanoutDeps
              ? { syncOwnerReadState: { fanoutDeps, changedChannelIds: preAckChangedChannelIds } }
              : {}),
          })
          await emitWorkThreadAckReceipt(
            makeDispatchDeps(c, db),
            actor,
            preAckResult.applied,
            preAckChangedChannelIds,
          )
        }
        if (!ch.archived) {
          resolvedChannels.set(ch.id, {
            id: ch.id,
            name: ch.name,
            type: ch.type,
            serverId: ch.serverId,
            parentChannelId: ch.parentChannelId,
            parentMessageId: ch.parentMessageId,
          })
          if (auth.resolved.parentChannel) {
            const p = auth.resolved.parentChannel
            resolvedChannels.set(p.id, {
              id: p.id,
              name: p.name,
              type: p.type,
              serverId: p.serverId,
              parentChannelId: p.parentChannelId,
              parentMessageId: p.parentMessageId,
            })
          }
          const settings = await withD1Retry(
            () =>
              queries.communityNotificationEligibility.loadUserNotificationSettingLookup(
                db,
                botUserId,
                { includeServerDefaults: true },
              ),
            { route: "community/users/me/inbox/pull:target-settings" },
          )
          const level = queries.communityNotificationEligibility.resolveEffectiveNotificationLevel(
            settings,
            ch,
          )
          if (level === "all") allIds = [ch.id]
          else if (level === "mentions") mentionsIds = [ch.id]
        }
      } else {
        const [ackRes, pulled] = await Promise.all([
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
            () => queries.communityAgentInbox.discoverAgentInboxPull(db, botUserId),
            { route: "community/users/me/inbox/pull:discovery" },
          ),
        ])
        preAckResult = ackRes
        if (preAckResult) {
          await emitWorkThreadAckReceipt(
            makeDispatchDeps(c, db),
            actor,
            preAckResult.applied,
            preAckChangedChannelIds,
          )
        }
        markedCount = pulled.markedCount
        allIds = pulled.allIds
        mentionsIds = pulled.mentionsIds
        resolvedChannels = pulled.resolvedChannels
        prefetchedScopeRefs = pulled.prefetchedScopeRefs
      }
      const rows =
        allIds.length === 0 && mentionsIds.length === 0
          ? []
          : await withD1Retry(
              () =>
                queries.communityAgentInbox.listUnreadMessagesForAgent(db, botUserId, {
                  max: max + 1,
                  prefetchedAllIds: allIds,
                  prefetchedMentionsIds: mentionsIds,
                  resolvedChannels,
                  prefetchedUsers,
                }),
              { route: "community/users/me/inbox/pull:list-unread" },
            )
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
      const directByChannel = new Map<
        string,
        { id: string; channelId: string; createdAt: string; seq: number }
      >()
      const canCombineAttachAndAck =
        ackPulled
        && maxBytes === undefined
        && page.every((r) => prefetchedScopeRefs.has(r.channelId) && !r.replyToId)
      let attachmentsByMessageIdPromise: Promise<Map<string, AgentAttachmentRef[]>>
      let combinedAckAlreadyApplied = false
      if (canCombineAttachAndAck) {
        for (const r of page) {
          if (!r.channelId || typeof r.seq !== "number" || r.seq < 1) continue
          const cur = directByChannel.get(r.channelId)
          if (!cur || r.seq > cur.seq) {
            directByChannel.set(r.channelId, { id: r.id, channelId: r.channelId, createdAt: r.createdAt, seq: r.seq })
          }
        }
        const sortedAtts = await withD1Retry(
          () =>
            queries.communityAgentInbox.batchFetchAttachmentsAndAckCursors(
              db,
              botUserId,
              messageIds,
              [...directByChannel.values()],
            ),
          { route: "community/users/me/inbox/pull:attach-and-ack" },
        )
        attachmentsByMessageIdPromise = Promise.resolve(groupAttachmentRefsByMessageId(sortedAtts))
        combinedAckAlreadyApplied = true
      } else {
        attachmentsByMessageIdPromise = withD1Retry(
          () => queries.communityAttachment.listByMessageIds(db, messageIds),
          { route: "community/users/me/inbox/pull:attachments" },
        ).then(groupAttachmentRefsByMessageId)
      }

      let messages = await withD1Retry(
        () =>
          queries.communityAgentInbox.toAgentMessages(
            db,
            page,
            botUserId,
            attachmentsByMessageIdPromise,
            {
              prefetchedChannels: resolvedChannels,
              ...(prefetchedScopeRefs.size > 0 ? { prefetchedScopeRefs } : {}),
              ...(prefetchedUsers.size > 0 ? { prefetchedUsers } : {}),
            },
          ),
        { route: "community/users/me/inbox/pull:hydrate" },
      )
      if (maxBytes !== undefined && messages.length > 0) {
        let totalBytes = 0
        let fittedCount = 0
        for (const msg of messages) {
          const lineBytes =
            textEncoder.encode(JSON.stringify(msg)).byteLength + (fittedCount > 0 ? 1 : 0)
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
        if (!row?.channelId || !msg?.channel || typeof row.seq !== "number" || row.seq < 1) {
          continue
        }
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
      if (combinedAckAlreadyApplied) {
        postAckResult = { ok: true, applied: ackCursors, failed: [] }
      } else if (ackPulled && ackCursorEntries.length > 0) {
        const directTargets = ackCursorEntries.filter(
          (entry): entry is Required<typeof entry> =>
            typeof entry.id === "string"
            && entry.id.length > 0
            && typeof entry.createdAt === "string",
        )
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
    const [raw, jsonErr] = await parseJsonBody<unknown>(c.req.raw, "invalid JSON body")
    if (jsonErr) return jsonErr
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
    const result = await queries.communityReadState.markAllDmsRead(db, auth.userId)
    await broadcastInboxChangedIfNeeded(c, db, auth.userId, result.changed, result.revision, "read_all")
    return c.json({ ok: true, ...result }, 200)
  })
  .post("/me/inbox/mentions/read-all", requireHumanAuth(), async (c) => {
    const auth = c.get("humanAuth")!
    const db = getPrimaryDb(c.env.DB)
    const result = await queries.communityMention.markAllMentionsReadWithRevision(db, auth.userId)
    await broadcastInboxChangedIfNeeded(c, db, auth.userId, result.changed, result.revision, "mention_read_all")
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

    await broadcastInboxChangedIfNeeded(c, db, auth.userId, true, result.revision, "mention_dismiss")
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
    await broadcastInboxChangedIfNeeded(c, db, auth.userId, result.changed, result.revision, "todo_dismiss")
    return c.json({ ok: true, ...result }, 200)
  })
  .post("/me/inbox/unreads/read-all", requireHumanAuth(), async (c) => {
    const auth = c.get("humanAuth")!
    const db = getPrimaryDb(c.env.DB)
    const visibleChannelIds = await discoverVisibleChannelIdsForUser(db, auth.userId, {
      onlyParticipatingThreads: true,
    })
    const result = await queries.communityReadState.markAllServerChannelsRead(
      db,
      auth.userId,
      visibleChannelIds,
    )
    await broadcastInboxChangedIfNeeded(c, db, auth.userId, result.changed, result.revision, "read_all")
    return c.json({ ok: true, ...result }, 200)
  })
