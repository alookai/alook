"use client"

import { createPreloadableLazy } from "@/lib/preloadable-lazy"

const inboxPopoverLazy = createPreloadableLazy(
  () => import("./community-inbox-popover").then((mod) => mod.InboxPopover),
)

export const LazyInboxPopover = inboxPopoverLazy.Component
export function preloadInboxPopover(): void {
  void inboxPopoverLazy.preload().catch(() => undefined)
}
