import type { CommunityDbRegistry } from "@/lib/community-db/collections"
import { hasFailedForumTitleDraftWrite } from "./forum-title-draft"
import { hasAnyComposerAttachmentSession } from "./messages/composer-attachment-session"
import { hasUnflushedComposerDrafts } from "./messages/composer-draft"

export function isCommunityAccountCleanForAutoReload(
  registry: Pick<CommunityDbRegistry, "runtime">,
): boolean {
  if (hasAnyComposerAttachmentSession()) return false
  if (hasUnflushedComposerDrafts()) return false
  if (hasFailedForumTitleDraftWrite()) return false
  if (registry.runtime.ui.get().pendingReply !== null) return false
  const entries = registry.runtime.messageStream.get().entries
  for (const entry of entries.values()) {
    for (const intent of entry.state.outboxByNonce.values()) {
      if (intent.status === "pending") return false
    }
  }
  return true
}
