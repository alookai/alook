import { NextRequest } from "next/server"
import { UpdateWorkThreadSchema, WS_EVENTS, queries } from "@alook/shared"
import { withAuth } from "@/lib/middleware/auth-policy"
import { humanAuthPolicy } from "@/lib/middleware/auth"
import { writeError, writeJSON } from "@/lib/middleware/helpers"
import { parseJsonBody } from "@/lib/middleware/route-guards"
import { getPrimaryDb } from "@/lib/db"
import { broadcastToUserSafe } from "@/lib/community/server/fanout.server"
import { scheduleWorkSessionClose } from "@/lib/community/server/work-thread.server"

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
  const updated = await queries.communityWorkThread.updateWorkThreadMeta(db, ctx.userId, channelId, parsed.data)
  if (!updated) return writeError("work thread not found", 404)
  if (parsed.data.archived === true) {
    scheduleWorkSessionClose(ctx.env, updated.machineId, channelId)
  }
  const summary = queries.communityWorkThread.toWorkThreadSummary(updated)
  await broadcastToUserSafe(ctx.userId, {
    type: WS_EVENTS.WORK_THREAD_UPDATED,
    channelId: summary.channelId,
    thread: summary,
  })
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
  ])
  return new Response(null, { status: 204 })
})
