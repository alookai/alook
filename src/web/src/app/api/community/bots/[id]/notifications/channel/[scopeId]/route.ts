import { withAuth } from "@/lib/middleware/auth-policy"
import { NextRequest } from "next/server"
import { NOTIFICATION_LEVEL_VALUES, queries } from "@alook/shared"
import { requireMessageSurfaceAccess } from "@/lib/community/permissions"
import { getDb, getPrimaryDb } from "@/lib/db"
import { humanAuthPolicy, type AuthContext } from "@/lib/middleware/auth"
import { writeError, writeJSON } from "@/lib/middleware/helpers"

async function authorize(
  ctx: AuthContext & { params?: Record<string, string> },
  db: ReturnType<typeof getDb>,
) {
  const botId = ctx.params?.id
  const channelId = ctx.params?.scopeId
  if (!botId || !channelId) return { ok: false as const, response: writeError("missing scope id", 400) }
  const bot = await queries.communityBot.getBotOwnedBy(db, botId, ctx.userId)
  if (!bot) return { ok: false as const, response: writeError("bot not found", 404) }
  const access = await requireMessageSurfaceAccess(db, channelId, bot.id)
  if (!access.ok) return { ok: false as const, response: writeError(access.error, access.status) }
  return { ok: true as const, db, botId: bot.id, channelId, serverId: access.value.surface === "dm" || access.value.surface === "group_dm" ? null : access.value.channel.serverId }
}

export const GET = withAuth(humanAuthPolicy, async (_req, ctx) => {
  const auth = await authorize(ctx, getDb(ctx.env.DB))
  if (!auth.ok) return auth.response
  const setting = await queries.communityNotificationSetting.getChannelSetting(
    auth.db, auth.botId, auth.channelId,
  )
  return writeJSON({ level: setting?.level ?? null, serverId: auth.serverId })
})

export const PUT = withAuth(humanAuthPolicy, async (req: NextRequest, ctx) => {
  const auth = await authorize(ctx, getPrimaryDb(ctx.env.DB))
  if (!auth.ok) return auth.response
  let body: { level?: string }
  try { body = await req.json() } catch { return writeError("invalid request body", 400) }
  if (!body.level || !(NOTIFICATION_LEVEL_VALUES as readonly string[]).includes(body.level)) {
    return writeError(`level must be one of: ${NOTIFICATION_LEVEL_VALUES.join(", ")}`, 400)
  }
  const result = await queries.communityNotificationSetting.setChannelLevel(auth.db, {
    userId: auth.botId,
    channelId: auth.channelId,
    level: body.level,
    actorKind: "bot",
  })
  return writeJSON(result.setting)
})

export const DELETE = withAuth(humanAuthPolicy, async (_req, ctx) => {
  const auth = await authorize(ctx, getPrimaryDb(ctx.env.DB))
  if (!auth.ok) return auth.response
  await queries.communityNotificationSetting.removeChannelOverride(auth.db, {
    userId: auth.botId,
    channelId: auth.channelId,
    actorKind: "bot",
  })
  return new Response(null, { status: 204 })
})
