import { isDesktop, isMobile, tauriInvoke } from "@alook/shared"
import { createCoalescedTauriInvoker } from "./tauri-coalesced-invoke"

export type NativeUnreadBadgePayload = {
  count: number
  hasUnread: boolean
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

const enqueueBadgeSync = createCoalescedTauriInvoker<NativeUnreadBadgePayload>({
  createExtra: () => undefined,
  deliver: async (payload) => {
    await tauriInvoke("set_unread_badge", payload)
  },
})

export async function syncNativeUnreadBadge(
  input: NativeUnreadBadgePayload,
  options?: { force?: boolean },
): Promise<void> {
  if (!isDesktop() && !isMobile()) return
  const normalized = normalizeNativeUnreadBadge(input)
  const key = `${normalized.count}:${normalized.hasUnread ? 1 : 0}`
  await enqueueBadgeSync(normalized, key, Boolean(options?.force))
}

export async function clearNativeUnreadBadge(): Promise<void> {
  await syncNativeUnreadBadge({ count: 0, hasUnread: false }, { force: true })
}
