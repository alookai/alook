import { NextRequest } from "next/server"
import { WS_EVENTS } from "@alook/shared"
import { queries } from "@alook/shared/db"
import { withAuth } from "@/lib/middleware/auth-policy"
import { humanAuthPolicy } from "@/lib/middleware/auth"
import { writeError, writeJSON } from "@/lib/middleware/helpers"
import { getPrimaryDb } from "@/lib/db"
import { broadcastToUserSafe } from "@/lib/community/server/fanout.server"

export const DELETE = withAuth(humanAuthPolicy, async (_req: NextRequest, ctx) => {
  const channelId = ctx.params?.id
  const queueId = ctx.params?.queueId
  if (!channelId || !queueId) return writeError("missing parameters", 400)
  const db = getPrimaryDb(ctx.env.DB)
  const updated = await queries.communityWorkThread.dequeueWorkPrompt(db, {
    channelId,
    ownerUserId: ctx.userId,
    queueId,
  })
  if (!updated) return writeError("work thread not found", 404)
  const summary = queries.communityWorkThread.toWorkThreadSummary(updated)
  await broadcastToUserSafe(ctx.userId, {
    type: WS_EVENTS.WORK_THREAD_UPDATED,
    channelId: summary.channelId,
    thread: summary,
  })
  return writeJSON({ thread: summary })
})
