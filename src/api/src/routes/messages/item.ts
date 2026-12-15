import { ATTACHMENT_DISPLAY_MODE_STICKER, canManageServer, COMMUNITY_RESOURCE_CONTRACT_VERSION, CommunityMessageReadSchema, createLogger, WS_EVENTS, type CommunityContract } from "@alook/shared"
import { queries, type Database } from "@alook/shared/db"
import { Hono } from "hono"
import { isAgentActor, requireCommunityActor, requireHumanAuth } from "../../middleware/auth"
import { getDb, getPrimaryDb } from "../../services/db"
import {
  broadcastDeliveriesSafe,
  fanOutToChannel,
  fanOutToServerMembers,
  fanOutToUsers,
} from "../../services/fanout"
import { scheduleCommunityMediaCleanup } from "../../services/media-cleanup"
import {
  readCommunityMessageProfiles,
  readCommunityMessageResource,
  readCommunityResourceProfiles,
} from "../../services/message-payload"
import { replaceForumTagsForActor } from "../../services/message-properties"
import {
  requireChannelMember,
  requireDMAccess,
  requireMessageSurfaceAccess,
  requireServerMember,
} from "../../services/permissions"
import { resolveTargetForMember } from "../../services/resolve-ref"
import type { AppEnv } from "../../types"
import {
  makeFanoutDeps,
  parseJsonBody,
  tryGetExecutionCtx,
  writeCommunityContractJson,
} from "../route-helpers"

const REF_PLACEHOLDER_ID = "resolve"
const log = createLogger({ service: "api-community-message-route" })

async function handleHumanGet(
  db: Database,
  userId: string,
  messageId: string | undefined,
  contract: CommunityContract,
): Promise<Response> {
  if (!messageId || messageId === REF_PLACEHOLDER_ID) {
    return Response.json({ error: "missing message id" }, { status: 400 })
  }

  const message = await queries.communityMessage.getMessage(db, messageId)
  if (!message) return Response.json({ error: "message not found" }, { status: 404 })

  if (typeof (db as unknown as { select?: unknown })?.select === "function") {
    const auth = await requireMessageSurfaceAccess(db, message.channelId, userId)
    if (!auth.ok) return Response.json({ error: auth.error }, { status: auth.status })
  } else {
    const channelType = await queries.communityChannel.getChannelType(db, message.channelId)
    if (channelType === "dm") {
      const auth = await requireDMAccess(db, message.channelId, userId)
      if (!auth.ok) return Response.json({ error: auth.error }, { status: auth.status })
    } else if (channelType === "work_thread") {
      const auth = await requireMessageSurfaceAccess(db, message.channelId, userId)
      if (!auth.ok) {
        return Response.json(
          { error: auth.status === 404 ? "message not found" : auth.error },
          { status: auth.status },
        )
      }
    } else {
      const auth = await requireChannelMember(db, message.channelId, userId)
      if (!auth.ok) return Response.json({ error: auth.error }, { status: auth.status })
    }
  }

  const { prefetchedProfiles, ...payload } = await readCommunityMessageResource(
    db,
    userId,
    message,
    contract,
    {
      ...(message.authorId ? { authorProfileIds: [message.authorId] } : {}),
    },
  )
  const prefetchedById = new Map((prefetchedProfiles ?? []).map((p) => [p.id, p]))
  const profiles = await readCommunityMessageProfiles(
    db,
    [payload.message, ...payload.relatedMessages],
    prefetchedProfiles
      ? async (ids) => {
          const missing = ids.filter((id) => !prefetchedById.has(id))
          const fetched = missing.length > 0 ? await readCommunityResourceProfiles(db, missing) : []
          const byId = new Map(prefetchedById)
          for (const profile of fetched) byId.set(profile.id, profile)
          return ids
            .map((id) => byId.get(id))
            .filter((p): p is NonNullable<typeof p> => p !== undefined)
        }
      : undefined,
  )
  return writeCommunityContractJson(
    CommunityMessageReadSchema.parse({
      contractVersion: contract,
      channelId: message.channelId,
      ...payload,
      profiles,
    }),
    contract,
  )
}

