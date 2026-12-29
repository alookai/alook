import { isDesktop, isMobile, tauriInvoke } from "@alook/shared"

export type NativeUnreadBadgePayload = {
  count: number
  hasUnread: boolean
}

type TauriInvokeFn = (cmd: string, args?: Record<string, unknown>) => Promise<unknown>

type TauriBadgeWindow = Window & {
  __TAURI__?: {
    core?: {
      invoke?: TauriInvokeFn
    }
  }
}

type PendingBadgeUpdate = {
  payload: NativeUnreadBadgePayload
  key: string
  force: boolean
}

type InvokeBadgeCache = {
  lastAppliedKey: string | null
  unsupported: boolean
  pending: PendingBadgeUpdate | null
  draining: Promise<void> | null
}

function createBadgeCache(): InvokeBadgeCache {
  return {
    lastAppliedKey: null,
    unsupported: false,
    pending: null,
    draining: null,
  }
}

const invokeCaches = new WeakMap<TauriInvokeFn, InvokeBadgeCache>()
const fallbackCache: InvokeBadgeCache = createBadgeCache()

function currentInvokeRef(): TauriInvokeFn | null {
  if (typeof window === "undefined") return null
  const invoke = (window as TauriBadgeWindow).__TAURI__?.core?.invoke
  return typeof invoke === "function" ? invoke : null
}

function getCache(): InvokeBadgeCache {
  const invokeRef = currentInvokeRef()
  if (!invokeRef) return fallbackCache
  let cache = invokeCaches.get(invokeRef)
  if (!cache) {
    cache = createBadgeCache()
    invokeCaches.set(invokeRef, cache)
  }
  return cache
}

export function normalizeNativeUnreadBadge(
  input: NativeUnreadBadgePayload,
): NativeUnreadBadgePayload {
  const count = Number.isFinite(input.count) && input.count > 0
    ? Math.floor(input.count)
    : 0
  return {
    count,
    hasUnread: count > 0 || Boolean(input.hasUnread),
  }
}

function isUnsupportedBadgeCommandError(error: unknown): boolean {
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

function startDrain(cache: InvokeBadgeCache): Promise<void> {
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
          await tauriInvoke("set_unread_badge", next.payload)
          cache.lastAppliedKey = next.key
        } catch (error) {
          if (isUnsupportedBadgeCommandError(error)) {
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

export async function syncNativeUnreadBadge(
  input: NativeUnreadBadgePayload,
  options?: { force?: boolean },
): Promise<void> {
  if (!isDesktop() && !isMobile()) return
  const cache = getCache()
  if (cache.unsupported) return
  const normalized = normalizeNativeUnreadBadge(input)
  const key = `${normalized.count}:${normalized.hasUnread ? 1 : 0}`
  const force = Boolean(options?.force)
  cache.pending = {
    payload: normalized,
    key,
    force: Boolean(cache.pending?.force) || force,
  }
  const active = cache.draining ?? startDrain(cache)
  await active
}

export async function clearNativeUnreadBadge(): Promise<void> {
  await syncNativeUnreadBadge({ count: 0, hasUnread: false }, { force: true })
}
