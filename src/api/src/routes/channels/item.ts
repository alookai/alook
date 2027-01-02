import {
  canManageServer,
  COMMUNITY_RESOURCE_CONTRACT_VERSION,
  communityReadSchemas,
  CommunityResourceWsEventSchema,
  createLogger,
  evaluateChannelCapability,
  formatAccessDeniedError,
  FORUM_ARCHIVE_TAG,
  isChannelBotDefaultPermission,
  isChannelPostingPolicy,
  isForum,
  isGroupDm,
  isNullableChannelDefaultNotificationLevel,
  isThread,
  isUniqueConstraintError,
  MAX_CHANNEL_NAME_LENGTH,
  MAX_CHANNEL_TOPIC_LENGTH,
  MAX_FORUM_TAG_LENGTH,
  MAX_THREAD_NAME_LENGTH,
  normalizeChannelBotDefaultPermission,
  PRESENCE_MEMBER_CAP,
  slugify,
  WS_EVENTS,
  type ChannelBotDefaultPermission,
  type ChannelDefaultNotificationLevel,
  type ChannelPostingPolicy,
} from "@alook/shared"
import { advanceCursor } from "@alook/shared/messaging-kernel"
import { queries, readOrStale, withD1Retry } from "@alook/shared/db"
import { Hono } from "hono"
import { apiError } from "../../middleware/api-error"
import { isAgentActor, requireCommunityActor, requireHumanAuth } from "../../middleware/auth"
import {
  readCommunityForumRows,
  readCommunityThreadsResource,
} from "../../services/conversation-entry"
import { getActorEgress } from "../../services/actor-egress"
import { pushBotEventToMachine } from "../../services/bot-push"
import { deferDisabledScheduleAlarms } from "../../services/daemon-im-audit"
import { getDb, getPrimaryDb } from "../../services/db"
import {
  broadcastReadStateRevisions,
  broadcastToUserSafe,
  fanOutDroppedBotState,
  fanOutToChannel,
  fanOutToServerMembers,
  fanOutToUsers,
} from "../../services/fanout"
import { parseGroupDmName, postGroupDmSystemMessage } from "../../services/group-dm"
import { cleanupOrEnqueueCommunityMedia } from "../../services/media-cleanup"
import { enqueueMobilePushDismissBestEffort } from "../../services/mobile-push-dismiss"
import { parseBoundedInt } from "../../services/member-dto"
import { parseForumCreatedAtCursor } from "../../services/message-window"
import {
  canCommunicateInServerChannel,
  requireChannelAccess,
  requireMessageSurfaceAccess,
} from "../../services/permissions"
import { fetchUserPresence } from "../../services/presence"
import { readArchivedForumPost } from "../../services/resolve-ref"
import type { AppEnv } from "../../types"
import {
  makeDispatchDeps,
  makeFanoutDeps,
  parseJsonBody,
  resolveChannelAccessPrimary,
  resolveChannelAccessRead,
  resolveChannelRenameTarget,
  tryGetExecutionCtx,
  writeCommunityChannelRead,
  writeCommunityContractJson,
} from "../route-helpers"

const log = createLogger({ service: "api-community-channels-item" })

function parseLastReadMessageId(body: unknown): string | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null
  if (Object.keys(body).length !== 1 || !("lastReadMessageId" in body)) return null
  if (typeof body.lastReadMessageId !== "string" || body.lastReadMessageId.length === 0) return null
  return body.lastReadMessageId
}

function parseChildActivityCursor(
  raw: string | null,
): { activityAt: string; id: string } | undefined | null {
  if (!raw) return undefined
  const separator = raw.indexOf("|")
  if (separator <= 0 || separator === raw.length - 1 || raw.indexOf("|", separator + 1) !== -1) {
    return null
  }
  return {
    activityAt: raw.slice(0, separator),
    id: raw.slice(separator + 1),
  }
}

