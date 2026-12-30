"use client"

import { community_shell_loading } from "#paraglide/messages/community_shell_loading"
import { AlookLoading } from "@/components/brand/alook-loading/alook-loading"

export function CommunityConnectingIndicator({ titleId }: { titleId?: string }) {
  return (
    <div
      role="status"
      aria-label={community_shell_loading()}
      aria-live="polite"
      aria-atomic="true"
      className="community-ws-connecting-loader"
    >
      <div
        id={titleId}
        aria-hidden="true"
        data-connecting-motion=""
        className="flex h-36 w-44 items-center justify-center sm:h-40 sm:w-48"
      >
        <AlookLoading size={192} className="scale-90 sm:scale-100" />
      </div>
    </div>
  )
}
