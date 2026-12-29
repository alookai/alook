import { createDb, queries } from "@alook/shared/db"
import {
  LocalTriggerResultFrameSchema,
  type LocalTriggerCommand,
  type LocalTriggerResultFrame,
} from "@alook/shared"
import type { CommunityMachineIdentity, WsDurableContext } from "./internal"

const LOCAL_TRIGGERS_WAIT_TIMEOUT_MS = 15_000

interface PendingLocalTriggerWaiter {
  resolve: (frame: LocalTriggerResultFrame | null) => void
  timer: ReturnType<typeof setTimeout>
}

const pendingLocalTriggerWaiters = new Map<string, PendingLocalTriggerWaiter>()

function waiterKey(botId: string, requestId: string): string {
  return `${botId}:${requestId}`
}

export async function waitForLocalTriggers(
  command: LocalTriggerCommand,
  dispatch: () => { sent: number; unsupported: number },
  timeoutMs = LOCAL_TRIGGERS_WAIT_TIMEOUT_MS,
): Promise<
  | { ok: true; frame: LocalTriggerResultFrame }
  | { ok: false; code: "machine_offline" | "unsupported" | "timeout" }
> {
  const key = waiterKey(command.botId, command.requestId)
  let resolveWaiter!: (frame: LocalTriggerResultFrame | null) => void
  const promise = new Promise<LocalTriggerResultFrame | null>((resolve) => {
    resolveWaiter = resolve
  })
  const timer = setTimeout(() => {
    pendingLocalTriggerWaiters.delete(key)
    resolveWaiter(null)
  }, timeoutMs)
  pendingLocalTriggerWaiters.set(key, {
    resolve: (frame) => {
      clearTimeout(timer)
      pendingLocalTriggerWaiters.delete(key)
      resolveWaiter(frame)
    },
    timer,
  })
  const receipt = dispatch()
  if (receipt.sent === 0) {
    clearTimeout(timer)
    pendingLocalTriggerWaiters.delete(key)
    return { ok: false, code: receipt.unsupported > 0 ? "unsupported" : "machine_offline" }
  }
  const frame = await promise
  return frame ? { ok: true, frame } : { ok: false, code: "timeout" }
}

export async function handleLocalTriggersResultFrame(
  context: WsDurableContext,
  parsed: unknown,
  identity: CommunityMachineIdentity,
): Promise<boolean> {
  if (
    !parsed
    || typeof parsed !== "object"
    || (parsed as { type?: unknown }).type !== "local_triggers_result"
  ) {
    return false
  }
  const input = LocalTriggerResultFrameSchema.safeParse(parsed)
  if (!input.success) return true
  try {
    const db = createDb(context.env.DB)
    const bot = await queries.communityBot.getBotOwnedBy(db, input.data.botId, identity.userId)
    if (bot?.machineId !== identity.machineId) return true
    const epoch = await queries.communityMachineSession.transitionMachineSessionEpoch(db, {
      type: "renew",
      epoch: identity,
    })
    if (epoch.type === "stale_epoch") return true
    const waiter = pendingLocalTriggerWaiters.get(waiterKey(input.data.botId, input.data.requestId))
    waiter?.resolve(input.data)
  } catch {
    context.log.warn("local triggers result frame unavailable", { machineId: identity.machineId })
  }
  return true
}
