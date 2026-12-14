import { withAuth } from "@/lib/middleware/auth-policy"
import { NextRequest } from "next/server"
import { queries } from "@alook/shared/db"
import { requireServerMember } from "@/lib/community/server/permissions.server"
import { getDb, getPrimaryDb } from "@/lib/db"
import { humanAuthPolicy, type AuthContext } from "@/lib/middleware/auth"
import { writeError, writeJSON } from "@/lib/middleware/helpers"
import { parseNotificationLevelBody } from "@/lib/middleware/route-guards"

async function authorize(
  ctx: AuthContext & { params?: Record<string, string> },
  db: ReturnType<typeof getDb>,
) {
  const botId = ctx.params?.id
  const serverId = ctx.params?.scopeId
  if (!botId || !serverId) return { ok: false as const, response: writeError("missing scope id", 400) }
  const bot = await queries.communityBot.getBotOwnedBy(db, botId, ctx.userId)
  if (!bot) return { ok: false as const, response: writeError("bot not found", 404) }
  const access = await requireServerMember(db, serverId, bot.id)
  if (!access.ok) return { ok: false as const, response: writeError(access.error, access.status) }
  return { ok: true as const, db, botId: bot.id, serverId }
}

export const GET = withAuth(humanAuthPolicy, async (_req, ctx) => {
  const auth = await authorize(ctx, getDb(ctx.env.DB))
  if (!auth.ok) return auth.response
  const setting = await queries.communityNotificationSetting.getServerSetting(
    auth.db, auth.botId, auth.serverId,
  )
  return writeJSON({ level: setting?.level ?? null })
})

export const PUT = withAuth(humanAuthPolicy, async (req: NextRequest, ctx) => {
  const auth = await authorize(ctx, getPrimaryDb(ctx.env.DB))
  if (!auth.ok) return auth.response
  const [level, bodyErr] = await parseNotificationLevelBody(req)
  if (bodyErr) return bodyErr
  const result = await queries.communityNotificationSetting.setServerLevel(auth.db, {
    userId: auth.botId,
    serverId: auth.serverId,
    level,
    actorKind: "bot",
  })
  return writeJSON(result.setting)
})

export const DELETE = withAuth(humanAuthPolicy, async (_req, ctx) => {
  const auth = await authorize(ctx, getPrimaryDb(ctx.env.DB))
  if (!auth.ok) return auth.response
  await queries.communityNotificationSetting.removeServerOverride(auth.db, {
    userId: auth.botId,
    serverId: auth.serverId,
    actorKind: "bot",
  })
  return new Response(null, { status: 204 })
})
