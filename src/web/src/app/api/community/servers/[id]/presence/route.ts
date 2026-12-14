import { NextResponse } from "next/server"
import { withAuth } from "@/lib/middleware/auth-policy"
import { queries, withD1Retry } from "@alook/shared/db"
import { PRESENCE_MEMBER_CAP } from "@alook/shared"
import { getDb } from "@/lib/db"
import { humanAuthPolicy } from "@/lib/middleware/auth"
import { writeJSON, writeError } from "@/lib/middleware/helpers"
import { fetchServerOnlineUserIds } from "@/lib/community/social/member-presence"

export const GET = withAuth(humanAuthPolicy, async (_req, ctx) => {
  const serverId = ctx.params?.id
  if (!serverId) return writeError("missing server id", 400)

  const db = getDb(ctx.env.DB)
  let roster: Awaited<ReturnType<typeof queries.communityMembersResolver.getServerPresenceRoster>>
  try {
    roster = await withD1Retry(
      () => queries.communityMembersResolver.getServerPresenceRoster(
        db,
        serverId,
        ctx.userId,
        PRESENCE_MEMBER_CAP,
      ),
      { route: "community/servers/presence" },
    )
  } catch {
    return NextResponse.json(
      { error: "database temporarily unavailable" },
      { status: 503, headers: { "Retry-After": "1" } },
    )
  }
  if (!roster) return writeError("not a member of this server", 403)

  const roomOnlineIds = roster.humanUserIds.length > 0
    ? await fetchServerOnlineUserIds(ctx.env, serverId)
    : new Set<string>()
  if (!roomOnlineIds) {
    return writeJSON({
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

  return writeJSON({
    online,
    offline,
    truncated: roster.truncated,
    limit: PRESENCE_MEMBER_CAP,
  })
})
