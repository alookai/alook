import { community_channels_loading_conversation } from "#paraglide/messages/community_channels_loading_conversation"
import { UnresolvedMainSkeleton } from "../shell/unresolved-main-skeleton"

export function ChannelLoadingFrame() {
  return (
    <div
      aria-busy="true"
      aria-label={community_channels_loading_conversation()}
      className="flex min-h-0 min-w-0 flex-1 flex-col"
    >
      <UnresolvedMainSkeleton />
      <span className="sr-only">{community_channels_loading_conversation()}</span>
    </div>
  )
}
