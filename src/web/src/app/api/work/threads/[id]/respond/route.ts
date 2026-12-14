import { NextRequest } from "next/server"
import { RespondWorkInputSchema, WORK_LOCAL_MACHINE_HEADER, WS_EVENTS } from "@alook/shared"
import { queries } from "@alook/shared/db"
import { withAuth } from "@/lib/middleware/auth-policy"
import { humanAuthPolicy } from "@/lib/middleware/auth"
import { writeError, writeJSON } from "@/lib/middleware/helpers"
import { parseJsonBody } from "@/lib/middleware/route-guards"
import { getPrimaryDb } from "@/lib/db"
import { broadcastToUserSafe } from "@/lib/community/server/fanout.server"
import { dispatchWorkCommand } from "@/lib/community/server/work-thread.server"

export const POST = withAuth(humanAuthPolicy, async (req: NextRequest, ctx) => {
  const channelId = ctx.params?.id
  if (!channelId) return writeError("missing thread id", 400)
  const [body, bodyErr] = await parseJsonBody<unknown>(req)
  if (bodyErr) return bodyErr
  const parsed = RespondWorkInputSchema.safeParse(body)
  if (!parsed.success) {
    return writeError(parsed.error.issues[0]?.message ?? "Invalid response payload", 400)
  }
  const db = getPrimaryDb(ctx.env.DB)
  const thread = await queries.communityWorkThread.getWorkThreadForOwner(db, ctx.userId, channelId)
  if (!thread) return writeError("work thread not found", 404)
  if (!thread.machineId) return writeError("Work thread has no bound machine", 409)
  if (!thread.activeTurnId || thread.activeTurnId !== parsed.data.turnId) {
    return writeError("Turn is no longer active", 409)
  }

  const localMachineHeader = req.headers.get(WORK_LOCAL_MACHINE_HEADER)?.trim() || null
  const wantsLocalDispatch = parsed.data.localDispatched === true && localMachineHeader === thread.machineId
  if (wantsLocalDispatch) {
    const machine = await queries.communityMachine.getMachineByIdForUser(db, ctx.userId, thread.machineId)
    if (!machine) return writeError("machine not found", 404)
    if (localMachineHeader === machine.id) {
      const updated = await queries.communityWorkThread.setWorkThreadWaitingInput(db, {
        channelId,
        machineId: machine.id,
        turnId: parsed.data.turnId,
        waiting: false,
      })
      if (!updated) {
        return writeError("Turn is no longer active", 409)
      }
      await dispatchWorkCommand(ctx.env, machine.id, {
        type: "work:respond",
        channelId,
        turnId: parsed.data.turnId,
        requestId: parsed.data.requestId,
        ...(parsed.data.optionId !== undefined ? { optionId: parsed.data.optionId } : {}),
        ...(parsed.data.text !== undefined ? { text: parsed.data.text } : {}),
        ...(parsed.data.approved !== undefined ? { approved: parsed.data.approved } : {}),
        skipDaemonForward: true,
      })
      await broadcastToUserSafe(ctx.userId, {
        type: WS_EVENTS.WORK_THREAD_UPDATED,
        channelId,
        thread: {
          ...queries.communityWorkThread.toWorkThreadSummary(updated),
          pendingInput: null,
          sessionPhase: "running",
        },
      })
      await broadcastToUserSafe(ctx.userId, {
        type: WS_EVENTS.UNREAD_BUMP,
        userId: ctx.userId,
        channelId,
      })
      return writeJSON({ ok: true, localDispatched: true })
    }
  }

  const dispatched = await dispatchWorkCommand(ctx.env, thread.machineId, {
    type: "work:respond",
    channelId,
    turnId: parsed.data.turnId,
    requestId: parsed.data.requestId,
    ...(parsed.data.optionId !== undefined ? { optionId: parsed.data.optionId } : {}),
    ...(parsed.data.text !== undefined ? { text: parsed.data.text } : {}),
    ...(parsed.data.approved !== undefined ? { approved: parsed.data.approved } : {}),
  })
  if (!dispatched.ok || dispatched.data.sent === 0) {
    return writeError("Target machine is offline", 503)
  }
  return writeJSON({ ok: true, localDispatched: false })
})
