import { notifyAutoReloadBlockerChanged } from "@/lib/service-worker/auto-reload-guard"

const FORUM_TITLE_DRAFT_PREFIX = "c-forum-title:"
const failedForumTitleWriteChannels = new Set<string>()

export function forumTitleDraftKey(forumChannelId: string): string {
  return `${FORUM_TITLE_DRAFT_PREFIX}${forumChannelId}`
}

export function readForumTitleDraft(forumChannelId: string): string {
  if (typeof window === "undefined") return ""
  try {
    return window.sessionStorage.getItem(forumTitleDraftKey(forumChannelId)) ?? ""
  } catch {
    return ""
  }
}

export function writeForumTitleDraft(forumChannelId: string, value: string): void {
  if (typeof window === "undefined") return
  try {
    const key = forumTitleDraftKey(forumChannelId)
    if (value) {
      window.sessionStorage.setItem(key, value)
      failedForumTitleWriteChannels.delete(forumChannelId)
      notifyAutoReloadBlockerChanged()
    } else {
      window.sessionStorage.removeItem(key)
      failedForumTitleWriteChannels.delete(forumChannelId)
    }
  } catch {
    if (value) {
      failedForumTitleWriteChannels.add(forumChannelId)
      notifyAutoReloadBlockerChanged()
    } else {
      failedForumTitleWriteChannels.delete(forumChannelId)
    }
  }
}

export function hasFailedForumTitleDraftWrite(forumChannelId?: string): boolean {
  if (forumChannelId !== undefined) return failedForumTitleWriteChannels.has(forumChannelId)
  return failedForumTitleWriteChannels.size > 0
}

export function hasPersistedOrFailedForumTitleDrafts(): boolean {
  if (failedForumTitleWriteChannels.size > 0) return true
  if (typeof window === "undefined") return true
  try {
    const storage = window.sessionStorage
    if (!storage || typeof storage.length !== "number" || typeof storage.key !== "function" || typeof storage.getItem !== "function") {
      return true
    }
    for (let i = 0; i < storage.length; i += 1) {
      const key = storage.key(i)
      if (!key || !key.startsWith(FORUM_TITLE_DRAFT_PREFIX)) continue
      const raw = storage.getItem(key)
      if (raw !== null && raw.trim().length > 0) return true
    }
    return false
  } catch {
    return true
  }
}

export function clearFailedForumTitleDraftWrites(): void {
  failedForumTitleWriteChannels.clear()
}
