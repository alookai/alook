"use client"

import { createPreloadableLazy } from "@/lib/preloadable-lazy"
import { InboxUnreadsSkeleton, preloadInboxWorkThreadCard } from "./inbox-deck-placeholders"

const inboxPopoverLazy = createPreloadableLazy(
  () => import("./community-inbox-popover").then((mod) => mod.InboxPopover),
  () => <InboxUnreadsSkeleton />,
)

export const LazyInboxPopover = inboxPopoverLazy.Component
export function preloadInboxPopover(): void {
  void inboxPopoverLazy.preload().catch(() => undefined)
  preloadInboxWorkThreadCard()
}
