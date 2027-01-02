import {
  ATTACHMENT_DISPLAY_MODE_STICKER,
  canManageServer,
  COMMUNITY_RESOURCE_CONTRACT_VERSION,
  CommunityMessageReadSchema,
  isSystemMessageType,
  scopeForChannel,
  WS_EVENTS,
  type CommunityContract,
} from "@alook/shared"
import { queries, type Database } from "@alook/shared/db"
import { Hono } from "hono"
import { apiError } from "../../middleware/api-error"
import { isAgentActor, requireCommunityActor, requireHumanAuth } from "../../middleware/auth"
import { apiErrorResponse } from "../../services/api-error"
import { deferDisabledScheduleAlarms } from "../../services/daemon-im-audit"
import { getDb, getPrimaryDb } from "../../services/db"
import {
  broadcastDeliveriesSafe,
  broadcastReadStateRevisions,
  buildBotFollowUpdateEvent,
  fanOutToChannel,
  fanOutToServerMembers,
  fanOutToUsers,
} from "../../services/fanout"
import { cleanupOrEnqueueCommunityMedia } from "../../services/media-cleanup"
import {
  readCommunityMessageProfiles,
  readCommunityMessageResource,
  readCommunityResourceProfiles,
} from "../../services/message-payload"
import {
  mutateForumTagsForActor,
  replaceForumTagsForActor,
} from "../../services/message-properties"
import {
  requireMessageSurfaceAccess,
  requireServerMember,
} from "../../services/permissions"
import { resolveMessageTarget } from "../../services/resolve-ref"
import type { AppEnv } from "../../types"
import {
  makeFanoutDeps,
  parseJsonBody,
  tryGetExecutionCtx,
  writeCommunityContractJson,
} from "../route-helpers"

const REF_PLACEHOLDER_ID = "resolve"

