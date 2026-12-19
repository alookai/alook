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

export function hasFailedForumTitleDraftWrite(forumChannelId?: string): boolean {
  if (forumChannelId !== undefined) return failedForumTitleWriteChannels.has(forumChannelId)
  return failedForumTitleWriteChannels.size > 0
}

export function clearFailedForumTitleDraftWrites(): void {
  if (failedForumTitleWriteChannels.size === 0) return
  failedForumTitleWriteChannels.clear()
  notifyAutoReloadBlockerChanged()
}