export const channelItemRoutes = new Hono<AppEnv>()
  .get("/:id", requireHumanAuth(), async (c) => {
    const channelId = c.req.param("id")
    if (!channelId) return apiError(c, 400, "invalid_request", "missing channel id")
    const userId = c.get("humanAuth")!.userId

    const db = getDb(c.env.DB)
    const auth = await requireMessageSurfaceAccess(db, channelId, userId)
    if (!auth.ok) return c.json({ error: auth.error }, auth.status)
    const channel = auth.value.channel
    if (!channel) return apiError(c, 404, "channel_not_found", "not found")
    const [archivedPost, canCommunicateRaw, pinnedAt, dmOwnedBot] = await Promise.all([
      channel.archived ? readArchivedForumPost(db, userId, channel) : Promise.resolve(true),
      auth.value.surface === "dm"
        ? queries.communityFriendship.areFriends(db, userId, auth.value.dm.otherUserId)
        : auth.value.surface === "channel" && channel.serverId
          ? canCommunicateInServerChannel(db, channel, userId)
          : Promise.resolve(true),
      channel.type === "thread" && channel.serverId
        ? queries.communityThreadPin.getThreadPin(db, userId, channelId)
        : Promise.resolve(undefined),
      auth.value.surface === "dm" ? queries.communityBot?.getBotOwnedBy?.(db, auth.value.dm.otherUserId, userId) : null,
    ])
    const readable = !channel.archived || Boolean(archivedPost)
    const communicable = readable && (canCommunicateRaw || Boolean(dmOwnedBot))
    return writeCommunityChannelRead(
      channelId,
      pinnedAt !== undefined ? { ...channel, pinnedAt } : channel,
      {
        canRead: readable,
        canSend: communicable,
        canCreateDiscussion:
          communicable
          && !channel.parentChannelId
          && (channel.type === "text" || channel.type === "forum" || channel.type === "group_dm"
            || (channel.type === "dm" && Boolean(dmOwnedBot?.isActive))),
      },
    )
  })
  .patch("/:id", requireCommunityActor(), async (c) => {
    const actor = c.get("actor")!
    const userId = actor.userId
    const reqUrl = new URL(c.req.url)

    const db = getPrimaryDb(c.env.DB)
    const fanoutDeps = makeFanoutDeps(c, db)
    const [channelId, targetErr] = await resolveChannelRenameTarget(
      db,
      reqUrl,
      actor,
      c.req.param("id"),
    )
    if (targetErr) return targetErr

    const access = await requireChannelAccess(db, channelId, userId)
    if (!access.ok) return c.json({ error: access.error }, access.status)
    const channel = access.value.channel
    const isAdmin = canManageServer(access.value.member.role)
    const isSideThread = isThread(channel.type) && Boolean(channel.parentChannelId)
    const parentIsForum = isSideThread && isForum(access.value.anchor.type)

    if (isAgentActor(actor)) {
      if (parentIsForum) {
        return apiError(c, 400, "forum_post_cannot_rename", "forum posts cannot be renamed")
      }
      if (
        !isSideThread
        || (access.value.anchor.type !== "text" && !isGroupDm(access.value.anchor.type) && access.value.anchor.type !== "dm")
      ) {
        return apiError(c, 400, "only_side_threads_renameable", "only side threads can be renamed")
      }
      if (channel.archived || access.value.anchor.archived) {
        return apiError(c, 403, "channel_archived", "channel is archived")
      }
      if (!access.value.canWrite) {
        const msg = formatAccessDeniedError(access.value.writeBlockedReason, "This channel is read-only")
        return apiError(c, 403, "channel_read_only", msg)
      }
    } else if (!access.value.canManage) {
      return apiError(c, 403, "forbidden", "forbidden")
    }

    const isGroup = isGroupDm(channel.type)
    if (!["text", "forum", "thread", "dm", "group_dm"].includes(channel.type ?? "")) {
      return apiError(c, 404, "channel_not_found", "channel not found")
    }
    const [body, bodyErr] = await parseJsonBody<{
      name?: unknown
      topic?: string
      categoryId?: string | null
      postingPolicy?: unknown
      botDefaultPermission?: unknown
      defaultNotificationLevel?: unknown
    }>(c.req.raw)
    if (bodyErr) return bodyErr
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return apiError(c, 400, "invalid_request", "invalid request body")
    }
    if (isAgentActor(actor)) {
      const extraKeys = Object.keys(body).filter((key) => key !== "name")
      if (extraKeys.length > 0) {
        return apiError(c, 403, "bot_only_rename_side_thread", "bots may only rename side threads")
      }
      if (body.name === undefined) return apiError(c, 400, "channel_name_required", "name is required")
    }
    if (parentIsForum && body.name !== undefined) {
      return apiError(c, 400, "forum_post_cannot_rename", "forum posts cannot be renamed")
    }

    const changes: {
      name?: string | null
      topic?: string
      categoryId?: string | null
      postingPolicy?: ChannelPostingPolicy
      botDefaultPermission?: ChannelBotDefaultPermission
      defaultNotificationLevel?: ChannelDefaultNotificationLevel | null
    } = {}
    if (body.name !== undefined) {
      if (isGroup) {
        const parsedName = parseGroupDmName(body.name)
        if (!parsedName.ok) return c.json({ error: parsedName.error }, parsedName.status)
        changes.name = parsedName.value
      } else {
        if (typeof body.name !== "string") {
          return apiError(c, 400, "invalid_channel_name", "name must be a string")
        }
        const trimmed = body.name.trim()
        const maxNameLength = isThread(channel.type) ? MAX_THREAD_NAME_LENGTH : MAX_CHANNEL_NAME_LENGTH
        if (!trimmed || trimmed.length > maxNameLength) {
          return apiError(
            c, 400, "channel_name_length", `name must be 1-${maxNameLength} characters`, { max: maxNameLength },
          )
        }
        if (isThread(channel.type)) {
          changes.name = trimmed
        } else {
          const normalized = slugify(trimmed)
          if (!normalized) return apiError(c, 400, "channel_name_required", "name is required")
          changes.name = normalized
        }
      }
    }
    if (!isGroup && body.topic !== undefined) {
      if (typeof body.topic !== "string") {
        return apiError(c, 400, "invalid_channel_topic", "topic must be a string")
      }
      if (body.topic.length > MAX_CHANNEL_TOPIC_LENGTH) {
        const msg = `topic must be ≤ ${MAX_CHANNEL_TOPIC_LENGTH} characters`
        return apiError(c, 400, "channel_topic_too_long", msg, { max: MAX_CHANNEL_TOPIC_LENGTH })
      }
      changes.topic = body.topic
    }
    if (!isGroup && body.categoryId !== undefined) {
      if (!isAdmin) return apiError(c, 403, "admin_permission_required", "admin permission required")
      let targetPrivate = false
      if (body.categoryId !== null) {
        const category = await queries.communityCategory.getCategory(db, body.categoryId)
        if (!category || category.serverId !== channel.serverId) {
          return apiError(c, 404, "category_not_found", "category not found")
        }
        targetPrivate = !!category.private
      }
      const currentPrivate = access.value.isPrivate
      if (targetPrivate !== currentPrivate) {
        return apiError(
          c, 400, "channel_privacy_boundary", "Can't move a channel across a public/private boundary",
        )
      }
      changes.categoryId = body.categoryId
    }
    const canManagePolicy = () =>
      evaluateChannelCapability(
        { userId, role: access.value.member.role },
        "channel.manage_posting_policy",
        {
          isPrivate: access.value.isPrivate,
          isCreator: access.value.isCreator,
          isChannelMember: true,
          postingPolicy: channel.postingPolicy,
        },
      )
    if (body.postingPolicy !== undefined) {
      if (isGroup || isThread(channel.type) || !channel.serverId || channel.parentChannelId) {
        const msg = "postingPolicy is only supported on top-level server channels"
        return apiError(c, 400, "top_level_server_channel_only", msg)
      }
      if (!isChannelPostingPolicy(body.postingPolicy)) {
        return apiError(
          c, 400, "invalid_posting_policy", "postingPolicy must be 'everyone' or 'admins_only'",
        )
      }
      if (!canManagePolicy()) {
        return apiError(c, 403, "admin_permission_required", "admin permission required")
      }
      changes.postingPolicy = body.postingPolicy
    }
    if (body.botDefaultPermission !== undefined) {
      if (isGroup || isThread(channel.type) || !channel.serverId || channel.parentChannelId) {
        const msg = "botDefaultPermission is only supported on top-level server channels"
        return apiError(c, 400, "top_level_server_channel_only", msg)
      }
      if (!isChannelBotDefaultPermission(body.botDefaultPermission)) {
        const msg = "botDefaultPermission must be 'write', 'read', or 'none'"
        return apiError(c, 400, "invalid_channel_permission", msg)
      }
      if (!canManagePolicy()) {
        return apiError(c, 403, "admin_permission_required", "admin permission required")
      }
      changes.botDefaultPermission = body.botDefaultPermission
    }
    if (body.defaultNotificationLevel !== undefined) {
      if (
        isGroup
        || isThread(channel.type)
        || !channel.serverId
        || channel.parentChannelId
        || (channel.type !== "text" && channel.type !== "forum")
      ) {
        const msg = "defaultNotificationLevel is only supported on top-level server channels"
        return apiError(c, 400, "top_level_server_channel_only", msg)
      }
      if (!isNullableChannelDefaultNotificationLevel(body.defaultNotificationLevel)) {
        const msg = "defaultNotificationLevel must be 'all', 'mentions', 'nothing', or null"
        return apiError(c, 400, "invalid_notification_level", msg)
      }
      if (!canManagePolicy()) {
        return apiError(c, 403, "admin_permission_required", "admin permission required")
      }
      changes.defaultNotificationLevel = body.defaultNotificationLevel
    }

    if (Object.keys(changes).length === 0) {
      return apiError(c, 400, "no_changes_provided", "no changes provided")
    }

    const previousDefaultNotif = channel.defaultNotificationLevel ?? null
    const shouldAdvanceChannelDefaultNotif =
      changes.defaultNotificationLevel !== undefined
      && changes.defaultNotificationLevel !== previousDefaultNotif
      && Boolean(channel.serverId)

    const previousBotDefault = normalizeChannelBotDefaultPermission(channel.botDefaultPermission)
    const shouldTransitionBotDefault =
      changes.botDefaultPermission !== undefined
      && changes.botDefaultPermission !== previousBotDefault
      && Boolean(channel.serverId)

    let updated
    let preservedAdminBotIds: string[] = []
    let revokedReadBotIds: string[] = []
    let removedFollows: Array<{ botId: string; channelId: string; serverId: string | null }> = []
    let removedMarks: Array<{ userId: string; channelId: string; messageId: string }> = []
    try {
      if (shouldTransitionBotDefault && changes.botDefaultPermission) {
        const otherChanges = { ...changes }
        delete otherChanges.botDefaultPermission
        if (Object.keys(otherChanges).length > 0) {
          await queries.communityChannel.updateChannel(db, channelId, otherChanges)
        }
        const transition = await queries.communityChannel.transitionChannelBotDefaultPermission(db, {
          channelId,
          serverId: channel.serverId!,
          previousPermission: previousBotDefault,
          nextPermission: changes.botDefaultPermission,
          actorUserId: userId,
          isPrivate: access.value.isPrivate,
          creatorId: channel.creatorId,
        })
        updated = transition?.channel ?? null
        preservedAdminBotIds = transition?.preservedAdminBotIds ?? []
        revokedReadBotIds = transition?.revokedReadBotIds ?? []
        removedFollows = transition?.removedFollows ?? []
        removedMarks = transition?.removedMarks ?? []
      } else {
        updated = await queries.communityChannel.updateChannel(db, channelId, changes)
      }
    } catch (err) {
      if (isUniqueConstraintError(err)) {
        return apiError(c, 409, "channel_name_exists", "a channel with this name already exists")
      }
      throw err
    }
    if (!updated) return apiError(c, 404, "channel_not_found", "channel not found")

    if (shouldAdvanceChannelDefaultNotif && channel.serverId) {
      const revisions =
        await queries.communityNotificationSetting.advanceReadStateRevisionsForChannelDefaultNotificationChange(
          db,
          channel.serverId,
          channelId,
          { isPrivate: access.value.isPrivate, creatorId: channel.creatorId ?? null },
        )
      if (revisions.length > 0) {
        await broadcastReadStateRevisions(fanoutDeps, revisions)
      }
    }

    if (isGroup && changes.name !== undefined) {
      await postGroupDmSystemMessage(makeDispatchDeps(c, db), {
        channelId,
        authorId: userId,
        content: changes.name ? `Renamed the group to "${changes.name}"` : "Cleared the group name",
      })
    }

    let broadcastChanges = changes
    if (isThread(channel.type) && channel.parentChannelId) {
      if (changes.name !== undefined) {
        await fanOutToChannel(fanoutDeps, channel.parentChannelId, {
          type: WS_EVENTS.CHILD_CHANNEL_UPDATE,
          parentChannelId: channel.parentChannelId,
          channelId,
          changes: { name: changes.name },
        })
        if (!isAgentActor(actor) && access.value.anchor.type === "dm" && changes.name) {
          try {
            const dmPeer = await queries.communityDm.getDMPeer(db, channel.parentChannelId, userId)
            const ownedBot = dmPeer
              ? await queries.communityBot.getBotOwnedBy(db, dmPeer.otherUserId, userId)
              : null
            if (ownedBot?.isActive && ownedBot.machineId) {
              await pushBotEventToMachine(c.env, ownedBot.machineId, {
                type: "sidechat:renamed",
                botId: ownedBot.id,
                channelId,
                name: changes.name,
              })
            }
          } catch (err) {
            log.warn("sidechat_rename_push_lookup_failed", {
              channelId,
              err: String(err),
            })
          }
        }
      }
      const remainingChanges = { ...changes }
      delete remainingChanges.name
      if (Object.keys(remainingChanges).length === 0) return c.json(updated)
      broadcastChanges = remainingChanges
    }

    const isPrivate = access.value.isPrivate
    if (isPrivate) {
      const updateEvent = {
        type: WS_EVENTS.CHANNEL_UPDATE,
        serverId: channel.serverId,
        channelId,
        changes: broadcastChanges,
      }
      await fanOutToChannel(fanoutDeps, channelId, updateEvent)
      if (revokedReadBotIds.length > 0) {
        await fanOutToUsers(fanoutDeps, revokedReadBotIds, updateEvent)
      }
    } else if (channel.serverId) {
      await fanOutToServerMembers(fanoutDeps, channel.serverId, {
        type: WS_EVENTS.CHANNEL_UPDATE,
        serverId: channel.serverId,
        channelId,
        changes: broadcastChanges,
      })
    }
    if (preservedAdminBotIds.length > 0 && channel.serverId) {
      const [recipients, hiddenPreserved] = await Promise.all([
        isPrivate
          ? queries.communityChannel.getPrivateChannelAudienceUserIds(db, channelId)
          : queries.communityMember.listMemberUserIds(db, channel.serverId),
        getActorEgress(c, db, "").resolveHiddenByUserIds(
          { kind: "broadcast_server", serverId: channel.serverId },
          preservedAdminBotIds,
        ),
      ])
      const visiblePreserved = preservedAdminBotIds.filter((botId) => !hiddenPreserved.has(botId))
      await Promise.all(
        visiblePreserved.map((botId) => {
          const permEvent = CommunityResourceWsEventSchema.parse({
            type: WS_EVENTS.CHANNEL_PERMISSION_CHANGE,
            serverId: channel.serverId,
            channelId,
            userId: botId,
            permission: "write",
          })
          return fanOutToUsers(fanoutDeps, recipients, permEvent)
        }),
      )
    }
    if (removedFollows.length > 0 || removedMarks.length > 0) {
      void fanOutDroppedBotState(
        fanoutDeps,
        { removedFollows, removedMarks },
        new Date().toISOString(),
      )
    }

    return c.json(updated)
  })
  .delete("/:id", requireCommunityActor(), async (c) => {
    const actor = c.get("actor")!
    const [ctx, err] = await resolveChannelAccessPrimary(c, actor.userId)
    if (err) return err
    const { channelId, db, access } = ctx
    const fanoutDeps = makeFanoutDeps(c, db)
    const channel = access.channel
    const isChildThread = isThread(channel.type) && Boolean(channel.parentChannelId)
    const parentType = isChildThread
      ? await queries.communityChannel.getChannelType(db, channel.parentChannelId!)
      : null
    let dmParticipants: string[] | null = null
    let sidechatDeleteTarget: { botId: string; machineId: string } | null = null
    if (isChildThread && parentType === "dm") {
      const dmPeer = await queries.communityDm.getDMPeer(db, channel.parentChannelId!, actor.userId)
      const isBot = actor.kind === "bot"
      const ownerId = isBot ? actor.ownerUserId : actor.userId
      const botId = isBot ? actor.userId : (dmPeer?.otherUserId ?? "")
      const ownedBot = !isBot && dmPeer ? await queries.communityBot.getBotOwnedBy(db, botId, ownerId) : null
      if (!dmPeer || (isBot ? (!actor.isActive || dmPeer.otherUserId !== ownerId) : !ownedBot?.isActive)) {
        return apiError(c, 403, "forbidden", "forbidden: owner/owned active bot DM only")
      }
      if (await queries.communityFriendship.isBlocked(db, ownerId, botId)) {
        return apiError(c, 403, "blocked", "blocked")
      }
      dmParticipants = [ownerId, botId]
      if (!isBot && ownedBot?.machineId) {
        sidechatDeleteTarget = { botId, machineId: ownedBot.machineId }
      }
    } else {
      if (actor.kind === "bot") {
        return apiError(c, 403, "forbidden", "forbidden: bots cannot delete channels")
      }
      if (isChildThread && isForum(parentType)) {
        return apiError(c, 409, "forum_delete_opener_instead", "delete the forum opener message instead")
      }
      if (!access.canManage) return apiError(c, 403, "forbidden", "forbidden")
    }

    const audience = dmParticipants
      ?? (access.isPrivate
        ? await queries.communityChannel.getPrivateChannelAudienceUserIds(db, channelId)
        : null)

    const result = await queries.communityDeleteMedia.deleteChannelWithMedia(db, {
      channelId,
      serverId: channel.serverId,
    })
    if (!result.deleted) return apiError(c, 404, "channel_not_found", "channel not found")

    const execCtx = tryGetExecutionCtx(c)
    await deferDisabledScheduleAlarms(c.env, result.disabledSchedules, execCtx)
    await cleanupOrEnqueueCommunityMedia(db, c.env.COMMUNITY_MEDIA, execCtx, {
      keys: result.cleanupKeys,
      warning: { event: "channel_delete_media_cleanup_failed", fields: { channelId } },
    })

    await broadcastReadStateRevisions(fanoutDeps, result.readStateRevisions)

    const event = {
      type: WS_EVENTS.CHANNEL_DELETE,
      serverId: channel.serverId,
      channelId,
      parentChannelId: channel.parentChannelId,
    } as const
    if (audience) {
      await fanOutToUsers(fanoutDeps, audience, event)
    } else if (channel.serverId) {
      await fanOutToServerMembers(fanoutDeps, channel.serverId, event)
    }

    if (sidechatDeleteTarget) {
      await pushBotEventToMachine(c.env, sidechatDeleteTarget.machineId, {
        type: "sidechat:deleted",
        botId: sidechatDeleteTarget.botId,
        channelId,
      })
    }

    return new Response(null, { status: 204 })
  })
  .get("/:id/presence", requireHumanAuth(), async (c) => {
    const [ctx, err] = await resolveChannelAccessRead(c)
    if (err) return err
    const { channelId, userId, db, access } = ctx

    if (access.channel.type === "dm") {
      const peer = await queries.communityDm.getDMPeer(db, channelId, userId)
      if (!peer) return apiError(c, 403, "forbidden", "forbidden")
      const blocked = await queries.communityFriendship.isBlocked(db, userId, peer.otherUserId)
      if (blocked) return apiError(c, 403, "blocked", "blocked")
    }

    const { value, stale } = await readOrStale<{ userIds: string[]; truncated: boolean }>(
      async () => {
        const allUserIds = [
          ...new Set(
            await queries.communityMembersResolver.resolveChannelContentRecipientUserIds(
              db,
              channelId,
              undefined,
              access.channel,
              { forPresenceRoster: true },
            ),
          ),
        ]
        return {
          userIds: allUserIds.slice(0, PRESENCE_MEMBER_CAP),
          truncated: allUserIds.length > PRESENCE_MEMBER_CAP,
        }
      },
      { userIds: [], truncated: false },
      { route: "community/channels/presence" },
    )

    const presence = stale ? undefined : await fetchUserPresence(c.env, value.userIds, channelId)
    return c.json({
      ...(presence ?? { online: [], offline: [] }),
      truncated: value.truncated,
      limit: PRESENCE_MEMBER_CAP,
      ...(!presence ? { stale: true } : {}),
    })
  })
  .put("/:id/read", requireHumanAuth(), async (c) => {
    const channelId = c.req.param("id")
    if (!channelId) return apiError(c, 400, "invalid_request", "missing channel id")
    const userId = c.get("humanAuth")!.userId

    const db = getPrimaryDb(c.env.DB)
    const fanoutDeps = makeFanoutDeps(c, db)

    let body: unknown
    let bodyParseOk = true
    try {
      body = await c.req.raw.json()
    } catch {
      bodyParseOk = false
    }
    const lastReadMessageId = bodyParseOk ? parseLastReadMessageId(body) : null

    const canBatchReadPreflight =
      lastReadMessageId !== null
      && typeof (db as unknown as { select?: unknown })?.select === "function"

    const [auth, prefetchedMessage] = canBatchReadPreflight
      ? await Promise.all([
          withD1Retry(() => requireMessageSurfaceAccess(db, channelId, userId), {
            route: "community/channel-read:access",
          }),
          withD1Retry(() => queries.communityMessage.getMessage(db, lastReadMessageId), {
            route: "community/channel-read:message",
          }),
        ])
      : [
          await withD1Retry(() => requireMessageSurfaceAccess(db, channelId, userId), {
            route: "community/channel-read:access",
          }),
          undefined,
        ]
    if (!auth.ok) return c.json({ error: auth.error }, auth.status)
    if (lastReadMessageId === null) return apiError(c, 400, "invalid_request", "invalid read target")

    const message =
      prefetchedMessage !== undefined
        ? prefetchedMessage
        : await withD1Retry(() => queries.communityMessage.getMessage(db, lastReadMessageId), {
            route: "community/channel-read:message",
          })
    if (!message) return apiError(c, 404, "message_not_found", "message not found")
    if (message.channelId !== channelId) {
      const targetAccess = await withD1Retry(
        () => requireMessageSurfaceAccess(db, message.channelId, userId),
        { route: "community/channel-read:target-access" },
      )
      if (!targetAccess.ok) {
        return c.json(
          { error: targetAccess.status === 404 ? "message not found" : targetAccess.error },
          targetAccess.status,
        )
      }
      return apiError(c, 400, "message_not_in_channel", "message not in channel")
    }
    const target = {
      id: message.id,
      channelId: message.channelId,
      createdAt: message.createdAt,
      seq: message.seq,
    }

    const { changed, revision } = await withD1Retry(
      () =>
        advanceCursor(db, userId, channelId, target.seq, {
          actorKind: "human",
          expectedMessageId: target.id,
        }),
      { route: "community/channel-read:commit" },
    )

    if (changed) {
      void broadcastToUserSafe(fanoutDeps, userId, {
        type: WS_EVENTS.READ_STATE_ADVANCED,
        revision,
        inboxChanged: true,
      })
      const execCtx = tryGetExecutionCtx(c)
      enqueueMobilePushDismissBestEffort(
        {
          env: c.env,
          headers: c.req.raw.headers,
          ...(execCtx ? { waitUntil: (promise) => execCtx.waitUntil(promise) } : {}),
        },
        {
          viewerUserId: userId,
          targetId: channelId,
          readThroughSeq: target.seq,
        },
      )
    }

    const contract = COMMUNITY_RESOURCE_CONTRACT_VERSION
    return writeCommunityContractJson(
      communityReadSchemas(contract).readAdvance.parse({
        contractVersion: contract,
        channelId,
        changed,
        targetSeq: target.seq,
        revision,
      }),
      contract,
    )
  })
  .get("/:id/threads", requireHumanAuth(), async (c) => {
    const channelId = c.req.param("id")
    if (!channelId) return apiError(c, 400, "invalid_request", "missing channel id")
    const userId = c.get("humanAuth")!.userId
    const params = new URL(c.req.url).searchParams

    const db = getDb(c.env.DB)
    const contract = COMMUNITY_RESOURCE_CONTRACT_VERSION
    const access = await requireMessageSurfaceAccess(db, channelId, userId)
    if (!access.ok) return c.json({ error: access.error }, access.status)
    const channel = access.value.channel
    if (!channel) return apiError(c, 404, "channel_not_found", "not found")
    const isOwnedBotDm = channel.type === "dm" && access.value.surface === "dm"
      && Boolean(await queries.communityBot?.getBotOwnedBy?.(db, access.value.dm.otherUserId, userId))
    if (channel.type === "dm" && !isOwnedBotDm) {
      return writeCommunityContractJson(
        await readCommunityThreadsResource(db, userId, channel, [], undefined, undefined, contract),
        contract,
      )
    }

    const archivedParam = params.get("archived")
    const archived =
      archivedParam === "true" ? true : archivedParam === "false" ? false : undefined

    const rawTag = params.get("tag")
    const tag = rawTag?.trim().toLowerCase()
    if (rawTag !== null && !tag) return apiError(c, 400, "forum_tag_required", "tag is required")
    if (tag && tag.length > MAX_FORUM_TAG_LENGTH) {
      const msg = `tag must be ≤ ${MAX_FORUM_TAG_LENGTH} characters`
      return apiError(c, 400, "forum_tag_too_long", msg, { max: MAX_FORUM_TAG_LENGTH })
    }

    const order = params.get("order")
    if (order !== null && order !== "createdAt") {
      return apiError(c, 400, "invalid_request", "invalid order")
    }

    const includes = new Set(
      (params.get("include") ?? "")
        .split(",")
        .map((value) => value.trim())
        .filter(Boolean),
    )
    const allowedIncludes = new Set(["parentMessage", "firstMessage", "tags", "participants"])
    if ([...includes].some((value) => !allowedIncludes.has(value))) {
      return apiError(c, 400, "invalid_request", "invalid include")
    }

    let threads: Array<
      (
        | Awaited<ReturnType<typeof queries.communityChannel.listChildChannels>>[number]
        | Awaited<ReturnType<typeof queries.communityThread.listForumThreadsByCreatedAt>>[number]
      ) & { pinnedAt?: string | null }
    >
    let hasMore = false
    let nextCursor: string | undefined
    if (order === "createdAt") {
      if (!isForum(channel.type)) return apiError(c, 400, "not_a_forum", "not a forum")
      if (archived === true) {
        return apiError(c, 400, "invalid_request", "createdAt order only supports active threads")
      }
      const pageSize = parseBoundedInt(params.get("limit"), 50, 100)
      const cursor = parseForumCreatedAtCursor(params.get("cursor"), {
        parentChannelId: channelId,
        tag: tag ?? null,
      })
      if (cursor === null) return apiError(c, 400, "invalid_cursor", "invalid cursor")

      const page = await readCommunityForumRows(db, channelId, {
        userId,
        tag,
        cursor: cursor ?? undefined,
        pageSize,
        includes,
      })
      return writeCommunityContractJson(
        await readCommunityThreadsResource(
          db,
          userId,
          channel,
          page.threads,
          {
            messages: [...page.parentMessages, ...page.firstMessages],
            tags: page.tags,
            participants: page.participants,
          },
          { hasMore: page.hasMore, nextCursor: page.nextCursor ?? null },
          contract,
        ),
        contract,
      )
    } else {
      const pageSize = parseBoundedInt(params.get("limit"), 100, 200)
      const cursor = parseChildActivityCursor(params.get("cursor"))
      if (cursor === null) return apiError(c, 400, "invalid_cursor", "invalid cursor")

      const shouldReadPins = Boolean(
        channel.serverId && archived !== true && tag !== FORUM_ARCHIVE_TAG,
      )
      const maxDefaultPinned = shouldReadPins
        ? (queries.communityThreadPin.THREAD_PIN_MAX_PER_PARENT ?? 5)
        : 0
      const initialLimit = pageSize + maxDefaultPinned + 1
      const [pinnedRows, initialRawThreads] = await Promise.all([
        shouldReadPins
          ? queries.communityThreadPin.listPinnedThreadsInParent(db, userId, channelId, {
              tag: tag ?? null,
            })
          : Promise.resolve([]),
        queries.communityChannel.listChildChannels(db, channelId, {
          archived,
          type: "thread",
          limit: initialLimit,
          ...(cursor ? { cursor } : {}),
        }),
      ])
      const pinnedIds = new Set(pinnedRows.map((row) => row.id))
      let rawThreads = initialRawThreads
      if (
        pinnedIds.size > maxDefaultPinned
        && rawThreads.length === initialLimit
        && rawThreads.filter((row) => !pinnedIds.has(row.id)).length <= pageSize
      ) {
        rawThreads = await queries.communityChannel.listChildChannels(db, channelId, {
          archived,
          type: "thread",
          limit: pageSize + pinnedIds.size + 1,
          ...(cursor ? { cursor } : {}),
        })
      }
      const ordinaryAll =
        pinnedIds.size > 0 ? rawThreads.filter((row) => !pinnedIds.has(row.id)) : rawThreads
      hasMore = ordinaryAll.length > pageSize
      const ordinaryThreads = hasMore ? ordinaryAll.slice(0, pageSize) : ordinaryAll
      const last = ordinaryThreads[ordinaryThreads.length - 1]
      if (hasMore && last) {
        nextCursor = `${last.lastMessageAt ?? last.createdAt}|${last.id}`
      }
      threads = cursor ? ordinaryThreads : [...pinnedRows, ...ordinaryThreads]

      const forum = isForum(channel.type)
      const openerIds = threads
        .map((child) => child.parentMessageId)
        .filter((id): id is string => !!id)
      const needArchiveFilter = forum && openerIds.length > 0
      const needTagFilter = rawTag !== null && tag !== FORUM_ARCHIVE_TAG && openerIds.length > 0
      const [archivedOpenerList, matchingTagList] = await Promise.all([
        needArchiveFilter
          ? queries.communityMessageTag.filterMessageIdsByTag(db, openerIds, FORUM_ARCHIVE_TAG)
          : Promise.resolve([]),
        needTagFilter
          ? queries.communityMessageTag.filterMessageIdsByTag(db, openerIds, tag!)
          : Promise.resolve([]),
      ])
      const archivedOpeners = new Set(archivedOpenerList)

      if (rawTag !== null) {
        const matching = tag === FORUM_ARCHIVE_TAG ? archivedOpeners : new Set(matchingTagList)
        threads = threads.filter(
          (child) =>
            !!child.parentMessageId
            && matching.has(child.parentMessageId)
            && (tag === FORUM_ARCHIVE_TAG || !archivedOpeners.has(child.parentMessageId)),
        )
      } else if (forum) {
        threads = threads.filter(
          (child) => !child.parentMessageId || !archivedOpeners.has(child.parentMessageId),
        )
      }
    }

    const parentMessageIds = threads
      .map((thread) => thread.parentMessageId)
      .filter((id): id is string => !!id)
    const threadIds = threads.map((thread) => thread.id)
    const [parentMessages, firstMessages, tags, participants] = await Promise.all([
      includes.has("parentMessage")
        ? queries.communityMessage.getMessagesByIdsInScope(db, parentMessageIds, { channelId })
        : Promise.resolve([]),
      includes.has("firstMessage")
        ? queries.communityMessage.getFirstMessageResourcesByChannelIds(db, threadIds)
        : Promise.resolve([]),
      includes.has("tags")
        ? queries.communityMessageTag.listTagsForMessages(db, parentMessageIds)
        : Promise.resolve([]),
      includes.has("participants")
        ? queries.communityThread.listParticipantsForChannels(db, threadIds, 5)
        : Promise.resolve([]),
    ])

    return writeCommunityContractJson(
      await readCommunityThreadsResource(
        db,
        userId,
        channel,
        threads,
        { messages: [...parentMessages, ...firstMessages], tags, participants },
        { hasMore, nextCursor: nextCursor ?? null },
        contract,
      ),
      contract,
    )
  })
