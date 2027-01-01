import { PRESENCE_MEMBER_CAP } from "@alook/shared"
import { queries, withD1Retry } from "@alook/shared/db"
import { Hono } from "hono"
import { apiError } from "../../middleware/api-error"
import { requireHumanAuth } from "../../middleware/auth"
import { getDb } from "../../services/db"
import { fetchServerOnlineUserIds } from "../../services/presence"
import type { AppEnv } from "../../types"

export const serverPresenceRoutes = new Hono<AppEnv>().get(
  "/:id/presence",
  requireHumanAuth(),
  async (c) => {
    const serverId = c.req.param("id")
    if (!serverId) return apiError(c, 400, "invalid_request", "missing server id")
    const userId = c.get("humanAuth")!.userId

    const db = getDb(c.env.DB)
    let roster: Awaited<ReturnType<typeof queries.communityMembersResolver.getServerPresenceRoster>>
    try {
      roster = await withD1Retry(
        () =>
          queries.communityMembersResolver.getServerPresenceRoster(
            db,
            serverId,
            userId,
            PRESENCE_MEMBER_CAP,
          ),
        { route: "community/servers/presence" },
      )
    } catch {
      return Response.json(
        { error: "database temporarily unavailable" },
        { status: 503, headers: { "Retry-After": "1" } },
      )
    }
    if (!roster) return apiError(c, 403, "not_server_member", "not a member of this server")

    const roomOnlineIds =
      roster.humanUserIds.length > 0
        ? await fetchServerOnlineUserIds(c.env, serverId)
        : new Set<string>()
    if (!roomOnlineIds) {
      return c.json({
        online: [],
        offline: [],
        truncated: roster.truncated,
        limit: PRESENCE_MEMBER_CAP,
        stale: true,
      })
    }

    const online = [...roster.onlineBotUserIds]
    const offline = [...roster.offlineBotUserIds]
    for (const humanId of roster.humanUserIds) {
      if (roomOnlineIds.has(humanId)) online.push(humanId)
      else offline.push(humanId)
    }
    online.sort()
    offline.sort()

    return c.json({
      online,
      offline,
      truncated: roster.truncated,
      limit: PRESENCE_MEMBER_CAP,
    })
  },
)