async function handleBotResolve(db: Database, botUserId: string, url: URL): Promise<Response> {
  const params = url.searchParams
  const ref = params.get("ref")
  const seqRaw = params.get("seq")
  if (!ref) return Response.json({ error: "channel ref required" }, { status: 400 })
  if (seqRaw === null || !/^(0|[1-9]\d*)$/.test(seqRaw)) {
    return Response.json({ error: "valid seq required" }, { status: 400 })
  }
  const seq = Number(seqRaw)
  if (!Number.isSafeInteger(seq)) {
    return Response.json({ error: "valid seq required" }, { status: 400 })
  }
  if (seq === 0) return Response.json({ error: "seq 0 is not a real message" }, { status: 404 })

  const resolved = await resolveTargetForMember(db, botUserId, ref, {
    createDmIfMissing: false,
    createThreadIfMissing: false,
    callerKind: "bot",
  })
  if ("error" in resolved) {
    return Response.json({ error: resolved.message }, { status: resolved.error })
  }

  const scopeTarget = { channelId: resolved.channelId }
  if (typeof (db as unknown as { select?: unknown })?.select === "function") {
    const [gate, row] = await Promise.all([
      requireMessageSurfaceAccess(db, resolved.channelId, botUserId),
      queries.communityMessage.getMessageByChannelAndSeq(db, scopeTarget, seq),
    ])
    if (!gate.ok) return Response.json({ error: gate.error }, { status: gate.status })
    if (!row || row.deletedAt) {
      return Response.json({ error: `no message with seq #${seq} in ${ref}` }, { status: 404 })
    }

    const ch = gate.value.channel
    const prefetchedChannels = new Map([
      [
        ch.id,
        {
          id: ch.id,
          name: ch.name,
          type: ch.type,
          serverId: ch.serverId,
          parentChannelId: ch.parentChannelId,
          parentMessageId: ch.parentMessageId,
        },
      ],
    ])
    const [attachmentRows, message] = await Promise.all([
      queries.communityAttachment.listByMessageIds(db, [row.id]),
      queries.communityAgentInbox.toAgentMessage(db, row, botUserId, undefined, prefetchedChannels),
    ])
    if (attachmentRows.length > 0) {
      message.content.attachments = attachmentRows.map((a) => ({
        id: a.id,
        filename: a.filename,
        contentType: a.contentType,
        size: a.size,
        ...(a.displayMode === ATTACHMENT_DISPLAY_MODE_STICKER
          ? { displayMode: ATTACHMENT_DISPLAY_MODE_STICKER }
          : {}),
      }))
    }
    return Response.json({ message })
  }

  const gate =
    resolved.kind === "dm"
      ? await requireDMAccess(db, resolved.channelId, botUserId)
      : await requireChannelMember(db, resolved.channelId, botUserId)
  if (!gate.ok) return Response.json({ error: gate.error }, { status: gate.status })

  const row = await queries.communityMessage.getMessageByChannelAndSeq(db, scopeTarget, seq)
  if (!row || row.deletedAt) {
    return Response.json({ error: `no message with seq #${seq} in ${ref}` }, { status: 404 })
  }

  const attachmentRows = await queries.communityAttachment.listByMessageIds(db, [row.id])
  const attachments = attachmentRows.map((a) => ({
    id: a.id,
    filename: a.filename,
    contentType: a.contentType,
    size: a.size,
    ...(a.displayMode === ATTACHMENT_DISPLAY_MODE_STICKER
      ? { displayMode: ATTACHMENT_DISPLAY_MODE_STICKER }
      : {}),
  }))

  const message = await queries.communityAgentInbox.toAgentMessage(db, row, botUserId, attachments)
  return Response.json({ message })
}

