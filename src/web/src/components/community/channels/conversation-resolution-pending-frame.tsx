"use client"

import { community_channels_loading_conversation } from "#paraglide/messages/community_channels_loading_conversation"
import { community_channels_loading_forum } from "#paraglide/messages/community_channels_loading_forum"
import { community_channels_loading_thread } from "#paraglide/messages/community_channels_loading_thread"
import type { ReactNode } from "react"
import { UnresolvedMainSkeleton } from "../shell/unresolved-main-skeleton"
import { ChannelHeaderSkeleton } from "./channel-header"
import { MessageListSkeleton } from "@/components/community/messages/list/message-list-view"
import { ForumViewSkeleton } from "./forum/forum-view-skeleton"
import { ComposerSkeleton } from "../messages/composer/composer"
import {
  ConversationFooterShell,
  ConversationFooterSlotProvider,
} from "../messages/composer/conversation-footer-shell"
import {
  PendingSkeletonHostContext,
  usePendingSkeletonHost,
  usePendingSkeletonSettlement,
} from "@/hooks/use-pending-skeleton-host"
import { tid } from "@/lib/community/testids"

/** Inert main-area placeholder used until canonical route metadata proves the subtype. */
export function ConversationResolutionPendingFrame({
  subtype = "unknown",
  embedded = false,
}: {
  subtype?: "unknown" | "text" | "forum" | "thread"
  embedded?: boolean
} = {}) {
  const Body = embedded ? "div" : "main"
  if (subtype === "forum") {
    return (
      <>
        <ChannelHeaderSkeleton kind="forum" />
        <Body
          data-testid={embedded ? undefined : tid.conversationResolutionPending}
          aria-busy={embedded ? undefined : true}
          aria-label={embedded ? undefined : community_channels_loading_forum()}
          data-community-conversation-subtype="forum"
          className="flex min-h-0 min-w-0 flex-1 flex-col"
        >
          <ForumViewSkeleton />
        </Body>
      </>
    )
  }
  if (subtype === "text" || subtype === "thread") {
    return (
      <>
        <ChannelHeaderSkeleton kind={subtype} />
        <Body
          data-slot="community-conversation-surface"
          data-testid={embedded ? undefined : tid.conversationResolutionPending}
          aria-busy={embedded ? undefined : true}
          aria-label={
            embedded
              ? undefined
              : subtype === "thread"
                ? community_channels_loading_thread()
                : community_channels_loading_conversation()
          }
          data-community-conversation-subtype={subtype}
          className="relative isolate flex min-h-0 min-w-0 flex-1 flex-col"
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
                <MessageListSkeleton />
              </div>
            </div>
            <ConversationFooterShell className="relative z-1">
              <ComposerSkeleton />
            </ConversationFooterShell>
          </ConversationFooterSlotProvider>
        </Body>
      </>
    )
  }
  return (
    <main
      data-testid={tid.conversationResolutionPending}
      aria-busy="true"
      aria-label={community_channels_loading_conversation()}
      data-community-conversation-subtype="unknown"
      className="flex min-h-0 min-w-0 flex-1 flex-col"
    >
      <UnresolvedMainSkeleton />
      <span className="sr-only">{community_channels_loading_conversation()}</span>
    </main>
  )
}

function HydratedSettlementBoundary({
  scopeKey,
  active,
  settleIfUnclaimed,
  children,
}: {
  scopeKey: string
  active: boolean
  settleIfUnclaimed: (expectedScopeKey: string) => void
  children: ReactNode
}) {
  usePendingSkeletonSettlement(scopeKey, active, settleIfUnclaimed)
  return <>{children}</>
}

export function PendingSkeletonHost({
  scopeKey,
  hydrated,
  contentReady = false,
  pendingFallback,
  children,
}: {
  scopeKey: string
  hydrated: boolean
  contentReady?: boolean
  pendingFallback: ReactNode
  children: (controls: {
    suppressSuspenseFallback: boolean
    settleOnError: () => void
    wrapHydrated: (node: ReactNode) => ReactNode
  }) => ReactNode
}) {
  const {
    showPendingShell,
    hideHydratedContent,
    hostValue,
    settleIfUnclaimed,
    settleNow,
  } = usePendingSkeletonHost(scopeKey, hydrated, contentReady)

  const settleOnError = () => {
    settleNow(scopeKey)
  }
  const wrapHydrated = (node: ReactNode) => (
    <HydratedSettlementBoundary
      scopeKey={scopeKey}
      active={hideHydratedContent}
      settleIfUnclaimed={settleIfUnclaimed}
    >
      {node}
    </HydratedSettlementBoundary>
  )

  return (
    <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
      {showPendingShell ? (
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          {pendingFallback}
        </div>
      ) : null}
      {hydrated ? (
        <PendingSkeletonHostContext.Provider value={hostValue}>
          <div
            aria-hidden={hideHydratedContent || undefined}
            inert={hideHydratedContent || undefined}
            className={hideHydratedContent
              ? "pointer-events-none invisible absolute inset-0 flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
              : "flex min-h-0 min-w-0 flex-1 flex-col"}
          >
            {children({
              suppressSuspenseFallback: hideHydratedContent,
              settleOnError,
              wrapHydrated,
            })}
          </div>
        </PendingSkeletonHostContext.Provider>
      ) : null}
    </div>
  )
}
