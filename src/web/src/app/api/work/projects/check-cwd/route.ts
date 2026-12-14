import { NextRequest } from "next/server"
import { nanoid } from "nanoid"
import { CheckWorkCwdSchema } from "@alook/shared"
import { queries } from "@alook/shared/db"
import { withAuth } from "@/lib/middleware/auth-policy"
import { humanAuthPolicy } from "@/lib/middleware/auth"
import { writeError, writeJSON } from "@/lib/middleware/helpers"
import { parseJsonBody } from "@/lib/middleware/route-guards"
import { getPrimaryDb } from "@/lib/db"
import { dispatchWorkCommand, type WorkCwdCheckResponse } from "@/lib/community/server/work-thread.server"

export const POST = withAuth(humanAuthPolicy, async (req: NextRequest, ctx) => {
  const [body, bodyErr] = await parseJsonBody<unknown>(req)
  if (bodyErr) return bodyErr
  const parsed = CheckWorkCwdSchema.safeParse(body)
  if (!parsed.success) {
    return writeError(parsed.error.issues[0]?.message ?? "Invalid cwd check payload", 400)
  }
  const db = getPrimaryDb(ctx.env.DB)
  const machine = await queries.communityMachine.getMachineByIdForUser(db, ctx.userId, parsed.data.machineId)
  if (!machine) return writeError("machine not found", 404)

  const res = await dispatchWorkCommand<WorkCwdCheckResponse>(ctx.env, machine.id, {
    type: "work:check_cwd",
    requestId: nanoid(),
    cwd: parsed.data.cwd,
  })
  if (!res.ok) return writeError(res.error, res.status)
  return writeJSON(res.data)
})
