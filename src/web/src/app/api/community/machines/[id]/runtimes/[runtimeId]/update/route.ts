import { NextResponse, type NextRequest } from "next/server"
import { isKnownRuntimeId } from "@alook/shared"
import { queries } from "@alook/shared/db"
import { withAuth } from "@/lib/middleware/auth-policy"
import { getDb } from "@/lib/db"
import { pushMachineRuntimeUpdate } from "@/lib/community/bots/bot-push"
import { humanAuthPolicy } from "@/lib/middleware/auth"
import { writeError, writeJSON } from "@/lib/middleware/helpers"

const BEARER_TOKEN_RE = /^\s*Bearer\s+(\S+)/i

const ownerHumanRuntimeUpdatePolicy = {
  ...humanAuthPolicy,
  preflight(req: NextRequest) {
    const authHeader = req.headers.get("Authorization")
    const token = authHeader ? BEARER_TOKEN_RE.exec(authHeader)?.[1] : null
    if (token && (token.startsWith("cmk_") || token.startsWith("crk_"))) {
      return NextResponse.json({ error: "forbidden: owner human session required" }, { status: 403 })
    }
    return humanAuthPolicy.preflight?.(req) ?? null
  },
}

export const POST = withAuth(ownerHumanRuntimeUpdatePolicy, async (_request, ctx) => {
  if (ctx.user?.isBot) {
    return writeError("forbidden: bots cannot update runtimes", 403)
  }
  const machineId = ctx.params?.id as string | undefined
  const runtimeId = ctx.params?.runtimeId as string | undefined
  if (!machineId) return writeError("machine id is required", 400)
  if (!runtimeId || !isKnownRuntimeId(runtimeId)) {
    return writeJSON({ error: "unsupported runtime", code: "UNSUPPORTED_RUNTIME" }, 400)
  }

  const machine = await queries.communityMachine.getMachineByIdForUser(
    getDb(ctx.env.DB),
    ctx.userId,
    machineId,
  )
  if (!machine) return writeError("machine not found", 404)
  if (machine.status !== "online") {
    return writeError("machine is offline — bring its daemon online before updating", 409)
  }
  const runtime = machine.availableRuntimes.find((entry) => entry.id === runtimeId)
  if (!runtime) {
    return writeJSON({ error: "runtime not found on machine", code: "RUNTIME_NOT_FOUND" }, 404)
  }
  if (runtime.updateCapability && runtime.updateCapability !== "supported") {
    return writeJSON({ error: "runtime cannot be updated automatically", code: "RUNTIME_UPDATE_UNSUPPORTED" }, 409)
  }

  const requestId = crypto.randomUUID()
  const result = await pushMachineRuntimeUpdate(ctx.env, machineId, { requestId, runtimeId })
  if (result.deliveryError) {
    return writeError("could not deliver the runtime update command", 503)
  }
  if (result.sent === 0) {
    return result.unsupported > 0
      ? writeJSON({ error: "update this daemon before remote runtime updates are available", code: "DAEMON_UPDATE_REQUIRED" }, 409)
      : writeError("machine is offline — bring its daemon online before updating", 409)
  }
  return writeJSON({ dispatched: true, requestId, machineId, runtimeId }, 202)
})
