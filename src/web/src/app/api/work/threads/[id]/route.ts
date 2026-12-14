import { NextRequest } from "next/server"
import { UpdateWorkThreadSchema, WS_EVENTS } from "@alook/shared"
import { queries } from "@alook/shared/db"
import { withAuth } from "@/lib/middleware/auth-policy"
import { humanAuthPolicy } from "@/lib/middleware/auth"
import { writeError, writeJSON } from "@/lib/middleware/helpers"
import { parseJsonBody } from "@/lib/middleware/route-guards"
import { getPrimaryDb } from "@/lib/db"
import { broadcastToUserSafe } from "@/lib/community/server/fanout.server"
import { dispatchWorkCommand, scheduleWorkSessionClose } from "@/lib/community/server/work-thread.server"

export const PATCH = withAuth(humanAuthPolicy, async (req: NextRequest, ctx) => {
  const channelId = ctx.params?.id
  if (!channelId) return writeError("missing thread id", 400)
  const [body, bodyErr] = await parseJsonBody<unknown>(req)
  if (bodyErr) return bodyErr
  const parsed = UpdateWorkThreadSchema.safeParse(body)
  if (!parsed.success) {
    return writeError(parsed.error.issues[0]?.message ?? "Invalid thread update", 400)
  }
  const db = getPrimaryDb(ctx.env.DB)
  const result = await queries.communityWorkThread.updateWorkThreadMeta(db, ctx.userId, channelId, parsed.data)
  if (!result.ok) {
    if (result.reason === "thread_started") {
      return writeError("Cannot change agent after a thread has started", 400)
    }
    if (result.reason === "turn_active") {
      return writeError("Cannot change runtime while a turn is active", 409)
    }
    return writeError("work thread not found", 404)
  }
  let updated = result.thread
  if (parsed.data.archived === true) {
    const activeTurnId =
      (updated.status === "running" || updated.status === "waiting_input") && updated.activeTurnId
        ? updated.activeTurnId
        : result.previousActiveTurnId
    if (activeTurnId) {
      let closedOnMachine = false
      if (updated.machineId) {
        const dispatched = await dispatchWorkCommand(ctx.env, updated.machineId, {
          type: "work:session_close",
          channelId,
        })
        closedOnMachine = dispatched.ok && dispatched.data.sent > 0
      }
      if (!closedOnMachine) {
        const failed = await queries.communityWorkThread.failWorkTurn(db, {
          channelId,
          ownerUserId: ctx.userId,
          turnId: activeTurnId,
          error: "Thread archived while machine was offline",
        })
        if (failed) updated = failed
      }
    } else {
      scheduleWorkSessionClose(ctx.env, updated.machineId, channelId)
    }
  } else if (result.runtimeChanged) {
    scheduleWorkSessionClose(ctx.env, updated.machineId, channelId)
  }
  const summary = queries.communityWorkThread.toWorkThreadSummary(updated)
  await broadcastToUserSafe(ctx.userId, {
    type: WS_EVENTS.WORK_THREAD_UPDATED,
    channelId: summary.channelId,
    thread: summary,
  })
  if (parsed.data.archived !== undefined) {
    await broadcastToUserSafe(ctx.userId, {
      type: WS_EVENTS.UNREAD_BUMP,
      userId: ctx.userId,
      channelId: summary.channelId,
    })
  }
  return writeJSON({ thread: summary })
})

export const DELETE = withAuth(humanAuthPolicy, async (_req: NextRequest, ctx) => {
  const channelId = ctx.params?.id
  if (!channelId) return writeError("missing thread id", 400)
  const db = getPrimaryDb(ctx.env.DB)
  const existing = await queries.communityWorkThread.getWorkThreadForOwner(db, ctx.userId, channelId)
  if (!existing) return writeError("work thread not found", 404)
  const result = await queries.communityDeleteMedia.deleteChannelWithMedia(db, {
    channelId,
    serverId: null,
  })
  if (!result.deleted) return writeError("work thread not found", 404)
  scheduleWorkSessionClose(ctx.env, existing.machineId, channelId)
  await Promise.allSettled([
    broadcastToUserSafe(ctx.userId, {
      type: WS_EVENTS.CHANNEL_DELETE,
      serverId: null,
      channelId,
      parentChannelId: null,
    }),
    broadcastToUserSafe(ctx.userId, {
      type: WS_EVENTS.WORK_THREAD_UPDATED,
      channelId,
      thread: null,
      deleted: true,
    }),
    broadcastToUserSafe(ctx.userId, {
      type: WS_EVENTS.UNREAD_BUMP,
      userId: ctx.userId,
      channelId,
    }),
  ])
  return new Response(null, { status: 204 })
})
