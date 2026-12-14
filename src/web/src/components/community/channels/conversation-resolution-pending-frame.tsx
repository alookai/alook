import { UnresolvedMainSkeleton } from "../shell/unresolved-main-skeleton"
import { ChannelHeaderSkeleton } from "./channel-header"
import { MessageListSkeleton } from "@/components/community/messages/list/message-list-view"
import { ForumViewSkeleton } from "./forum/forum-view-skeleton"
import { ComposerSkeleton } from "../messages/composer/composer"
import { tid } from "@/lib/community/testids"

/** Inert main-area placeholder used until canonical route metadata proves the subtype. */
export function ConversationResolutionPendingFrame({
  subtype = "unknown",
}: {
  subtype?: "unknown" | "text" | "forum" | "thread"
} = {}) {
  if (subtype === "forum") {
    return (
      <>
        <ChannelHeaderSkeleton kind="forum" />
        <main
          data-testid={tid.conversationResolutionPending}
          aria-busy="true"
          aria-label="Loading forum"
          data-community-conversation-subtype="forum"
          className="flex min-h-0 min-w-0 flex-1 flex-col"
        >
          <ForumViewSkeleton />
        </main>
      </>
    )
  }
  if (subtype === "text" || subtype === "thread") {
    return (
      <>
        <ChannelHeaderSkeleton kind={subtype} />
        <main
          data-testid={tid.conversationResolutionPending}
          aria-busy="true"
          aria-label={subtype === "thread" ? "Loading thread" : "Loading conversation"}
          data-community-conversation-subtype={subtype}
          className="flex min-h-0 min-w-0 flex-1 flex-col"
        >
          <MessageListSkeleton />
          <ComposerSkeleton />
        </main>
      </>
    )
  }
  return (
    <main
      data-testid={tid.conversationResolutionPending}
      aria-busy="true"
      aria-label="Resolving conversation"
      data-community-conversation-subtype="unknown"
      className="flex min-h-0 min-w-0 flex-1 flex-col"
    >
      <UnresolvedMainSkeleton />
      <span className="sr-only">Resolving conversation</span>
    </main>
  )
}
