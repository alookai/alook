import { NextRequest } from "next/server"
import { queries } from "@alook/shared/db"
import { withAuth } from "@/lib/middleware/auth-policy"
import { humanAuthPolicy } from "@/lib/middleware/auth"
import { writeError, writeJSON } from "@/lib/middleware/helpers"
import { getPrimaryDb } from "@/lib/db"
import { fetchLiveWorkTurn } from "@/lib/community/server/work-thread.server"

export const GET = withAuth(humanAuthPolicy, async (_req: NextRequest, ctx) => {
  const channelId = ctx.params?.id
  if (!channelId) return writeError("missing thread id", 400)
  const db = getPrimaryDb(ctx.env.DB)
  const thread = await queries.communityWorkThread.getWorkThreadForOwner(db, ctx.userId, channelId)
  if (!thread) return writeError("work thread not found", 404)
  const live = thread.machineId && (thread.status === "running" || thread.status === "waiting_input")
    ? await fetchLiveWorkTurn(ctx.env, thread.machineId, channelId)
    : null
  return writeJSON({
    thread: queries.communityWorkThread.toWorkThreadSummary(thread),
    live,
  })
})
