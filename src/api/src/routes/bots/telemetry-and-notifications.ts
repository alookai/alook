import { canonicalCommunityUserImage } from "@alook/shared"
import { queries, withD1Retry, type Database } from "@alook/shared/db"
import { Hono, type Context } from "hono"
import { apiError } from "../../middleware/api-error"
import { requireHumanAuth } from "../../middleware/auth"
import { apiErrorResponse } from "../../services/api-error"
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

type BotNotificationScopeKind = "channel" | "server"

async function authorizeBotNotificationScope(
  db: Database,
  userId: string,
  kind: BotNotificationScopeKind,
  botId: string | undefined,
  scopeId: string | undefined,
): Promise<
  | [{ botId: string; scopeId: string; serverId: string | null }, null]
  | [null, Response]
> {
  if (!botId || !scopeId) {
    return [null, apiErrorResponse(400, "missing_scope_id", "missing scope id")]
  }
  const bot = await withD1Retry(() => queries.communityBot.getBotOwnedBy(db, botId, userId), {
    route: `community/bots/notifications/${kind}:bot`,
  })
  if (!bot) {
    return [null, apiErrorResponse(404, "bot_not_found", "bot not found")]
  }
  if (kind === "channel") {
    const access = await requireBotMessageSurfaceAccess(db, scopeId, bot.id)
    if (!access.ok) {
      return [
        null,
        apiErrorResponse(
          access.status,
          access.status === 404 ? "channel_not_found" : "not_allowed",
          access.error,
        ),
      ]
    }
    const serverId =
      access.value.surface === "dm" || access.value.surface === "group_dm"
        ? null
        : access.value.channel.serverId
    return [{ botId: bot.id, scopeId, serverId }, null]
  }
  const access = await requireServerMember(db, scopeId, bot.id)
  if (!access.ok) {
    return [
      null,
      apiErrorResponse(
        access.status,
        access.status === 404 ? "server_not_found" : "not_allowed",
        access.error,
      ),
    ]
  }
  return [{ botId: bot.id, scopeId, serverId: scopeId }, null]
}

async function handleBotNotificationRead(c: Context<AppEnv>, kind: BotNotificationScopeKind) {
  const db = getDb(c.env.DB)
  const [auth, err] = await authorizeBotNotificationScope(
    db,
    c.get("humanAuth")!.userId,
    kind,
    c.req.param("id"),
    c.req.param("scopeId"),
  )
  if (err) return err
  const setting = await withD1Retry(
    () =>
      kind === "channel"
        ? queries.communityNotificationSetting.getChannelSetting(db, auth.botId, auth.scopeId)
        : queries.communityNotificationSetting.getServerSetting(db, auth.botId, auth.scopeId),
    { route: `community/bots/notifications/${kind}:get` },
  )
  return c.json(
    kind === "channel"
      ? { level: setting?.level ?? null, serverId: auth.serverId }
      : { level: setting?.level ?? null },
    200,
  )
}

async function handleBotNotificationWrite(
  c: Context<AppEnv>,
  kind: BotNotificationScopeKind,
  mode: "put" | "delete",
) {
  const db = getPrimaryDb(c.env.DB)
  const [auth, err] = await authorizeBotNotificationScope(
    db,
    c.get("humanAuth")!.userId,
    kind,
    c.req.param("id"),
    c.req.param("scopeId"),
  )
  if (err) return err
  if (mode === "put") {
    const [level, bodyErr] = await parseBotNotificationLevelBody(c.req.raw)
    if (bodyErr) return bodyErr
    const result = kind === "channel"
      ? await queries.communityNotificationSetting.setChannelLevel(db, {
          userId: auth.botId,
          channelId: auth.scopeId,
          level,
          actorKind: "bot",
        })
      : await queries.communityNotificationSetting.setServerLevel(db, {
          userId: auth.botId,
          serverId: auth.scopeId,
          level,
          actorKind: "bot",
        })
    return c.json(result.setting, 200)
  }
  if (kind === "channel") {
    await queries.communityNotificationSetting.removeChannelOverride(db, {
      userId: auth.botId,
      channelId: auth.scopeId,
      actorKind: "bot",
    })
  } else {
    await queries.communityNotificationSetting.removeServerOverride(db, {
      userId: auth.botId,
      serverId: auth.scopeId,
      actorKind: "bot",
    })
  }
  return new Response(null, { status: 204 })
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
    if (rows === null) return apiError(c, 404, "bot_not_found", "bot not found")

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
    if (!bot) return apiError(c, 404, "bot_not_found", "bot not found")

    const anchorScope = await withD1Retry(
      () => queries.communityAgentInbox.listAccessVisibleAnchorScopeForUser(db, authUser.userId),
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
  .get("/:id/notifications/channel/:scopeId", requireHumanAuth(), (c) =>
    handleBotNotificationRead(c, "channel"),
  )
  .put("/:id/notifications/channel/:scopeId", requireHumanAuth(), (c) =>
    handleBotNotificationWrite(c, "channel", "put"),
  )
  .delete("/:id/notifications/channel/:scopeId", requireHumanAuth(), (c) =>
    handleBotNotificationWrite(c, "channel", "delete"),
  )
  .get("/:id/notifications/server/:scopeId", requireHumanAuth(), (c) =>
    handleBotNotificationRead(c, "server"),
  )
  .put("/:id/notifications/server/:scopeId", requireHumanAuth(), (c) =>
    handleBotNotificationWrite(c, "server", "put"),
  )
  .delete("/:id/notifications/server/:scopeId", requireHumanAuth(), (c) =>
    handleBotNotificationWrite(c, "server", "delete"),
  )
