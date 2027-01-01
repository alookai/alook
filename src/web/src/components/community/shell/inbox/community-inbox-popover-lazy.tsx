"use client"

import { home_preview_inbox } from "#paraglide/messages/home_preview_inbox"
import type { ComponentProps } from "react"
import { createPreloadableLazy } from "@/lib/preloadable-lazy"
import { cn } from "@/lib/utils"
import styles from "./community-inbox-popover.module.css"
import { InboxUnreadsSkeleton } from "./inbox-deck-placeholders"

const inboxPopoverLazy = createPreloadableLazy(
  () => import("./community-inbox-popover").then((mod) => mod.InboxPopover),
  () => <InboxUnreadsSkeleton />,
  { stage: "Inbox", displayLabel: home_preview_inbox },
)

export function LazyInboxPopover(props: ComponentProps<typeof inboxPopoverLazy.Component>) {
  return (
    <inboxPopoverLazy.Component
      {...props}
      loadControl={{
        ...props.loadControl,
        wrapStatus: props.loadControl?.wrapStatus ?? (status => (
          <div
            data-slot="inbox-load-status"
            className={cn(
              "pointer-events-auto flex min-h-36 flex-col items-center justify-center rounded-3xl px-4 py-6 text-card-foreground",
              styles.deckCard,
            )}
          >
            {status}
          </div>
        )),
      }}
    />
  )
}

export function preloadInboxPopover(): void {
  void inboxPopoverLazy.preload().catch(() => undefined)
}

export function isInboxPopoverLoaded(): boolean {
  return inboxPopoverLazy.isLoaded()
}
