import {
  canSelectServerThemePack,
  createLogger,
  isBuiltinServerThemePackId,
  isReservedServerName,
  isServerDefaultNotificationLevel,
  isServerOwner,
  isServerPolicyScope,
  isValidServerTheme,
  MAX_SERVER_DESCRIPTION_LENGTH,
  MAX_SERVER_NAME_LENGTH,
  parseNameAndTag,
  parsePartnerThemeEligibleServerIds,
  parseServerThemeConfig,
  slugify,
  WS_EVENTS,
  type ServerCapability,
  type ServerDefaultNotificationLevel,
  type ServerPolicyScope,
} from "@alook/shared"
import { discoverVisibleTopLevelChannelsForUser } from "@alook/shared/messaging-kernel"
import { queries, withD1Retry } from "@alook/shared/db"
import { Hono } from "hono"
import { apiError } from "../../middleware/api-error"
import {
  delegatedBotForbiddenResponse,
  isAgentActor,
  requireCommunityActor,
  requireHumanAuth,
} from "../../middleware/auth"
import { getActorEgress } from "../../services/actor-egress"
import { deferDisabledScheduleAlarms } from "../../services/daemon-im-audit"
import { getDb, getPrimaryDb } from "../../services/db"
import {
  broadcastReadStateRevisions,
  fanoutServerMemberRemoval,
  fanOutToServerMembers,
  fanOutToUsers,
} from "../../services/fanout"
import { withIdempotency } from "../../services/idempotency"
import { listBotServerChannels, listGlobalRecentChannelsForCli, parseCliChannelListLimit, serverIconUrl } from "../../services/list-channels"
import { isOwnedServerIconKey, scheduleCommunityMediaCleanup } from "../../services/media-cleanup"
import {
  requireServerCapabilities,
  requireServerCapability,
  requireServerMember,
} from "../../services/permissions"
import { checkRateLimit } from "../../services/rate-limit"
import { extractRequestSecurityContext, isProductionMode } from "../../services/request-security"
import { createServerForUser } from "../../services/server-domain"
import type { AppEnv } from "../../types"
import {
  makeFanoutDeps,
  parseJsonBody,
  rejectBotResponse,
  tryGetExecutionCtx,
} from "../route-helpers"

const REF_PLACEHOLDER_ID = "resolve"
const serverLog = createLogger({ service: "community/servers" })

