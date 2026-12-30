export type TauriInvokeFn = (cmd: string, args?: Record<string, unknown>) => Promise<unknown>

type TauriInvokeWindow = Window & {
  __TAURI__?: {
    core?: {
      invoke?: TauriInvokeFn
    }
  }
}

export function currentTauriInvoke(): TauriInvokeFn | null {
  if (typeof window === "undefined") return null
  const invoke = (window as TauriInvokeWindow).__TAURI__?.core?.invoke
  return typeof invoke === "function" ? invoke : null
}

export function isUnsupportedTauriCommandError(error: unknown): boolean {
  const message = typeof error === "string"
    ? error
    : error instanceof Error
      ? error.message
      : ""
  const lower = message.toLowerCase()
  return lower.includes("not found")
    || lower.includes("not allowed")
    || lower.includes("unknown command")
}

type PendingItem<TItem> = {
  item: TItem
  key: string
  force: boolean
}

type CoalescedCache<TItem, TExtra> = {
  lastAppliedKey: string | null
  unsupported: boolean
  pending: PendingItem<TItem> | null
  draining: Promise<void> | null
  extra: TExtra
}

export function createCoalescedTauriInvoker<TItem, TExtra = undefined>(options: {
  createExtra: () => TExtra
  deliver: (item: TItem, extra: TExtra) => Promise<void>
}) {
  const makeCache = (): CoalescedCache<TItem, TExtra> => ({
    lastAppliedKey: null,
    unsupported: false,
    pending: null,
    draining: null,
    extra: options.createExtra(),
  })

  const invokeCaches = new WeakMap<TauriInvokeFn, CoalescedCache<TItem, TExtra>>()
  const fallbackCache = makeCache()

  const getCache = (): CoalescedCache<TItem, TExtra> => {
    const invokeRef = currentTauriInvoke()
    if (!invokeRef) return fallbackCache
    let cache = invokeCaches.get(invokeRef)
    if (!cache) {
      cache = makeCache()
      invokeCaches.set(invokeRef, cache)
    }
    return cache
  }

  const startDrain = (cache: CoalescedCache<TItem, TExtra>): Promise<void> => {
    let completed = false
    const run = (async () => {
      try {
        while (cache.pending && !cache.unsupported) {
          const next = cache.pending
          cache.pending = null
          if (!next.force && cache.lastAppliedKey === next.key) {
            continue
          }
          try {
            await options.deliver(next.item, cache.extra)
            cache.lastAppliedKey = next.key
          } catch (error) {
            if (isUnsupportedTauriCommandError(error)) {
              cache.unsupported = true
              cache.pending = null
              return
            }
            cache.lastAppliedKey = null
          }
        }
      } finally {
        completed = true
        cache.draining = null
      }
    })()
    if (!completed) {
      cache.draining = run
    }
    return run
  }

  return async function enqueue(
    item: TItem,
    key: string,
    force = false,
  ): Promise<void> {
    const cache = getCache()
    if (cache.unsupported) return
    cache.pending = {
      item,
      key,
      force: Boolean(cache.pending?.force) || force,
    }
    const active = cache.draining ?? startDrain(cache)
    await active
  }
}