async function handleHumanGet(
  db: Database,
  userId: string,
  messageId: string | undefined,
  contract: CommunityContract,
): Promise<Response> {
  if (!messageId || messageId === REF_PLACEHOLDER_ID) {
    return apiErrorResponse(400, "missing_message_id", "missing message id")
  }

  const message = await queries.communityMessage.getMessage(db, messageId)
  if (!message) return apiErrorResponse(404, "message_not_found", "message not found")

  const auth = await requireMessageSurfaceAccess(db, message.channelId, userId)
  if (!auth.ok) {
    return apiErrorResponse(auth.status, auth.status === 404 ? "message_not_found" : "forbidden", auth.error)
  }
  const messageServerId = auth.value.channel?.serverId ?? null
  const messageChannelType = auth.value.channel?.type ?? null

  const profileScope = scopeForChannel(userId, {
    serverId: messageServerId,
    type: messageChannelType,
  })
  const { prefetchedProfiles, ...payload } = await readCommunityMessageResource(
    db,
    userId,
    message,
    contract,
    {
      ...(message.authorId ? { authorProfileIds: [message.authorId] } : {}),
      serverId: messageServerId,
      channelType: messageChannelType,
      profileScope,
    },
  )
  const prefetchedById = new Map((prefetchedProfiles ?? []).map((p) => [p.id, p]))
  const profiles = await readCommunityMessageProfiles(
    db,
    [payload.message, ...payload.relatedMessages],
    prefetchedProfiles
      ? async (ids) => {
          const missing = ids.filter((id) => !prefetchedById.has(id))
          const fetched =
            missing.length > 0 ? await readCommunityResourceProfiles(db, missing, profileScope) : []
          const byId = new Map(prefetchedById)
          for (const profile of fetched) byId.set(profile.id, profile)
          return ids
            .map((id) => byId.get(id))
            .filter((p): p is NonNullable<typeof p> => p !== undefined)
        }
      : profileScope,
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

async function handleBotResolve(
  db: Database,
  botUserId: string,
  url: URL,
  botOwnerId?: string,
): Promise<Response> {
  const params = url.searchParams
  const ref = params.get("ref")
  const seqRaw = params.get("seq")
  if (!ref) return apiErrorResponse(400, "channel_ref_required", "channel ref required")
  if (seqRaw === null || !/^(0|[1-9]\d*)$/.test(seqRaw)) {
    return apiErrorResponse(400, "invalid_seq", "valid seq required")
  }
  const seq = Number(seqRaw)
  if (!Number.isSafeInteger(seq)) {
    return apiErrorResponse(400, "invalid_seq", "valid seq required")
  }
  if (seq === 0) return apiErrorResponse(404, "message_not_found", "seq 0 is not a real message")

  const resolved = await resolveMessageTarget(db, botUserId, { ref }, "bot", "read")
  if (!resolved.ok) {
    return apiErrorResponse(
      resolved.status,
      resolved.status === 404 ? "channel_not_found" : resolved.status === 403 ? "forbidden" : "invalid_channel_ref",
      resolved.error,
    )
  }
  const ch = resolved.value.access.channel
  const row = await queries.communityMessage.getMessageByChannelAndSeq(db, { channelId: ch.id }, seq)
  if (!row || row.deletedAt) {
    return apiErrorResponse(404, "message_not_found", `no message with seq #${seq} in ${ref}`)
  }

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
    queries.communityAgentInbox.toAgentMessage(
      db,
      row,
      botUserId,
      undefined,
      prefetchedChannels,
      botOwnerId ? { botOwnerId } : undefined,
    ),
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

export const messageItemRoutes = new Hono<AppEnv>()
  .get("/:id", requireCommunityActor(), async (c) => {
    const actor = c.get("actor")!
    const db = getDb(c.env.DB)

    if (isAgentActor(actor)) {
      return handleBotResolve(
        db,
        actor.userId,
        new URL(c.req.url),
        actor.kind === "bot" ? actor.ownerUserId : undefined,
      )
    }
    return handleHumanGet(db, actor.userId, c.req.param("id"), COMMUNITY_RESOURCE_CONTRACT_VERSION)
  })
  .delete("/:id", requireCommunityActor(), async (c) => {
    const actor = c.get("actor")!
    if (actor.kind !== "human") return apiError(c, 401, "human_session_required", "human session required")
    const messageId = c.req.param("id")
    if (!messageId || messageId === REF_PLACEHOLDER_ID) {
      return apiError(c, 400, "missing_message_id", "missing message id")
    }

    const db = getPrimaryDb(c.env.DB)
    const fanoutDeps = makeFanoutDeps(c, db)
    const message = await queries.communityMessage.getMessage(db, messageId)
    if (!message) return apiError(c, 404, "message_not_found", "message not found")

    const access = await requireMessageSurfaceAccess(db, message.channelId, actor.userId)
    if (!access.ok) {
      return apiError(
        c,
        access.status,
        access.status === 404 ? "message_not_found" : "forbidden",
        access.status === 404 ? "message not found" : access.error,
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
        return apiError(c, 409, "forum_opener_required", "forum opener required")
      }

      const membership = await requireServerMember(db, forum.serverId, actor.userId)
      if (!membership.ok) {
        return apiError(
          c,
          membership.status,
          membership.status === 404 ? "server_not_found" : "forbidden",
          membership.error,
        )
      }
      if (message.authorId !== actor.userId && !canManageServer(membership.value.role)) {
        return apiError(c, 403, "message_delete_forbidden", "forbidden")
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
        serverId: forum.serverId,
      })

      if (result.deleted) {
        await deferDisabledScheduleAlarms(c.env, result.disabledSchedules, tryGetExecutionCtx(c))
        void broadcastReadStateRevisions(fanoutDeps, result.readStateRevisions)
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

    if (isSystemMessageType(message.type)) {
      return apiError(c, 409, "system_message_delete_forbidden", "system messages cannot be deleted")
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
    if (!allowed) return apiError(c, 403, "message_delete_forbidden", "forbidden")

    if (message.deletedAt) {
      return new Response(null, { status: 204 })
    }

    const result = await queries.communityMessageDelete.softDeleteMessage(db, {
      messageId: message.id,
      channelId: message.channelId,
    })

    if (result.deleted) {
      const execCtx = tryGetExecutionCtx(c)
      await deferDisabledScheduleAlarms(c.env, result.disabledSchedules, execCtx)
      await cleanupOrEnqueueCommunityMedia(db, c.env.COMMUNITY_MEDIA, execCtx, {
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
      if (result.readStateRevisions.length > 0) {
        void broadcastReadStateRevisions(fanoutDeps, result.readStateRevisions)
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
      const unfollowedBots = result.unfollowedBots ?? []
      if (unfollowedBots.length > 0) {
        const updatedAt = result.deletedAt ?? new Date().toISOString()
        void broadcastDeliveriesSafe(
          fanoutDeps,
          unfollowedBots.map(({ botId, ownerUserId }) => ({
            userId: ownerUserId,
            event: buildBotFollowUpdateEvent({
              channelId: message.channelId,
              serverId,
              botId,
              state: "unfollowed",
              updatedAt,
            }),
          })),
        )
      }
    }

    return new Response(null, { status: 204 })
  })
  .put("/:id/tags", requireHumanAuth(), async (c) => {
    const messageId = c.req.param("id")
    if (!messageId) return apiError(c, 400, "missing_message_id", "missing message id")
    const userId = c.get("humanAuth")!.userId

    const [raw, rawErr] = await parseJsonBody<unknown>(c.req.raw)
    if (rawErr) return rawErr
    const db = getPrimaryDb(c.env.DB)
    const result = await replaceForumTagsForActor(makeFanoutDeps(c, db), {
      messageId,
      userId,
      tags: raw && typeof raw === "object" ? (raw as { tags?: unknown }).tags : undefined,
    })
    if (!result.ok) {
      return apiError(
        c,
        result.status,
        result.status === 404 ? "message_not_found" : result.status === 403 ? "forbidden" : "invalid_tags",
        result.error,
      )
    }

    return c.json({ tags: result.value.tags })
  })
  .delete("/:id/tags/:tag", requireHumanAuth(), async (c) => {
    const messageId = c.req.param("id")
    const tag = c.req.param("tag")
    if (!messageId || !tag) return apiError(c, 400, "missing_tag_params", "missing message id or tag")
    const db = getPrimaryDb(c.env.DB)
    const result = await mutateForumTagsForActor(makeFanoutDeps(c, db), {
      messageId,
      userId: c.get("humanAuth")!.userId,
      action: "remove",
      tags: [tag],
    })
    if (!result.ok) {
      return apiError(
        c,
        result.status,
        result.status === 404 ? "message_not_found" : result.status === 403 ? "forbidden" : "invalid_tags",
        result.error,
      )
    }

    return c.json({ tags: result.value.remainingTags })
  })
