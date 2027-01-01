import { NotificationPreferencesPatchSchema } from "@alook/shared"
import { queries } from "@alook/shared/db"
import { Hono, type Context } from "hono"
import { apiError } from "../../middleware/api-error"
import { isAgentActor, requireCommunityActor } from "../../middleware/auth"
import { recordAnalyticsEvent } from "../../services/analytics"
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
  parseJsonBody,
  parseNotificationLevelBody,
} from "../route-helpers"

async function handleNotificationMutation(
  c: Context<AppEnv>,
  scope: "channel" | "server",
  mode: "set" | "delete",
) {
  const pathId = c.req.param("id")
  if (!pathId) return apiError(c, 400, "missing_target_id", `missing ${scope} id`)

  const db = getPrimaryDb(c.env.DB)
  const actor = c.get("actor")!
  const userId = actor.userId
  let targetId = pathId
  let botRef: string | null = null

  if (actor.kind === "bot") {
    const params = new URL(c.req.raw.url).searchParams
    if (scope === "channel") {
      const resolved = await resolveBotChannelId(db, userId, pathId, params.get("ref"))
      if (!resolved.ok) return resolved.response
      targetId = resolved.channelId
      botRef = resolved.ref
    } else {
      const resolved = await resolveBotServerId(db, userId, pathId, params.get("server"))
      if (!resolved.ok) return resolved.response
      targetId = resolved.serverId
      botRef = `/${resolved.serverRef}`
    }
  }

  let channelForBotResult: Parameters<typeof buildChannelNotificationSettingResult>[3] | undefined
  if (scope === "channel") {
    const auth = await requireMessageSurfaceAccess(db, targetId, userId)
    if (!auth.ok) {
      return apiError(c, auth.status, auth.status === 404 ? "channel_not_found" : "not_allowed", auth.error)
    }
    channelForBotResult = auth.value.channel
  } else {
    const auth = await requireServerMember(db, targetId, userId)
    if (!auth.ok) {
      return apiError(c, auth.status, auth.status === 404 ? "server_not_found" : "not_allowed", auth.error)
    }
  }

  const actorKind = actor.kind === "human" ? "human" : "bot"
  let result: { setting: unknown; readStateRevision: number | null }
  if (mode === "set") {
    const [level, bodyErr] = await parseNotificationLevelBody(c.req.raw)
    if (bodyErr) return bodyErr
    result = scope === "channel"
      ? await queries.communityNotificationSetting.setChannelLevel(db, {
          userId,
          channelId: targetId,
          level,
          actorKind,
        })
      : await queries.communityNotificationSetting.setServerLevel(db, {
          userId,
          serverId: targetId,
          level,
          actorKind,
        })
  } else {
    result = scope === "channel"
      ? await queries.communityNotificationSetting.removeChannelOverride(db, {
          userId,
          channelId: targetId,
          actorKind,
        })
      : await queries.communityNotificationSetting.removeServerOverride(db, {
          userId,
          serverId: targetId,
          actorKind,
        })
  }

  if (actor.kind === "human") {
    await broadcastNotificationPolicyRevision(makeFanoutDeps(c, db), userId, result.readStateRevision)
    if (mode === "set") return c.json(result.setting, 200)
    return scope === "channel"
      ? new Response(null, { status: 204 })
      : c.json({ ok: true, deleted: Boolean(result.setting) }, 200)
  }

  return c.json(
    scope === "channel"
      ? await buildChannelNotificationSettingResult(db, userId, botRef!, channelForBotResult!)
      : await buildServerNotificationSettingResult(db, userId, botRef!, targetId),
    200,
  )
}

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
      return apiError(c, 403, "bot_ref_required", "forbidden: bots must specify a ref query param")
    }

    const settings = await queries.communityNotificationSetting.getSettings(db, userId)
    return c.json(settings, 200)
  })
  .get("/me/notifications/preferences", requireCommunityActor(), async (c) => {
    const actor = c.get("actor")!
    if (isAgentActor(actor)) {
      return apiError(c, 403, "forbidden", "forbidden")
    }
    const db = getDb(c.env.DB)
    const notifyBotMemoryUpdates = await queries.communityUserProfile.getNotifyBotMemoryUpdates(
      db,
      actor.userId,
    )
    return c.json({ notifyBotMemoryUpdates }, 200)
  })
  .patch("/me/notifications/preferences", requireCommunityActor(), async (c) => {
    const actor = c.get("actor")!
    if (isAgentActor(actor)) {
      return apiError(c, 403, "forbidden", "forbidden")
    }
    const [rawBody, bodyErr] = await parseJsonBody<unknown>(c.req.raw)
    if (bodyErr) return bodyErr
    const parsed = NotificationPreferencesPatchSchema.safeParse(rawBody)
    if (!parsed.success) {
      return apiError(c, 400, "invalid_notification_preferences", "invalid notification preferences")
    }
    const db = getPrimaryDb(c.env.DB)
    const result = await queries.communityUserProfile.setNotifyBotMemoryUpdates(
      db,
      actor.userId,
      parsed.data.notifyBotMemoryUpdates,
    )
    recordAnalyticsEvent(c.env, {
      kind: "feature",
      name: "settings.bot_memory_notifications.toggle",
      actorId: actor.userId,
      surface: "user_settings",
      target: result.notifyBotMemoryUpdates ? "enabled" : "disabled",
      outcome: "ok",
    })
    return c.json(result, 200)
  })
  .put("/me/notifications/channel/:id", requireCommunityActor(), (c) =>
    handleNotificationMutation(c, "channel", "set"),
  )
  .delete("/me/notifications/channel/:id", requireCommunityActor(), (c) =>
    handleNotificationMutation(c, "channel", "delete"),
  )
  .put("/me/notifications/server/:id", requireCommunityActor(), (c) =>
    handleNotificationMutation(c, "server", "set"),
  )
  .delete("/me/notifications/server/:id", requireCommunityActor(), (c) =>
    handleNotificationMutation(c, "server", "delete"),
  )
