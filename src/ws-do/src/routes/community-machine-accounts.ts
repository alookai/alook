import { createDb, queries } from "@alook/shared/db"
import { MACHINE_ACCOUNTS_REQUEST_MAX_BYTES, MachineAccountsManageCommandSchema } from "@alook/shared"
import { readBoundedJsonRequest } from "../community-browser-event-ingress"
import { decodePathSegment, type RouterContext } from "../router-context"
import { fanOutStrictGatedMachineCommand } from "./machine-command-forwarding"

export async function handleMachineAccounts({ request, env, url }: RouterContext): Promise<Response | null> {
  const match = url.pathname.match(/^\/community-machine\/by-id\/([^/]+)\/accounts$/)
  if (!match || request.method !== "POST") return null
  const machineId = decodePathSegment(match[1])
  if (!machineId) return Response.json({ error: "invalid machineId" }, { status: 400 })
  const input = await readBoundedJsonRequest(request, MACHINE_ACCOUNTS_REQUEST_MAX_BYTES)
  const payload = MachineAccountsManageCommandSchema.safeParse(input.ok ? input.value : null)
  if (!payload.success) return Response.json({ error: "invalid request" }, { status: 400 })
  try {
    const doNames = await queries.communityMachine.getActiveDoNamesForMachine(createDb(env.DB), machineId)
    return Response.json(
      await fanOutStrictGatedMachineCommand(env, doNames, "/accounts", payload.data, { singleSocket: true }),
    )
  } catch {
    return Response.json({ error: "accounts dispatch unavailable" }, { status: 503 })
  }
}
