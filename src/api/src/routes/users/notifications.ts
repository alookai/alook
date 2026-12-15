import { queries } from "@alook/shared/db"
import { Hono } from "hono"
import { isAgentActor, requireCommunityActor } from "../../middleware/auth"
import { getDb, getPrimaryDb } from "../../services/db"
import {
  buildChannelNotificationSettingResult,
  buildServerNotificationSettingResult,
  resolveBotChannelId,
  resolveBotServerId,
  resolveNotificationSettingByRef,
} from "../../services/notification-settings"
import { requireMessageSurfaceAccess, requireServerMember } from "../../services/permissions"
import type { AppEnv } from "../../types"
import {
  broadcastNotificationPolicyRevision,
  makeFanoutDeps,
  parseNotificationLevelBody,
} from "../route-helpers"

export const usersNotificationsRoutes = new Hono<AppEnv>()
  .get("/me/notifications", requireCommunityActor(), async (c) => {
    const db = getDb(c.env.DB)
    const actor = c.get("actor")!
    const userId = actor.userId
    const ref = new URL(c.req.raw.url).searchParams.get("ref")

    if (ref !== null) {
      const resolved = await resolveNotificationSettingByRef(db, userId, ref)
      if (!resolved.ok) return resolved.response
      return c.json(resolved.result, 200)
    }

    if (isAgentActor(actor)) {
      return c.json({ error: "forbidden: bots must specify a ref query param" }, 403)
    }

    const settings = await queries.communityNotificationSetting.getSettings(db, userId)
    return c.json(settings, 200)
  })
  .put("/me/notifications/channel/:id", requireCommunityActor(), async (c) => {
    const pathChannelId = c.req.param("id")
    if (!pathChannelId) return c.json({ error: "missing channel id" }, 400)

    const db = getPrimaryDb(c.env.DB)
    const actor = c.get("actor")!
    const userId = actor.userId
    let channelId = pathChannelId
    let botRef: string | null = null

    if (actor.kind === "bot") {
      const resolved = await resolveBotChannelId(
        db,
        userId,
        pathChannelId,
        new URL(c.req.raw.url).searchParams.get("ref"),
      )
      if (!resolved.ok) return resolved.response
      channelId = resolved.channelId
      botRef = resolved.ref
    }

    const auth = await requireMessageSurfaceAccess(db, channelId, userId)
    if (!auth.ok) return c.json({ error: auth.error }, auth.status)

    const [level, bodyErr] = await parseNotificationLevelBody(c.req.raw)
    if (bodyErr) return bodyErr

    const result = await queries.communityNotificationSetting.setChannelLevel(db, {
      userId,
      channelId,
      level,
      actorKind: actor.kind === "human" ? "human" : "bot",
    })
    if (actor.kind === "human") {
      await broadcastNotificationPolicyRevision(
        makeFanoutDeps(c, db),
        userId,
        result.readStateRevision,
      )
      return c.json(result.setting, 200)
    }

    return c.json(
      await buildChannelNotificationSettingResult(db, userId, botRef!, auth.value.channel),
      200,
    )
  })
  .delete("/me/notifications/channel/:id", requireCommunityActor(), async (c) => {
    const pathChannelId = c.req.param("id")
    if (!pathChannelId) return c.json({ error: "missing channel id" }, 400)

    const db = getPrimaryDb(c.env.DB)
    const actor = c.get("actor")!
    const userId = actor.userId
    let channelId = pathChannelId
    let botRef: string | null = null

    if (actor.kind === "bot") {
      const resolved = await resolveBotChannelId(
        db,
        userId,
        pathChannelId,
        new URL(c.req.raw.url).searchParams.get("ref"),
      )
      if (!resolved.ok) return resolved.response
      channelId = resolved.channelId
      botRef = resolved.ref
    }

    const auth = await requireMessageSurfaceAccess(db, channelId, userId)
    if (!auth.ok) return c.json({ error: auth.error }, auth.status)

    const result = await queries.communityNotificationSetting.removeChannelOverride(db, {
      userId,
      channelId,
      actorKind: actor.kind === "human" ? "human" : "bot",
    })
    if (actor.kind === "human") {
      await broadcastNotificationPolicyRevision(
        makeFanoutDeps(c, db),
        userId,
        result.readStateRevision,
      )
      return new Response(null, { status: 204 })
    }

    return c.json(
      await buildChannelNotificationSettingResult(db, userId, botRef!, auth.value.channel),
      200,
    )
  })
  .put("/me/notifications/server/:id", requireCommunityActor(), async (c) => {
    const pathServerId = c.req.param("id")
    if (!pathServerId) return c.json({ error: "missing server id" }, 400)

    const db = getPrimaryDb(c.env.DB)
    const actor = c.get("actor")!
    const userId = actor.userId
    let serverId = pathServerId
    let botServerRef: string | null = null

    if (actor.kind === "bot") {
      const resolved = await resolveBotServerId(
        db,
        userId,
        pathServerId,
        new URL(c.req.raw.url).searchParams.get("server"),
      )
      if (!resolved.ok) return resolved.response
      serverId = resolved.serverId
      botServerRef = resolved.serverRef
    }

    const auth = await requireServerMember(db, serverId, userId)
    if (!auth.ok) return c.json({ error: auth.error }, auth.status)

    const [level, bodyErr] = await parseNotificationLevelBody(c.req.raw)
    if (bodyErr) return bodyErr

    const result = await queries.communityNotificationSetting.setServerLevel(db, {
      userId,
      serverId,
      level,
      actorKind: actor.kind === "human" ? "human" : "bot",
    })
    if (actor.kind === "human") {
      await broadcastNotificationPolicyRevision(
        makeFanoutDeps(c, db),
        userId,
        result.readStateRevision,
      )
      return c.json(result.setting, 200)
    }

    return c.json(
      await buildServerNotificationSettingResult(db, userId, `/${botServerRef!}`, serverId),
      200,
    )
  })
  .delete("/me/notifications/server/:id", requireCommunityActor(), async (c) => {
    const pathServerId = c.req.param("id")
    if (!pathServerId) return c.json({ error: "missing server id" }, 400)

    const db = getPrimaryDb(c.env.DB)
    const actor = c.get("actor")!
    const userId = actor.userId
    let serverId = pathServerId
    let botServerRef: string | null = null

    if (actor.kind === "bot") {
      const resolved = await resolveBotServerId(
        db,
        userId,
        pathServerId,
        new URL(c.req.raw.url).searchParams.get("server"),
      )
      if (!resolved.ok) return resolved.response
      serverId = resolved.serverId
      botServerRef = resolved.serverRef
    }

    const auth = await requireServerMember(db, serverId, userId)
    if (!auth.ok) return c.json({ error: auth.error }, auth.status)

    const result = await queries.communityNotificationSetting.removeServerOverride(db, {
      userId,
      serverId,
      actorKind: actor.kind === "human" ? "human" : "bot",
    })
    if (actor.kind === "human") {
      await broadcastNotificationPolicyRevision(
        makeFanoutDeps(c, db),
        userId,
        result.readStateRevision,
      )
      return c.json({ ok: true, deleted: Boolean(result.setting) }, 200)
    }

    return c.json(
      await buildServerNotificationSettingResult(db, userId, `/${botServerRef!}`, serverId),
      200,
    )
  })
