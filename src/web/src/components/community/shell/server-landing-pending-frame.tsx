import { community_shell_loading_server } from "#paraglide/messages/community_shell_loading_server"
import { UnresolvedMainSkeleton } from "./unresolved-main-skeleton"

export function ServerLandingPendingFrame() {
  return (
    <main
      aria-busy="true"
      aria-label={community_shell_loading_server()}
      className="flex min-h-0 min-w-0 flex-1 flex-col"
    >
      <UnresolvedMainSkeleton />
    </main>
  )
}
