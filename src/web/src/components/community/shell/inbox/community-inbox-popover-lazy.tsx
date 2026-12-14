"use client"

import { createPreloadableLazy } from "@/lib/preloadable-lazy"

const inboxPopoverLazy = createPreloadableLazy(
  () => import("../shell-overlays-bundle").then((mod) => mod.InboxPopover),
)

export const LazyInboxPopover = inboxPopoverLazy.Component
export function preloadInboxPopover(): void {
  void inboxPopoverLazy.preload().catch(() => undefined)
}
