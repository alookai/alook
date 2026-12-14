import { HostRuntimeUpdateStatusFrameSchema, WS_EVENTS } from "@alook/shared"
import { createDb, queries } from "@alook/shared/db"
import type { CommunityMachineIdentity, WsDurableContext } from "./internal"
import { notifyUserDO } from "./presence-typing"

export async function handleRuntimeUpdateStatusFrame(
  context: WsDurableContext,
  parsed: unknown,
  identity: CommunityMachineIdentity,
): Promise<boolean> {
  if (!parsed || typeof parsed !== "object" || (parsed as { type?: unknown }).type !== "runtime_update_status") {
    return false
  }
  const input = HostRuntimeUpdateStatusFrameSchema.safeParse(parsed)
  if (!input.success) return true
  const frame = input.data
  try {
    const db = createDb(context.env.DB)
    const epoch = await queries.communityMachineSession.transitionMachineSessionEpoch(db, {
      type: "renew",
      epoch: identity,
    })
    if (epoch.type === "stale_epoch") return true
    await notifyUserDO(context, identity.userId, {
      type: WS_EVENTS.RUNTIME_UPDATE_STATUS,
      requestId: frame.requestId,
      machineId: identity.machineId,
      runtimeId: frame.runtimeId,
      status: frame.status,
      ...(frame.previousVersion !== undefined ? { previousVersion: frame.previousVersion } : {}),
      ...(frame.newVersion !== undefined ? { newVersion: frame.newVersion } : {}),
      ...(frame.errorCode !== undefined ? { errorCode: frame.errorCode } : {}),
      ...(frame.errorMessage !== undefined ? { errorMessage: frame.errorMessage } : {}),
    })
  } catch {
    context.log.warn("runtime update status broadcast failed", {
      machineId: identity.machineId,
      runtimeId: frame.runtimeId,
    })
  }
  return true
}
