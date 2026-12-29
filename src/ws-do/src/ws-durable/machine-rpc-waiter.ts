export interface PendingRpcWaiter<T> {
  resolve: (outcome: RpcWaiterOutcome<T>) => void
  timer: ReturnType<typeof setTimeout>
}

export type RpcWaiterOutcome<T> =
  | { ok: true; frame: T }
  | { ok: false; code: "machine_offline" | "unsupported" | "timeout" }

const MAX_PENDING_RPC_WAITERS = 64
const registeredWaiterMaps = new Set<Map<string, PendingRpcWaiter<never>>>()

export function createMachineRpcWaiterMap<T>(): Map<string, PendingRpcWaiter<T>> {
  const map = new Map<string, PendingRpcWaiter<T>>()
  registeredWaiterMaps.add(map as unknown as Map<string, PendingRpcWaiter<never>>)
  return map
}

export function waitForMachineRpcFrame<T>(
  waiters: Map<string, PendingRpcWaiter<T>>,
  key: string,
  dispatch: () => { sent: number; unsupported: number },
  timeoutMs: number,
): Promise<RpcWaiterOutcome<T>> {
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
      settle(outcome)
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
  waiters: Map<string, PendingRpcWaiter<T>>,
  key: string,
  frame: T,
): void {
  const waiter = waiters.get(key)
  if (!waiter) return
  waiter.resolve({ ok: true, frame })
}

export function failAllMachineRpcWaiters(
  code: "machine_offline" | "timeout" = "machine_offline",
): void {
  for (const waiters of registeredWaiterMaps) {
    for (const [key, waiter] of [...waiters.entries()]) {
      clearTimeout(waiter.timer)
      waiters.delete(key)
      waiter.resolve({ ok: false, code })
    }
  }
}
