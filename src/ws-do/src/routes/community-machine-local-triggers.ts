import { createDb, queries } from "@alook/shared/db"
import {
  LOCAL_TRIGGERS_REQUEST_MAX_BYTES,
  LocalTriggerCommandSchema,
} from "@alook/shared"
import { readBoundedJsonRequest } from "../community-browser-event-ingress"
import { decodePathSegment, type RouterContext } from "../router-context"

export async function handleMachineLocalTriggers({
  request,
  env,
  url,
}: RouterContext): Promise<Response | null> {
  const match = url.pathname.match(/^\/community-machine\/by-id\/([^/]+)\/local-triggers$/)
  if (!match || request.method !== "POST") return null
  const machineId = decodePathSegment(match[1])
  if (!machineId) return Response.json({ error: "invalid machineId" }, { status: 400 })
  const input = await readBoundedJsonRequest(request, LOCAL_TRIGGERS_REQUEST_MAX_BYTES)
  const payload = LocalTriggerCommandSchema.safeParse(input.ok ? input.value : null)
  if (!payload.success) return Response.json({ error: "invalid request" }, { status: 400 })
  try {
    const doNames = await queries.communityMachine.getActiveDoNamesForMachine(
      createDb(env.DB),
      machineId,
    )
    let sawUnsupported = false
    for (const name of doNames) {
      const stub = env.WS_DO.get(env.WS_DO.idFromName("community-machine:" + name))
      const response = await stub.fetch(
        new Request("http://internal/local-triggers", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(payload.data),
        }),
      )
      if (!response.ok) continue
      const result = (await response.json()) as {
        ok?: boolean
        code?: string
        frame?: unknown
      }
      if (result.ok) {
        return Response.json(result)
      }
      if (result.code === "unsupported") sawUnsupported = true
      if (result.code === "timeout") {
        return Response.json(result, { status: 504 })
      }
    }
    return Response.json(
      { ok: false, code: sawUnsupported ? "unsupported" : "machine_offline" },
      { status: 409 },
    )
  } catch {
    return Response.json({ error: "Local triggers dispatch unavailable" }, { status: 503 })
  }
}
