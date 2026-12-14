import { NextRequest } from "next/server"
import { CreateWorkProjectSchema } from "@alook/shared"
import { queries } from "@alook/shared/db"
import { withAuth } from "@/lib/middleware/auth-policy"
import { humanAuthPolicy } from "@/lib/middleware/auth"
import { writeError, writeJSON } from "@/lib/middleware/helpers"
import { parseJsonBody } from "@/lib/middleware/route-guards"
import { getPrimaryDb } from "@/lib/db"

export const GET = withAuth(humanAuthPolicy, async (_req: NextRequest, ctx) => {
  const db = getPrimaryDb(ctx.env.DB)
  const projects = await queries.communityWorkThread.listWorkProjectsForOwner(db, ctx.userId)
  return writeJSON({ projects })
})

export const POST = withAuth(humanAuthPolicy, async (req: NextRequest, ctx) => {
  const [body, bodyErr] = await parseJsonBody<unknown>(req)
  if (bodyErr) return bodyErr
  const parsed = CreateWorkProjectSchema.safeParse(body)
  if (!parsed.success) {
    return writeError(parsed.error.issues[0]?.message ?? "Invalid project payload", 400)
  }
  const db = getPrimaryDb(ctx.env.DB)
  const machine = await queries.communityMachine.getMachineByIdForUser(db, ctx.userId, parsed.data.machineId)
  if (!machine) return writeError("machine not found", 404)
  const project = await queries.communityWorkThread.upsertWorkProject(db, ctx.userId, parsed.data)
  return writeJSON({ project }, 201)
})
