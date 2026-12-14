import { NextRequest } from "next/server"
import { CreateWorkThreadSchema, WS_EVENTS } from "@alook/shared"
import { queries } from "@alook/shared/db"
import { withAuth } from "@/lib/middleware/auth-policy"
import { humanAuthPolicy } from "@/lib/middleware/auth"
import { writeError, writeJSON } from "@/lib/middleware/helpers"
import { parseJsonBody } from "@/lib/middleware/route-guards"
import { getPrimaryDb } from "@/lib/db"
import { broadcastToUserSafe } from "@/lib/community/server/fanout.server"

export const GET = withAuth(humanAuthPolicy, async (req: NextRequest, ctx) => {
  const includeArchived = req.nextUrl.searchParams.get("includeArchived") === "1"
  const db = getPrimaryDb(ctx.env.DB)
  const [projects, threads] = await Promise.all([
    queries.communityWorkThread.listWorkProjectsForOwner(db, ctx.userId),
    queries.communityWorkThread.listWorkThreadsForOwner(db, ctx.userId, { includeArchived }),
  ])
  return writeJSON({ projects, threads })
})

export const POST = withAuth(humanAuthPolicy, async (req: NextRequest, ctx) => {
  const [body, bodyErr] = await parseJsonBody<unknown>(req)
  if (bodyErr) return bodyErr
  const parsed = CreateWorkThreadSchema.safeParse(body)
  if (!parsed.success) {
    return writeError(parsed.error.issues[0]?.message ?? "Invalid thread payload", 400)
  }
  const db = getPrimaryDb(ctx.env.DB)
  const projectId: string | null = parsed.data.projectId ?? null
  let machineId: string | null = parsed.data.machineId ?? null
  let cwd: string | null = parsed.data.cwd ?? null
  let gitBranch: string | null = null

  if (projectId) {
    const project = await queries.communityWorkThread.getWorkProjectForOwner(db, ctx.userId, projectId)
    if (!project) return writeError("project not found", 404)
    machineId = project.machineId
    cwd = project.cwd
    gitBranch = project.gitBranch
  } else if (machineId) {
    const machine = await queries.communityMachine.getMachineByIdForUser(db, ctx.userId, machineId)
    if (!machine) return writeError("machine not found", 404)
  }

  const created = await queries.communityWorkThread.createWorkThread(db, ctx.userId, {
    projectId,
    machineId,
    cwd,
    gitBranch,
    title: parsed.data.title,
    runtime: parsed.data.runtime,
    model: parsed.data.model ?? null,
    effort: parsed.data.effort ?? null,
  })
  const summary = queries.communityWorkThread.toWorkThreadSummary(created)
  await broadcastToUserSafe(ctx.userId, {
    type: WS_EVENTS.WORK_THREAD_UPDATED,
    channelId: summary.channelId,
    thread: summary,
  })
  return writeJSON({ thread: summary }, 201)
})