export const serverCoreRoutes = new Hono<AppEnv>()
  .get("/channels", requireCommunityActor({ allowInactiveBot: true, allowDelegatedHuman: true }), async (c) => {
    const actor = c.get("actor")!
    if (!isAgentActor(actor)) {
      return apiError(c, 404, "not_found", "not found")
    }
    const view = c.req.query("view")
    if (view !== undefined && actor.kind === "bot" && actor.delegatedByUserId) {
      return delegatedBotForbiddenResponse()
    }
    const db = getDb(c.env.DB)
    if (view === "recent") {
      const parsedLimit = parseCliChannelListLimit(c.req.query("limit"))
      if (!parsedLimit.ok) {
        return apiError(c, 400, "invalid_request", "limit must be an integer between 1 and 100")
      }
      return c.json(await listGlobalRecentChannelsForCli(db, actor.userId, parsedLimit.value), 200)
    }
    const summary = await listBotServerChannels(db, actor.userId)
    return c.json(summary, 200)
  })
  .get("/", requireCommunityActor(), async (c) => {
    const actor = c.get("actor")!
    const db = getPrimaryDb(c.env.DB)
    if (isAgentActor(actor)) {
      const rows = await withD1Retry(
        () => queries.communityServer.listUserServers(db, actor.userId),
        { route: "community/servers:list" },
      )
      return c.json({ servers: rows.map((row) => ({ ...row, icon: serverIconUrl(row) })) }, 200)
    }

    const canPreloadSettings =
      typeof (db as unknown as { select?: unknown })?.select === "function"
      && typeof queries.communityNotificationEligibility?.loadUserNotificationSettingLookup
        === "function"
    const [rows, allVisibleTopLevelChannels, mentionSourceRows, notificationSettings] =
      await Promise.all([
        withD1Retry(() => queries.communityServer.listUserServers(db, actor.userId), {
          route: "community/servers:list",
        }),
        withD1Retry(() => discoverVisibleTopLevelChannelsForUser(db, actor.userId), {
          route: "community/servers:visible-channels",
        }),
        withD1Retry(() => queries.communityServer.listUnreadMentionSources(db, actor.userId), {
          route: "community/servers:mention-sources",
        }),
        canPreloadSettings
          ? withD1Retry(
              () =>
                queries.communityNotificationEligibility.loadUserNotificationSettingLookup(
                  db,
                  actor.userId,
                  { includeServerDefaults: true },
                ),
              { route: "community/servers:notification-settings" },
            )
          : Promise.resolve(undefined),
      ])
    const servers = rows.map((row) => ({ ...row, icon: serverIconUrl(row) }))
    const serverIdSet = new Set(rows.map((row) => row.id))
    const visibleTopLevelChannels = allVisibleTopLevelChannels.filter(
      (ch) => ch.serverId !== null && serverIdSet.has(ch.serverId),
    )
    const unreadRows = await withD1Retry(
      () =>
        queries.communityInbox.listEligibleUnreadChannels(db, actor.userId, [], {
          visibleTopLevelChannels,
          ...(notificationSettings ? { settings: notificationSettings } : {}),
        }),
      { route: "community/servers:unread" },
    )
    const unreadSourcesByServer = new Map<
      string,
      Array<{ channelId: string; lastUnreadSeq: number }>
    >()
    for (const row of unreadRows) {
      const sources = unreadSourcesByServer.get(row.serverId) ?? []
      sources.push({ channelId: row.channelId, lastUnreadSeq: row.lastUnreadSeq })
      unreadSourcesByServer.set(row.serverId, sources)
    }
    const mentionSourcesByServer = new Map<
      string,
      Array<{ channelId: string; count: number; lastSeq: number }>
    >()
    for (const row of mentionSourceRows) {
      if (!row.serverId) continue
      const sources = mentionSourcesByServer.get(row.serverId) ?? []
      sources.push({ channelId: row.channelId, count: row.count, lastSeq: row.lastSeq })
      mentionSourcesByServer.set(row.serverId, sources)
    }
    return c.json(
      {
        servers: servers.map((server) => ({
          ...server,
          unread: unreadSourcesByServer.has(server.id),
          unreadSources: unreadSourcesByServer.get(server.id) ?? [],
          mentionSources: mentionSourcesByServer.get(server.id) ?? [],
        })),
      },
      200,
    )
  })
  .post("/", requireCommunityActor(), async (c) => {
    const actor = c.get("actor")!
    const denied = rejectBotResponse(actor)
    if (denied) return denied
    const rate = await checkRateLimit(c.env, "community:serverCreate", actor.userId)
    if (!rate.allowed) {
      const secCtx = await extractRequestSecurityContext(c.req.raw, isProductionMode(c.env))
      serverLog.warn("community_rate_limited", {
        action: "server_create",
        reason: "user",
        userId: actor.userId,
        retryAfterSec: rate.retryAfterSec,
        ...secCtx,
      })
      return apiError(
        c,
        429,
        "rate_limited",
        "Too many server creation requests. Please try again later.",
        undefined,
        { "Retry-After": String(rate.retryAfterSec) },
      )
    }
    return withIdempotency(
      c.req.raw,
      {
        resolveDb: () => getPrimaryDb(c.env.DB),
        userId: actor.userId,
        routeScope: "/api/community/servers",
      },
      () => {
        const db = getPrimaryDb(c.env.DB)
        return createServerForUser(c.req.raw, {
          ...makeFanoutDeps(c, db),
          userId: actor.userId,
        })
      },
    )
  })
  .patch("/:id", requireHumanAuth(), async (c) => {
    const serverId = c.req.param("id")
    if (!serverId) return apiError(c, 400, "invalid_request", "missing server id")
    const authUser = c.get("humanAuth")!
    const db = getPrimaryDb(c.env.DB)

    const [body, bodyErr] = await parseJsonBody<{
      name?: unknown
      description?: unknown
      invitePolicy?: unknown
      privateChannelCreatePolicy?: unknown
      defaultNotificationLevel?: unknown
      theme?: unknown
    }>(c.req.raw)
    if (bodyErr) return bodyErr

    const requiredCapabilities: ServerCapability[] = []
    if (body.name !== undefined || body.description !== undefined) {
      requiredCapabilities.push("server.edit_profile")
    }
    if (
      body.invitePolicy !== undefined
      || body.privateChannelCreatePolicy !== undefined
      || body.defaultNotificationLevel !== undefined
    ) {
      requiredCapabilities.push("server.manage_permissions")
    }
    if (body.theme !== undefined) {
      requiredCapabilities.push("server.manage_theme")
    }
    if (requiredCapabilities.length === 0) {
      requiredCapabilities.push("server.edit_profile")
    }

    const auth = await requireServerCapabilities(
      db,
      serverId,
      authUser.userId,
      requiredCapabilities,
    )
    if (!auth.ok) return c.json({ error: auth.error }, auth.status)

    const changes: {
      name?: string
      description?: string
      invitePolicy?: ServerPolicyScope
      privateChannelCreatePolicy?: ServerPolicyScope
      defaultNotificationLevel?: ServerDefaultNotificationLevel
      theme?: string | null
    } = {}
    if (body.name !== undefined) {
      if (typeof body.name !== "string") {
        return apiError(c, 400, "invalid_server_name", "name must be a string")
      }
      const trimmed = body.name.trim()
      if (!trimmed || trimmed.length > MAX_SERVER_NAME_LENGTH) {
        return apiError(
          c,
          400,
          "server_name_length",
          `name must be 1-${MAX_SERVER_NAME_LENGTH} characters`,
          { max: MAX_SERVER_NAME_LENGTH },
        )
      }
      const normalized = slugify(trimmed)
      if (!normalized) return apiError(c, 400, "server_name_required", "name is required")
      if (isReservedServerName(normalized)) {
        return apiError(
          c,
          400,
          "server_name_reserved",
          `server name "${normalized}" is reserved`,
          { name: normalized },
        )
      }
      changes.name = normalized
    }
    if (body.description !== undefined) {
      if (typeof body.description !== "string") {
        return apiError(c, 400, "invalid_server_description", "description must be a string")
      }
      if (body.description.length > MAX_SERVER_DESCRIPTION_LENGTH) {
        return apiError(
          c,
          400,
          "server_description_too_long",
          `description must be ≤ ${MAX_SERVER_DESCRIPTION_LENGTH} characters`,
          { max: MAX_SERVER_DESCRIPTION_LENGTH },
        )
      }
      changes.description = body.description
    }
    if (body.invitePolicy !== undefined) {
      if (!isServerPolicyScope(body.invitePolicy)) {
        return apiError(
          c,
          400,
          "invalid_invite_policy",
          "invitePolicy must be 'everyone' or 'admins_only'",
        )
      }
      changes.invitePolicy = body.invitePolicy
    }
    if (body.privateChannelCreatePolicy !== undefined) {
      if (!isServerPolicyScope(body.privateChannelCreatePolicy)) {
        return apiError(
          c,
          400,
          "invalid_private_channel_policy",
          "privateChannelCreatePolicy must be 'everyone' or 'admins_only'",
        )
      }
      changes.privateChannelCreatePolicy = body.privateChannelCreatePolicy
    }
    if (body.defaultNotificationLevel !== undefined) {
      if (!isServerDefaultNotificationLevel(body.defaultNotificationLevel)) {
        return apiError(
          c,
          400,
          "invalid_notification_level",
          "defaultNotificationLevel must be 'all' or 'mentions'",
        )
      }
      changes.defaultNotificationLevel = body.defaultNotificationLevel
    }
    if (body.theme !== undefined) {
      if (!isValidServerTheme(body.theme)) {
        const msg = "theme must be null, a valid theme identifier, or a valid theme config JSON"
        return apiError(c, 400, "invalid_server_theme", msg)
      }
      if (body.theme !== null) {
        const parsedTheme = parseServerThemeConfig(body.theme)!
        let dynamicPack:
          | {
              readonly id: string
              readonly status: "draft" | "active" | "archived"
              readonly eligibleServerIds: readonly string[] | null
            }
          | null = null
        if (!isBuiltinServerThemePackId(parsedTheme.pack)) {
          const packRow = await queries.communityPartnerThemePack.getPartnerThemePackById(
            db,
            parsedTheme.pack,
          )
          if (packRow) {
            const eligible = parsePartnerThemeEligibleServerIds(packRow.eligibleServerIdsJson)
            if (!eligible.success) {
              return apiError(c, 400, "server_theme_pack_unavailable", "theme pack not available")
            }
            dynamicPack = {
              id: packRow.id,
              status: packRow.status,
              eligibleServerIds: eligible.data,
            }
          }
        }
        const decision = canSelectServerThemePack({
          packId: parsedTheme.pack,
          serverId,
          currentServerPackId: parseServerThemeConfig(auth.value.server.theme)?.pack ?? null,
          dynamicPack,
        })
        if (!decision.allowed) {
          return apiError(c, 400, "server_theme_pack_unavailable", "theme pack not available")
        }
      }
      changes.theme = body.theme
    }

    if (Object.keys(changes).length === 0) {
      return apiError(c, 400, "no_changes_provided", "no changes provided")
    }

    const prevDefaultNotif = auth.value.server.defaultNotificationLevel
    const updated = await queries.communityServer.updateServer(db, serverId, changes)
    if (!updated) return apiError(c, 404, "server_not_found", "server not found")

    const fanoutDeps = makeFanoutDeps(c, db)
    if (
      changes.defaultNotificationLevel !== undefined
      && changes.defaultNotificationLevel !== prevDefaultNotif
    ) {
      const revisions =
        await queries.communityNotificationSetting.advanceReadStateRevisionsForServerDefaultNotificationChange(
          db,
          serverId,
        )
      if (revisions.length > 0) {
        await broadcastReadStateRevisions(fanoutDeps, revisions)
      }
    }

    void fanOutToServerMembers(fanoutDeps, serverId, {
      type: WS_EVENTS.SERVER_UPDATE,
      serverId,
      changes,
    })

    return c.json(updated, 200)
  })
  .delete("/:id", requireHumanAuth(), async (c) => {
    const serverId = c.req.param("id")
    if (!serverId) return apiError(c, 400, "invalid_request", "missing server id")
    const authUser = c.get("humanAuth")!
    const db = getPrimaryDb(c.env.DB)

    const member = await queries.communityMember.getMember(db, serverId, authUser.userId)
    if (!member) return apiError(c, 403, "not_server_member", "not a member of this server")
    if (!isServerOwner(member.role)) {
      return apiError(c, 403, "server_owner_only_delete", "only the owner can delete the server")
    }

    const recipients = await queries.communityMember.listMemberUserIds(db, serverId)
    const executionCtx = tryGetExecutionCtx(c)
    if (!executionCtx) {
      return c.json({ error: "internal error" }, 500)
    }

    const result = await queries.communityDeleteMedia.deleteServerWithMedia(db, {
      serverId,
      ownerId: authUser.userId,
    })
    if (!result.deleted) return apiError(c, 404, "server_not_found", "server not found")

    await deferDisabledScheduleAlarms(c.env, result.disabledSchedules, executionCtx)
    const fanoutDeps = makeFanoutDeps(c, db)
    await broadcastReadStateRevisions(fanoutDeps, result.readStateRevisions)

    const mediaKeys =
      result.iconKey && isOwnedServerIconKey(result.iconKey, serverId) ? [result.iconKey] : []
    if (mediaKeys.length > 0) {
      scheduleCommunityMediaCleanup(c.env.COMMUNITY_MEDIA, executionCtx, {
        db,
        keys: mediaKeys,
        warning: {
          event: "community_server_media_cleanup_failed",
          fields: { serverId },
        },
      })
    }

    await Promise.all([
      fanOutToUsers(fanoutDeps, recipients, {
        type: WS_EVENTS.SERVER_DELETE,
        serverId,
      }),
      fanOutToUsers(fanoutDeps, recipients, {
        type: WS_EVENTS.SERVER_RAIL_CHANGED,
      }),
    ])

    return c.body(null, 204)
  })
  .post("/:id/leave", requireCommunityActor({ allowInactiveBot: true, allowDelegatedHuman: true }), async (c) => {
    const pathServerId = c.req.param("id")
    if (!pathServerId) return apiError(c, 400, "invalid_request", "missing server id")
    const actor = c.get("actor")!
    const db = getPrimaryDb(c.env.DB)
    const userId = actor.userId
    let serverId = pathServerId

    if (actor.kind === "bot") {
      if (pathServerId !== REF_PLACEHOLDER_ID) {
        return apiError(c, 403, "bot_leave_by_handle_only", "bots must leave a server by handle")
      }
      const serverRef = c.req.query("server")
      if (!serverRef) return apiError(c, 400, "invalid_request", "missing server query param")
      if (!parseNameAndTag(serverRef)) {
        return apiError(c, 400, "invalid_server_handle", "invalid server handle, expected name#0042")
      }
      const servers = await queries.communityServer.resolveServerByNameForMember(
        db,
        userId,
        serverRef,
      )
      if (servers.length === 0) {
        return apiError(c, 404, "server_not_found", `server not found: ${serverRef}`)
      }
      serverId = servers[0]!.id
    }

    const auth = await requireServerMember(db, serverId, userId)
    if (!auth.ok) return c.json({ error: auth.error }, auth.status)
    const member = auth.value

    if (isServerOwner(member.role)) {
      return apiError(
        c,
        400,
        "server_owner_cannot_leave",
        "owner cannot leave the server, delete it instead",
      )
    }

    const botIdsToCascade = await queries.communityMember.listOwnerBotsInServer(
      db,
      serverId,
      userId,
    )
    const removed = await queries.communityMember.removeMemberAndOwnerBots(
      db,
      member.id,
      serverId,
      userId,
      botIdsToCascade,
    )
    if (!removed) return apiError(c, 404, "member_not_found", "member not found")

    await fanoutServerMemberRemoval(makeFanoutDeps(c, db), {
      serverId,
      removedUserIds: [userId, ...botIdsToCascade],
      railChangedUserId: actor.kind === "human" ? userId : undefined,
      removedBotFollows: removed.removedBotFollows ?? [],
      removedMarks: removed.removedMarks ?? [],
    })

    return c.body(null, 204)
  })
  .post("/:id/transfer-ownership", requireHumanAuth(), async (c) => {
    const serverId = c.req.param("id")
    if (!serverId) return apiError(c, 400, "invalid_request", "missing server id")
    const authUser = c.get("humanAuth")!
    const db = getPrimaryDb(c.env.DB)

    const auth = await requireServerCapability(
      db,
      serverId,
      authUser.userId,
      "server.transfer_ownership",
    )
    if (!auth.ok) return c.json({ error: auth.error }, auth.status)

    const [body, bodyErr] = await parseJsonBody<{ targetUserId?: unknown }>(c.req.raw)
    if (bodyErr) return bodyErr
    const targetUserId = typeof body.targetUserId === "string" ? body.targetUserId.trim() : ""
    if (!targetUserId) return apiError(c, 400, "invalid_request", "targetUserId is required")

    const result = await queries.communityServer.transferServerOwnership(db, {
      serverId,
      currentOwnerId: authUser.userId,
      targetUserId,
    })
    if (!result.ok) {
      switch (result.reason) {
        case "not_found":
          return apiError(c, 404, "server_not_found", "server not found")
        case "not_owner":
          return apiError(
            c,
            403,
            "server_owner_only_transfer",
            "only the server owner can transfer ownership",
          )
        case "same_user":
          return apiError(
            c,
            400,
            "server_transfer_to_self",
            "cannot transfer ownership to yourself",
          )
        case "target_not_member":
          return apiError(
            c,
            400,
            "server_transfer_target_not_member",
            "target user is not a member of this server",
          )
        case "target_is_bot": {
          const isHidden = await getActorEgress(c, db, authUser.userId).isBotHiddenById(
            { kind: "server", serverId, viewerId: authUser.userId },
            targetUserId,
          )
          return apiError(
            c,
            400,
            isHidden ? "server_transfer_to_ineligible_member" : "server_transfer_to_bot",
            isHidden
              ? "cannot transfer ownership to this member"
              : "cannot transfer ownership to a bot",
          )
        }
      }
    }

    const fanoutDeps = makeFanoutDeps(c, db)
    await Promise.all([
      fanOutToServerMembers(fanoutDeps, serverId, {
        type: WS_EVENTS.SERVER_UPDATE,
        serverId,
        changes: { ownerId: targetUserId },
      }),
      fanOutToServerMembers(fanoutDeps, serverId, {
        type: WS_EVENTS.MEMBER_UPDATE,
        serverId,
        memberId: result.newOwnerMember.id,
        userId: result.newOwnerMember.userId,
        changes: { role: "owner" },
      }),
      fanOutToServerMembers(fanoutDeps, serverId, {
        type: WS_EVENTS.MEMBER_UPDATE,
        serverId,
        memberId: result.oldOwnerMember.id,
        userId: result.oldOwnerMember.userId,
        changes: { role: "admin" },
      }),
    ])

    return c.json(
      {
        server: result.server,
        oldOwnerMember: result.oldOwnerMember,
        newOwnerMember: result.newOwnerMember,
      },
      200,
    )
  })
