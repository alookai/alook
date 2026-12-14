import { canonicalCommunityUserImage } from "@alook/shared"
import { queries, withD1Retry, type Database } from "@alook/shared/db"
import { Hono } from "hono"
import { requireHumanAuth } from "../../middleware/auth"
import { parseAuditLogPayload } from "../../services/bot-lifecycle"
import {
  parseBotNotificationLevelBody,
  requireBotMessageSurfaceAccess,
} from "../../services/bot-notification-access"
import { getDb, getPrimaryDb } from "../../services/db"
import { avatarInitial } from "../../services/misc-domain"
import { requireServerMember } from "../../services/permissions"
import type { AppEnv } from "../../types"

const AUDIT_LOG_DEFAULT_LIMIT = 50
const AUDIT_LOG_MAX_LIMIT = 100
const MARKS_LIMIT = 50

async function authorizeChannelNotificationScope(
  db: Database,
  userId: string,
  botId: string | undefined,
  channelId: string | undefined,
): Promise<
  | { ok: true; botId: string; channelId: string; serverId: string | null }
  | { ok: false; response: Response }
> {
  if (!botId || !channelId) {
    return { ok: false, response: Response.json({ error: "missing scope id" }, { status: 400 }) }
  }
  const bot = await withD1Retry(() => queries.communityBot.getBotOwnedBy(db, botId, userId), {
    route: "community/bots/notifications/channel:bot",
  })
  if (!bot) {
    return { ok: false, response: Response.json({ error: "bot not found" }, { status: 404 }) }
  }
  const access = await requireBotMessageSurfaceAccess(db, channelId, bot.id)
  if (!access.ok) {
    return {
      ok: false,
      response: Response.json({ error: access.error }, { status: access.status }),
    }
  }
  return {
    ok: true,
    botId: bot.id,
    channelId,
    serverId:
      access.value.surface === "dm" || access.value.surface === "group_dm"
        ? null
        : access.value.channel.serverId,
  }
}

async function authorizeServerNotificationScope(
  db: Database,
  userId: string,
  botId: string | undefined,
  serverId: string | undefined,
): Promise<
  | { ok: true; botId: string; serverId: string }
  | { ok: false; response: Response }
> {
  if (!botId || !serverId) {
    return { ok: false, response: Response.json({ error: "missing scope id" }, { status: 400 }) }
  }
  const bot = await withD1Retry(() => queries.communityBot.getBotOwnedBy(db, botId, userId), {
    route: "community/bots/notifications/server:bot",
  })
  if (!bot) {
    return { ok: false, response: Response.json({ error: "bot not found" }, { status: 404 }) }
  }
  const access = await requireServerMember(db, serverId, bot.id)
  if (!access.ok) {
    return {
      ok: false,
      response: Response.json({ error: access.error }, { status: access.status }),
    }
  }
  return { ok: true, botId: bot.id, serverId }
}