export const messageItemRoutes = new Hono<AppEnv>()
  .get("/:id", requireCommunityActor(), async (c) => {
    const actor = c.get("actor")!
    const db = getDb(c.env.DB)

    if (isAgentActor(actor)) {
      return handleBotResolve(db, actor.userId, new URL(c.req.url))
    }
    return handleHumanGet(db, actor.userId, c.req.param("id"), COMMUNITY_RESOURCE_CONTRACT_VERSION)
  })
  .delete("/:id", requireCommunityActor(), async (c) => {
    const actor = c.get("actor")!
    if (actor.kind !== "human") return c.json({ error: "human session required" }, 401)
    const messageId = c.req.param("id")
    if (!messageId || messageId === REF_PLACEHOLDER_ID) {
      return c.json({ error: "missing message id" }, 400)
    }

    const db = getPrimaryDb(c.env.DB)
    const fanoutDeps = makeFanoutDeps(c, db)
    const message = await queries.communityMessage.getMessage(db, messageId)
    if (!message) return c.json({ error: "message not found" }, 404)

    const access = await requireMessageSurfaceAccess(db, message.channelId, actor.userId)
    if (!access.ok) {
      return c.json(
        { error: access.status === 404 ? "message not found" : access.error },
        access.status,
      )
    }

    if (access.value.surface === "channel" && access.value.channel.type === "forum") {
      const forum = access.value.channel
      const child = await queries.communityChannel.getThreadChannelByParentMessage(
        db,
        forum.id,
        messageId,
      )
      if (
        !child
        || child.type !== "thread"
        || child.parentChannelId !== forum.id
        || child.parentMessageId !== messageId
        || !forum.serverId
        || child.serverId !== forum.serverId
      ) {
        return c.json({ error: "forum opener required" }, 409)
      }

      const membership = await requireServerMember(db, forum.serverId, actor.userId)
      if (!membership.ok) return c.json({ error: membership.error }, membership.status)
      if (message.authorId !== actor.userId && !canManageServer(membership.value.role)) {
        return c.json({ error: "forbidden" }, 403)
      }

      const isPrivate = await queries.communityChannel.isChannelPrivate(db, forum.id)
      const audience = isPrivate
        ? await queries.communityChannel.getPrivateChannelAudienceUserIds(db, forum.id)
        : null

      const result = await queries.communityForumPostDelete.deleteForumPost(db, {
        openerId: messageId,
        openerSeq: message.seq,
        forumChannelId: forum.id,
        childChannelId: child.id,
      })

      if (result.deleted) {
        void broadcastDeliveriesSafe(
          fanoutDeps,
          result.readStateRevisions.map((revision) => ({
            userId: revision.userId,
            event: {
              type: WS_EVENTS.READ_STATE_ADVANCED,
              revision: revision.revision,
              inboxChanged: true,
            },
          })),
        )
        const event = {
          type: WS_EVENTS.CHANNEL_DELETE,
          serverId: forum.serverId,
          channelId: child.id,
          parentChannelId: forum.id,
          parentMessageId: messageId,
        } as const
        if (audience) {
          void fanOutToUsers(fanoutDeps, audience, event)
        } else {
          void fanOutToServerMembers(fanoutDeps, forum.serverId, event)
        }
      }

      return new Response(null, { status: 204 })
    }

    if (message.type === "system") {
      return c.json({ error: "system messages cannot be deleted" }, 409)
    }

    let allowed = message.authorId === actor.userId
    if (!allowed) {
      const author = await queries.user.getUserInternal(db, message.authorId)
      if (author?.isBot && author.ownerUserId === actor.userId) {
        allowed = true
      }
    }
    if (!allowed && access.value.surface === "channel" && access.value.channel.serverId) {
      const channel = access.value.channel
      const privacyAnchorId =
        channel.type === "thread" && channel.parentChannelId ? channel.parentChannelId : channel.id
      const [membership, isPrivate] = await Promise.all([
        requireServerMember(db, channel.serverId, actor.userId),
        queries.communityChannel.isChannelPrivate(db, privacyAnchorId),
      ])
      if (membership.ok && canManageServer(membership.value.role) && !isPrivate) {
        allowed = true
      }
    }
    if (!allowed) return c.json({ error: "forbidden" }, 403)

    if (message.deletedAt) {
      return new Response(null, { status: 204 })
    }

    const result = await queries.communityMessageDelete.softDeleteMessage(db, {
      messageId: message.id,
      channelId: message.channelId,
    })

    if (result.deleted) {
      if (result.orphanedR2Keys.length > 0 && c.env.COMMUNITY_MEDIA) {
        const executionContext = tryGetExecutionCtx(c)
        if (executionContext) {
          scheduleCommunityMediaCleanup(c.env.COMMUNITY_MEDIA, executionContext, {
            db,
            keys: result.orphanedR2Keys,
            warning: {
              event: "community_message_media_cleanup_failed",
              fields: {
                messageId: message.id,
                channelId: message.channelId,
                ...(result.deletedThreadId ? { deletedThreadId: result.deletedThreadId } : {}),
              },
            },
          })
        } else {
          log.warn("community_message_media_cleanup_context_unavailable", {
            messageId: message.id,
            channelId: message.channelId,
            keyCount: result.orphanedR2Keys.length,
          })
          await queries.reliability
            .enqueuePendingMediaCleanupKeys(db, result.orphanedR2Keys, {
              lastError: "context_unavailable",
            })
            .catch(() => undefined)
        }
      }
      if (result.readStateRevisions.length > 0) {
        void broadcastDeliveriesSafe(
          fanoutDeps,
          result.readStateRevisions.map((revision) => ({
            userId: revision.userId,
            event: {
              type: WS_EVENTS.READ_STATE_ADVANCED,
              revision: revision.revision,
              inboxChanged: true,
            },
          })),
        )
      }
      const serverId = access.value.surface === "channel" ? access.value.channel.serverId : null
      const parentChannelId =
        access.value.surface === "channel" ? access.value.channel.parentChannelId : null
      void fanOutToChannel(fanoutDeps, message.channelId, {
        type: WS_EVENTS.MESSAGE_DELETE,
        channelId: message.channelId,
        serverId,
        ...(parentChannelId ? { parentChannelId } : {}),
        messageId: message.id,
        seq: message.seq,
        deletedAt: result.deletedAt ?? new Date().toISOString(),
        lastMessageAt: result.lastMessageAt,
        wasPinned: result.wasPinned,
      })
      if (result.deletedThreadId) {
        void fanOutToChannel(fanoutDeps, message.channelId, {
          type: WS_EVENTS.CHANNEL_DELETE,
          serverId,
          channelId: result.deletedThreadId,
          parentChannelId: message.channelId,
        })
      }
    }

    return new Response(null, { status: 204 })
  })
  .put("/:id/tags", requireHumanAuth(), async (c) => {
    const messageId = c.req.param("id")
    if (!messageId) return c.json({ error: "missing message id" }, 400)
    const userId = c.get("humanAuth")!.userId

    const [raw, rawErr] = await parseJsonBody<unknown>(c.req.raw)
    if (rawErr) return rawErr
    const db = getPrimaryDb(c.env.DB)
    const result = await replaceForumTagsForActor(makeFanoutDeps(c, db), {
      messageId,
      userId,
      tags: raw && typeof raw === "object" ? (raw as { tags?: unknown }).tags : undefined,
    })
    if (!result.ok) return c.json({ error: result.error }, result.status)

    return c.json({ tags: result.value.tags })
  })
