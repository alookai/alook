import { notifyAutoReloadBlockerChanged } from "@/lib/service-worker/auto-reload-guard"

const FORUM_TITLE_DRAFT_PREFIX = "c-forum-title:"
const FORUM_TITLE_DRAFT_DEBOUNCE_MS = 300
const failedForumTitleWriteChannels = new Set<string>()
const pendingForumTitleWrites = new Map<string, { value: string; timer: ReturnType<typeof setTimeout> }>()

export function forumTitleDraftKey(forumChannelId: string): string {
  return `${FORUM_TITLE_DRAFT_PREFIX}${forumChannelId}`
}

export function readForumTitleDraft(forumChannelId: string): string {
  const pending = pendingForumTitleWrites.get(forumChannelId)
  if (pending) return pending.value
  if (typeof window === "undefined") return ""
  try {
    return window.sessionStorage.getItem(forumTitleDraftKey(forumChannelId)) ?? ""
  } catch {
    return ""
  }
}

export function writeForumTitleDraft(forumChannelId: string, value: string): void {
  const pending = pendingForumTitleWrites.get(forumChannelId)
  if (pending) {
    clearTimeout(pending.timer)
    pendingForumTitleWrites.delete(forumChannelId)
  }
  if (typeof window === "undefined") return
  try {
    const key = forumTitleDraftKey(forumChannelId)
    if (value) window.sessionStorage.setItem(key, value)
    else window.sessionStorage.removeItem(key)
    if (failedForumTitleWriteChannels.delete(forumChannelId)) notifyAutoReloadBlockerChanged()
  } catch {
    if (value) {
      failedForumTitleWriteChannels.add(forumChannelId)
      notifyAutoReloadBlockerChanged()
    } else if (failedForumTitleWriteChannels.delete(forumChannelId)) {
      notifyAutoReloadBlockerChanged()
    }
  }
}

export function scheduleForumTitleDraftWrite(forumChannelId: string, value: string): void {
  const existing = pendingForumTitleWrites.get(forumChannelId)
  if (existing) clearTimeout(existing.timer)
  const timer = setTimeout(() => {
    const entry = pendingForumTitleWrites.get(forumChannelId)
    if (!entry || entry.timer !== timer) return
    pendingForumTitleWrites.delete(forumChannelId)
    writeForumTitleDraft(forumChannelId, entry.value)
  }, FORUM_TITLE_DRAFT_DEBOUNCE_MS)
  pendingForumTitleWrites.set(forumChannelId, { value, timer })
}

export function flushForumTitleDraft(forumChannelId: string): void {
  const pending = pendingForumTitleWrites.get(forumChannelId)
  if (!pending) return
  clearTimeout(pending.timer)
  pendingForumTitleWrites.delete(forumChannelId)
  writeForumTitleDraft(forumChannelId, pending.value)
}

export function hasFailedForumTitleDraftWrite(forumChannelId?: string): boolean {
  if (forumChannelId !== undefined) return failedForumTitleWriteChannels.has(forumChannelId)
  return failedForumTitleWriteChannels.size > 0
}

export function clearFailedForumTitleDraftWrites(): void {
  if (failedForumTitleWriteChannels.size === 0) return
  failedForumTitleWriteChannels.clear()
  notifyAutoReloadBlockerChanged()
}
