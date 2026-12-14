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
  const { type: _, ...rest } = input.data
  try {
    const epoch = await queries.communityMachineSession.transitionMachineSessionEpoch(
      createDb(context.env.DB),
      { type: "renew", epoch: identity },
    )
    if (epoch.type === "stale_epoch") return true
    await notifyUserDO(context, identity.userId, {
      ...rest,
      type: WS_EVENTS.RUNTIME_UPDATE_STATUS,
      machineId: identity.machineId,
    })
  } catch {
    context.log.warn("runtime update status broadcast failed", {
      machineId: identity.machineId,
      runtimeId: rest.runtimeId,
    })
  }
  return true
}
