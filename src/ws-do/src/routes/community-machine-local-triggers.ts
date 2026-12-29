import { createDb, queries } from "@alook/shared/db"
import { LOCAL_TRIGGERS_REQUEST_MAX_BYTES, LocalTriggerCommandSchema } from "@alook/shared"
import { readBoundedJsonRequest } from "../community-browser-event-ingress"
import { decodePathSegment, type RouterContext } from "../router-context"
import { fanOutSyncMachineRpc } from "./machine-command-forwarding"

const LOCAL_TRIGGERS_ROUTE_RE = /^\/community-machine\/by-id\/([^/]+)\/local-triggers$/

export async function handleMachineLocalTriggers({
  request,
  env,
  url,
}: RouterContext): Promise<Response | null> {
  const match = url.pathname.match(LOCAL_TRIGGERS_ROUTE_RE)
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
    return await fanOutSyncMachineRpc(env, doNames, "/local-triggers", payload.data)
  } catch {
    return Response.json({ ok: false, code: "unavailable" }, { status: 503 })
  }
}
