import { createDb, queries } from "@alook/shared/db"
import { ImCommandSchema } from "@alook/shared"
import { readBoundedJsonRequest } from "../community-browser-event-ingress"
import { decodePathSegment, type RouterContext } from "../router-context"
import {
  fanOutStrictGatedMachineCommand,
  fanOutSyncMachineRpc,
} from "./machine-command-forwarding"

const IM_COMMAND_MAX_BYTES = 16 * 1024

export async function handleMachineIm({ request, env, url }: RouterContext): Promise<Response | null> {
  const postMatch = url.pathname.match(/^\/community-machine\/by-id\/([^/]+)\/im$/)
  if (postMatch && request.method === "POST") {
    const machineId = decodePathSegment(postMatch[1])
    if (!machineId) return Response.json({ error: "invalid machineId" }, { status: 400 })
    const input = await readBoundedJsonRequest(request, IM_COMMAND_MAX_BYTES)
    const payload = ImCommandSchema.safeParse(input.ok ? input.value : null)
    if (!payload.success) return Response.json({ error: "invalid request" }, { status: 400 })
    const wait = url.searchParams.get("wait") === "1"
    try {
      const doNames = await queries.communityMachine.getActiveDoNamesForMachine(createDb(env.DB), machineId)
      const isEmailWaitCommand =
        payload.data.type === "email:connect" || payload.data.type === "email:approve_send"
      if (wait && (payload.data.type === "im:qr_start" || isEmailWaitCommand)) {
        return await fanOutSyncMachineRpc(env, doNames, "/im?wait=1", payload.data)
      }

      return Response.json(await fanOutStrictGatedMachineCommand(env, doNames, "/im", payload.data))
    } catch {
      return Response.json({ error: "IM dispatch unavailable" }, { status: 503 })
    }
  }

  const getMatch = url.pathname.match(/^\/community-machine\/by-id\/([^/]+)\/im-qr-status$/)
  if (getMatch && request.method === "GET") {
    const machineId = decodePathSegment(getMatch[1])
    const triggerId = url.searchParams.get("triggerId")?.trim()
    if (!machineId || !triggerId) {
      return Response.json({ error: "invalid request" }, { status: 400 })
    }
    try {
      const doNames = await queries.communityMachine.getActiveDoNamesForMachine(createDb(env.DB), machineId)
      for (const name of doNames) {
        const stub = env.WS_DO.get(env.WS_DO.idFromName("community-machine:" + name))
        const response = await stub.fetch(
          new Request(`http://internal/im-qr-status?triggerId=${encodeURIComponent(triggerId)}`),
        )
        if (!response.ok) continue
        const body = (await response.json()) as { state: unknown }
        if (body.state) return Response.json(body)
      }
      return Response.json({ state: null })
    } catch {
      return Response.json({ error: "IM QR status unavailable" }, { status: 503 })
    }
  }

  const capMatch = url.pathname.match(/^\/community-machine\/by-id\/([^/]+)\/capabilities$/)
  if (capMatch && request.method === "GET") {
    const machineId = decodePathSegment(capMatch[1])
    if (!machineId) return Response.json({ error: "invalid machineId" }, { status: 400 })
    try {
      const doNames = await queries.communityMachine.getActiveDoNamesForMachine(createDb(env.DB), machineId)
      let online = false
      let emailOAuth = false
      for (const name of doNames) {
        const stub = env.WS_DO.get(env.WS_DO.idFromName("community-machine:" + name))
        const res = await stub.fetch(new Request("http://internal/capabilities"))
        if (!res.ok) continue
        const body = (await res.json()) as { online?: unknown; emailOAuth?: unknown }
        online = online || Boolean(body.online)
        emailOAuth = emailOAuth || Boolean(body.emailOAuth)
      }
      return Response.json({ online, emailOAuth })
    } catch {
      return Response.json({ error: "machine capabilities unavailable" }, { status: 503 })
    }
  }

  return null
}
