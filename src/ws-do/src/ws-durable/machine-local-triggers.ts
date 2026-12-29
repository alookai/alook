import { createDb, queries } from "@alook/shared/db"
import {
  LocalTriggerResultFrameSchema,
  type LocalTriggerCommand,
  type LocalTriggerResultFrame,
} from "@alook/shared"
import type { CommunityMachineIdentity, WsDurableContext } from "./internal"
import {
  resolveMachineRpcWaiter,
  waitForMachineRpcFrame,
  type RpcWaiterOutcome,
} from "./machine-rpc-waiter"

const LOCAL_TRIGGERS_WAIT_TIMEOUT_MS = 12_000

function waiterKey(botId: string, requestId: string): string {
  return `local_triggers:${botId}:${requestId}`
}

export function waitForLocalTriggers(
  context: WsDurableContext,
  command: LocalTriggerCommand,
  dispatch: () => { sent: number; unsupported: number },
  timeoutMs = LOCAL_TRIGGERS_WAIT_TIMEOUT_MS,
): Promise<RpcWaiterOutcome<LocalTriggerResultFrame>> {
  return waitForMachineRpcFrame(
    context,
    waiterKey(command.botId, command.requestId),
    dispatch,
    timeoutMs,
  )
}

export async function handleLocalTriggersResultFrame(
  context: WsDurableContext,
  parsed: unknown,
  identity: CommunityMachineIdentity,
): Promise<boolean> {
  if (!parsed || typeof parsed !== "object") return false
  if ((parsed as { type?: unknown }).type !== "local_triggers_result") return false
  const input = LocalTriggerResultFrameSchema.safeParse(parsed)
  if (!input.success) return true
  const frame = input.data
  try {
    const db = createDb(context.env.DB)
    const bot = await queries.communityBot.getBotOwnedBy(db, frame.botId, identity.userId)
    if (bot?.machineId !== identity.machineId) return true
    const lease = await queries.communityMachineSession.transitionMachineSessionEpoch(db, {
      type: "renew",
      epoch: identity,
    })
    if (lease.type !== "transitioned") return true
  } catch {
    context.log.warn("local triggers result frame unavailable", {
      machineId: identity.machineId,
    })
    return true
  }
  resolveMachineRpcWaiter(context, waiterKey(frame.botId, frame.requestId), frame)
  return true
}
