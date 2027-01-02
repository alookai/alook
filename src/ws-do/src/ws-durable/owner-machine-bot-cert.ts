import { createDb, queries } from "@alook/shared/db"
import {
  OwnerBotCertMachineFrameSchema, isBotMessageCertScopes, type OwnerBotCertHostCommand,
} from "@alook/shared/owner-auth"
import type { CommunityMachineIdentity, WsDurableContext } from "./internal"

export const AUTH_MACHINE_ID_HEADER = "x-alook-authenticated-machine-id"
export const MACHINE_BOT_CERT_INGEST_PATH = "/internal/owner-security/machine-cert-request"

export async function handleOwnerBotCertMachineFrame(
  context: WsDurableContext, parsed: unknown, identity: CommunityMachineIdentity,
): Promise<void> {
  const checked = OwnerBotCertMachineFrameSchema.safeParse(parsed)
  if (!checked.success) return context.log.warn("owner_bot_cert_frame_rejected", { machineId: identity.machineId })
  const frame = checked.data
  if (frame.type === "owner:bot_cert_renew" && (
    frame.currentCert.ownerUserId !== identity.userId || !isBotMessageCertScopes(frame.currentCert.allowedScopes)
  )) return context.log.warn("owner_bot_cert_renew_scope_rejected", { machineId: identity.machineId })
  try {
    const stub = context.env.WS_DO.get(context.env.WS_DO.idFromName(`user:${identity.userId}`))
    const res = await stub.fetch(new Request(`http://internal${MACHINE_BOT_CERT_INGEST_PATH}`, {
      method: "POST", body: JSON.stringify(frame),
      headers: {
        "content-type": "application/json", "x-alook-owner-user-id": identity.userId,
        [AUTH_MACHINE_ID_HEADER]: identity.machineId,
      },
    }))
    await res.body?.cancel().catch(() => {})
  } catch (err) {
    context.log.warn("owner_bot_cert_forward_failed", { machineId: identity.machineId, err: String(err) })
  }
}

export async function deliverOwnerBotCertCommandToMachine(
  context: WsDurableContext, ownerUserId: string, machineId: string, command: OwnerBotCertHostCommand,
): Promise<{ sent: number; unsupported: number }> {
  const db = createDb(context.env.DB)
  if (!(await queries.communityMachine.getMachineByIdForUser(db, ownerUserId, machineId))) {
    return { sent: 0, unsupported: 0 }
  }
  const doNames = await queries.communityMachine.getActiveDoNamesForMachine(db, machineId)
  let sent = 0
  let unsupported = 0
  const body = JSON.stringify(command)
  for (const doName of doNames) {
    try {
      const stub = context.env.WS_DO.get(context.env.WS_DO.idFromName(`community-machine:${doName}`))
      const res = await stub.fetch(new Request("http://internal/owner-bot-cert", {
        method: "POST", headers: { "content-type": "application/json" }, body, signal: AbortSignal.timeout(4_000),
      }))
      const data = res.ok
        ? ((await res.json().catch(() => null)) as { sent?: number; unsupported?: number } | null)
        : (await res.body?.cancel().catch(() => {}), null)
      sent += data?.sent ?? 0
      unsupported += data?.unsupported ?? 0
    } catch {}
  }
  return { sent, unsupported }
}
