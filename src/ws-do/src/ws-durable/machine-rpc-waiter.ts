import type { WsDurableContext } from "./internal"

interface PendingRpcWaiter<T> {
  resolve: (outcome: RpcWaiterOutcome<T>) => void
  timer: ReturnType<typeof setTimeout>
}

export type RpcWaiterOutcome<T> =
  | { ok: true; frame: T }
  | { ok: false; code: "machine_offline" | "unsupported" | "timeout" }

const MAX_PENDING_RPC_WAITERS = 64
const waitersByDo = new WeakMap<object, Map<string, PendingRpcWaiter<unknown>>>()

function getWaitersForDo(context: WsDurableContext, create: boolean) {
  const scope = context.ctx?.storage ?? context.ctx ?? context
  let waiters = waitersByDo.get(scope)
  if (!waiters && create) {
    waiters = new Map()
    waitersByDo.set(scope, waiters)
  }
  return waiters
}

export function waitForMachineRpcFrame<T>(
  context: WsDurableContext,
  key: string,
  dispatch: () => { sent: number; unsupported: number },
  timeoutMs: number,
): Promise<RpcWaiterOutcome<T>> {
  const waiters = getWaitersForDo(context, true)!
  const existing = waiters.get(key)
  if (existing) {
    clearTimeout(existing.timer)
    waiters.delete(key)
    existing.resolve({ ok: false, code: "timeout" })
  }
  if (waiters.size >= MAX_PENDING_RPC_WAITERS) {
    return Promise.resolve({ ok: false, code: "timeout" })
  }

  let settle!: (outcome: RpcWaiterOutcome<T>) => void
  const promise = new Promise<RpcWaiterOutcome<T>>((resolve) => {
    settle = resolve
  })
  const timer = setTimeout(() => {
    waiters.delete(key)
    settle({ ok: false, code: "timeout" })
  }, timeoutMs)
  waiters.set(key, {
    resolve: (outcome) => {
      clearTimeout(timer)
      waiters.delete(key)
      settle(outcome as RpcWaiterOutcome<T>)
    },
    timer,
  })

  const receipt = dispatch()
  if (receipt.sent === 0) {
    clearTimeout(timer)
    waiters.delete(key)
    return Promise.resolve({
      ok: false,
      code: receipt.unsupported > 0 ? "unsupported" : "machine_offline",
    })
  }
  return promise
}

export function resolveMachineRpcWaiter<T>(
  context: WsDurableContext,
  key: string,
  frame: T,
): void {
  const waiter = getWaitersForDo(context, false)?.get(key)
  if (!waiter) return
  waiter.resolve({ ok: true, frame })
}

export function failAllMachineRpcWaiters(
  context: WsDurableContext,
  code: "machine_offline" | "timeout" = "machine_offline",
): void {
  const waiters = getWaitersForDo(context, false)
  if (!waiters) return
  for (const [key, waiter] of [...waiters.entries()]) {
    clearTimeout(waiter.timer)
    waiters.delete(key)
    waiter.resolve({ ok: false, code })
  }
}
