"use client"

import { community_channels_dm_loading_aria } from "#paraglide/messages/community_channels_dm_loading_aria"
import { DmHeaderSkeleton } from "./dm-header-skeleton"
import { MessageList } from "@/components/community/messages/list/message-list"
import { ComposerSkeleton } from "@/components/community/messages/composer/composer"
import {
  ConversationFooterShell,
  ConversationFooterSlotProvider,
} from "@/components/community/messages/composer/conversation-footer-shell"

export function DmLoadingFrame({ reserveBackSlot = true }: { reserveBackSlot?: boolean }) {
  return (
    <>
      <DmHeaderSkeleton onBack={reserveBackSlot ? () => {} : undefined} />
      <main
        className="relative isolate flex min-h-0 min-w-0 flex-1 flex-col"
        aria-busy="true"
        aria-label={community_channels_dm_loading_aria()}
      >
        <ConversationFooterSlotProvider reserveAccessorySlot>
          <div
            data-slot="community-message-list-clip"
            className="relative z-1 flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
          >
            <div
              data-slot="community-message-list-keyboard-layer"
              className="flex min-h-0 min-w-0 flex-1 flex-col"
            >
              <MessageList channel="" messages={[]} loading onOpenThread={() => {}} variant="dm" />
            </div>
          </div>
          <ConversationFooterShell className="relative z-1">
            <ComposerSkeleton />
          </ConversationFooterShell>
        </ConversationFooterSlotProvider>
      </main>
    </>
  )
}