export const botsTelemetryAndNotificationRoutes = new Hono<AppEnv>()
  .get("/:id/audit-log", requireHumanAuth(), async (c) => {
    const authUser = c.get("humanAuth")!
    const id = c.req.param("id")
    const db = getDb(c.env.DB)

    const beforeCreatedAt = c.req.query("beforeCreatedAt") ?? undefined
    const beforeId = c.req.query("beforeId") ?? undefined
    const kind = c.req.query("kind") ?? undefined
    const limitRaw = c.req.query("limit")
    const limit = limitRaw
      ? Math.max(
          1,
          Math.min(AUDIT_LOG_MAX_LIMIT, Number.parseInt(limitRaw, 10) || AUDIT_LOG_DEFAULT_LIMIT),
        )
      : AUDIT_LOG_DEFAULT_LIMIT

    const rows = await withD1Retry(
      () =>
        queries.communityBotAuditLog.listOwnedBotActivityEvents(db, {
          botId: id,
          ownerUserId: authUser.userId,
          beforeCreatedAt,
          beforeId,
          ...(kind !== undefined ? { kind } : {}),
          limit,
        }),
      { route: "community/bots/audit-log:list" },
    )
    if (rows === null) return c.json({ error: "bot not found" }, 404)

    const events = rows.map((row) => ({
      id: row.id,
      kind: row.kind,
      payload: parseAuditLogPayload(row.kind, row.payload),
      sessionId: row.sessionId,
      launchId: row.launchId,
      createdAt: row.createdAt,
    }))
    const last = rows[rows.length - 1]
    const nextCursor =
      rows.length >= limit && last
        ? { beforeCreatedAt: last.createdAt, beforeId: last.id }
        : null

    return c.json({ events, nextCursor }, 200)
  })
  .get("/:id/marks", requireHumanAuth(), async (c) => {
    const authUser = c.get("humanAuth")!
    const botId = c.req.param("id")
    const db = getDb(c.env.DB)

    const bot = await withD1Retry(
      () => queries.communityBot.getBotOwnedBy(db, botId, authUser.userId),
      { route: "community/bots/[id]/marks:bot" },
    )
    if (!bot) return c.json({ error: "bot not found" }, 404)

    const anchorScope = await withD1Retry(
      () => queries.communityAgentInbox.listAccessVisibleAnchorScopeForUser(db, botId),
      { route: "community/bots/[id]/marks:visibility" },
    )
    if (anchorScope.anchorChannelIds.length === 0) {
      return c.json({ marked: [] }, 200)
    }

    const rows = await withD1Retry(
      () =>
        queries.communityMessageMark.listMarksForUser(db, botId, {
          limit: MARKS_LIMIT,
          visibleAnchorChannelIds: anchorScope.anchorChannelIds,
        }),
      { route: "community/bots/[id]/marks:list" },
    )
    const channelIds = [...new Set(rows.map(({ mark }) => mark.channelId))]
    const channels =
      channelIds.length > 0
        ? await withD1Retry(() => queries.communityChannel.getChannelsByIds(db, channelIds), {
            route: "community/bots/[id]/marks:channels",
          })
        : []
    const serverIds = [
      ...new Set(channels.flatMap((channel) => (channel.serverId ? [channel.serverId] : []))),
    ]
    const servers =
      serverIds.length > 0
        ? await withD1Retry(() => queries.communityServer.getServersByIds(db, serverIds), {
            route: "community/bots/[id]/marks:servers",
          })
        : []
    const channelsById = new Map(channels.map((channel) => [channel.id, channel]))
    const serversById = new Map(servers.map((server) => [server.id, server]))

    return c.json(
      {
        marked: rows.map(({ mark, message, author }) => {
          const channel = channelsById.get(mark.channelId)
          const server = channel?.serverId ? serversById.get(channel.serverId) : undefined
          return {
            id: mark.id,
            server: server?.name ?? "",
            serverId: channel?.serverId ?? null,
            channel: channel?.name ?? "",
            channelId: mark.channelId,
            parentChannelId: channel?.parentChannelId ?? null,
            note: mark.note ?? null,
            markedAt: mark.createdAt,
            noteUpdatedAt: mark.updatedAt,
            m: {
              id: message.id,
              authorId: author.id,
              authorName: author.name,
              authorAvatar:
                canonicalCommunityUserImage(author.id, author.image, author.avatarVersion)
                ?? avatarInitial(author.name),
              authorAvatarVersion: author.avatarVersion,
              content: message.content,
              seq: message.seq,
              createdAt: message.createdAt,
            },
          }
        }),
      },
      200,
    )
  })
  .get("/:id/notifications/channel/:scopeId", requireHumanAuth(), async (c) => {
    const authUser = c.get("humanAuth")!
    const db = getDb(c.env.DB)
    const auth = await authorizeChannelNotificationScope(
      db,
      authUser.userId,
      c.req.param("id"),
      c.req.param("scopeId"),
    )
    if (!auth.ok) return auth.response
    const setting = await withD1Retry(
      () => queries.communityNotificationSetting.getChannelSetting(db, auth.botId, auth.channelId),
      { route: "community/bots/notifications/channel:get" },
    )
    return c.json({ level: setting?.level ?? null, serverId: auth.serverId }, 200)
  })
  .put("/:id/notifications/channel/:scopeId", requireHumanAuth(), async (c) => {
    const authUser = c.get("humanAuth")!
    const db = getPrimaryDb(c.env.DB)
    const auth = await authorizeChannelNotificationScope(
      db,
      authUser.userId,
      c.req.param("id"),
      c.req.param("scopeId"),
    )
    if (!auth.ok) return auth.response
    const [level, bodyErr] = await parseBotNotificationLevelBody(c.req.raw)
    if (bodyErr) return bodyErr
    const result = await queries.communityNotificationSetting.setChannelLevel(db, {
      userId: auth.botId,
      channelId: auth.channelId,
      level,
      actorKind: "bot",
    })
    return c.json(result.setting, 200)
  })
  .delete("/:id/notifications/channel/:scopeId", requireHumanAuth(), async (c) => {
    const authUser = c.get("humanAuth")!
    const db = getPrimaryDb(c.env.DB)
    const auth = await authorizeChannelNotificationScope(
      db,
      authUser.userId,
      c.req.param("id"),
      c.req.param("scopeId"),
    )
    if (!auth.ok) return auth.response
    await queries.communityNotificationSetting.removeChannelOverride(db, {
      userId: auth.botId,
      channelId: auth.channelId,
      actorKind: "bot",
    })
    return new Response(null, { status: 204 })
  })
  .get("/:id/notifications/server/:scopeId", requireHumanAuth(), async (c) => {
    const authUser = c.get("humanAuth")!
    const db = getDb(c.env.DB)
    const auth = await authorizeServerNotificationScope(
      db,
      authUser.userId,
      c.req.param("id"),
      c.req.param("scopeId"),
    )
    if (!auth.ok) return auth.response
    const setting = await withD1Retry(
      () => queries.communityNotificationSetting.getServerSetting(db, auth.botId, auth.serverId),
      { route: "community/bots/notifications/server:get" },
    )
    return c.json({ level: setting?.level ?? null }, 200)
  })
  .put("/:id/notifications/server/:scopeId", requireHumanAuth(), async (c) => {
    const authUser = c.get("humanAuth")!
    const db = getPrimaryDb(c.env.DB)
    const auth = await authorizeServerNotificationScope(
      db,
      authUser.userId,
      c.req.param("id"),
      c.req.param("scopeId"),
    )
    if (!auth.ok) return auth.response
    const [level, bodyErr] = await parseBotNotificationLevelBody(c.req.raw)
    if (bodyErr) return bodyErr
    const result = await queries.communityNotificationSetting.setServerLevel(db, {
      userId: auth.botId,
      serverId: auth.serverId,
      level,
      actorKind: "bot",
    })
    return c.json(result.setting, 200)
  })
  .delete("/:id/notifications/server/:scopeId", requireHumanAuth(), async (c) => {
    const authUser = c.get("humanAuth")!
    const db = getPrimaryDb(c.env.DB)
    const auth = await authorizeServerNotificationScope(
      db,
      authUser.userId,
      c.req.param("id"),
      c.req.param("scopeId"),
    )
    if (!auth.ok) return auth.response
    await queries.communityNotificationSetting.removeServerOverride(db, {
      userId: auth.botId,
      serverId: auth.serverId,
      actorKind: "bot",
    })
    return new Response(null, { status: 204 })
  })
