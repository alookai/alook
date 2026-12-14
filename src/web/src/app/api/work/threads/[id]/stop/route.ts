import { NextRequest } from "next/server"
import { WS_EVENTS } from "@alook/shared"
import { queries } from "@alook/shared/db"
import { withAuth } from "@/lib/middleware/auth-policy"
import { humanAuthPolicy } from "@/lib/middleware/auth"
import { writeError, writeJSON } from "@/lib/middleware/helpers"
import { getPrimaryDb } from "@/lib/db"
import { broadcastToUserSafe } from "@/lib/community/server/fanout.server"
import { dispatchWorkCommand } from "@/lib/community/server/work-thread.server"

export const POST = withAuth(humanAuthPolicy, async (_req: NextRequest, ctx) => {
  const channelId = ctx.params?.id
  if (!channelId) return writeError("missing thread id", 400)
  const db = getPrimaryDb(ctx.env.DB)
  const thread = await queries.communityWorkThread.getWorkThreadForOwner(db, ctx.userId, channelId)
  if (!thread) return writeError("work thread not found", 404)
  if (!thread.activeTurnId) {
    return writeJSON({ stopped: false, thread: queries.communityWorkThread.toWorkThreadSummary(thread) })
  }
  if (!thread.machineId) {
    const failed = await queries.communityWorkThread.failWorkTurn(db, {
      channelId,
      ownerUserId: ctx.userId,
      turnId: thread.activeTurnId,
      error: "Stopped",
    })
    if (failed) {
      await broadcastToUserSafe(ctx.userId, {
        type: WS_EVENTS.WORK_THREAD_UPDATED,
        channelId,
        thread: queries.communityWorkThread.toWorkThreadSummary(failed),
      })
      if (thread.status === "waiting_input") {
        await broadcastToUserSafe(ctx.userId, {
          type: WS_EVENTS.UNREAD_BUMP,
          userId: ctx.userId,
          channelId,
        })
      }
    }
    return writeJSON({ stopped: true, thread: failed ? queries.communityWorkThread.toWorkThreadSummary(failed) : null })
  }

  const dispatched = await dispatchWorkCommand(ctx.env, thread.machineId, {
    type: "work:stop",
    channelId,
    turnId: thread.activeTurnId,
  })
  if (!dispatched.ok || dispatched.data.sent === 0) {
    const failed = await queries.communityWorkThread.failWorkTurn(db, {
      channelId,
      ownerUserId: ctx.userId,
      turnId: thread.activeTurnId,
      error: "Stopped while machine offline",
    })
    if (failed) {
      await broadcastToUserSafe(ctx.userId, {
        type: WS_EVENTS.WORK_THREAD_UPDATED,
        channelId,
        thread: queries.communityWorkThread.toWorkThreadSummary(failed),
      })
      if (thread.status === "waiting_input") {
        await broadcastToUserSafe(ctx.userId, {
          type: WS_EVENTS.UNREAD_BUMP,
          userId: ctx.userId,
          channelId,
        })
      }
    }
    return writeJSON({ stopped: true, thread: failed ? queries.communityWorkThread.toWorkThreadSummary(failed) : null })
  }
  return writeJSON({ stopped: true, thread: queries.communityWorkThread.toWorkThreadSummary(thread) })
})
