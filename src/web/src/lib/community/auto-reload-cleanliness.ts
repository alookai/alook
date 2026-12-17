import type { CommunityDbRegistry } from "@/lib/community-db/collections"
import { hasPersistedOrFailedForumTitleDrafts } from "./forum-title-draft"
import { hasAnyComposerAttachmentSession } from "./messages/composer-attachment-session"
import { hasUnsentComposerDrafts } from "./messages/composer-draft"

export function isCommunityAccountCleanForAutoReload(
  registry: Pick<CommunityDbRegistry, "runtime">,
  hasPendingWorkRestores: () => boolean,
): boolean {
  if (hasAnyComposerAttachmentSession()) return false
  if (hasUnsentComposerDrafts()) return false
  if (hasPersistedOrFailedForumTitleDrafts()) return false
  if (hasPendingWorkRestores()) return false
  if (registry.runtime.ui.get().pendingReply !== null) return false
  const entries = registry.runtime.messageStream.get().entries
  for (const entry of entries.values()) {
    if (entry.state.outboxByNonce.size > 0) return false
  }
  return true
}
