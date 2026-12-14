import { NextRequest } from "next/server"
import { UpdateWorkProjectSchema } from "@alook/shared"
import { queries } from "@alook/shared/db"
import { withAuth } from "@/lib/middleware/auth-policy"
import { humanAuthPolicy } from "@/lib/middleware/auth"
import { writeError, writeJSON } from "@/lib/middleware/helpers"
import { parseJsonBody } from "@/lib/middleware/route-guards"
import { getPrimaryDb } from "@/lib/db"

export const PATCH = withAuth(humanAuthPolicy, async (req: NextRequest, ctx) => {
  const projectId = ctx.params?.id
  if (!projectId) return writeError("missing project id", 400)
  const [body, bodyErr] = await parseJsonBody<unknown>(req)
  if (bodyErr) return bodyErr
  const parsed = UpdateWorkProjectSchema.safeParse(body)
  if (!parsed.success) {
    return writeError(parsed.error.issues[0]?.message ?? "Invalid project update", 400)
  }
  const db = getPrimaryDb(ctx.env.DB)
  const project = await queries.communityWorkThread.updateWorkProject(db, ctx.userId, projectId, parsed.data)
  if (!project) return writeError("project not found", 404)
  return writeJSON({ project })
})

export const DELETE = withAuth(humanAuthPolicy, async (_req: NextRequest, ctx) => {
  const projectId = ctx.params?.id
  if (!projectId) return writeError("missing project id", 400)
  const db = getPrimaryDb(ctx.env.DB)
  const deleted = await queries.communityWorkThread.deleteWorkProject(db, ctx.userId, projectId)
  if (!deleted) return writeError("project not found", 404)
  return new Response(null, { status: 204 })
})
