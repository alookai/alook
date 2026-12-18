"use client"

import { LoaderCircle } from "@/components/icons/lucide"
import { Button } from "@/components/ui/button"
import { tid } from "@/lib/community/testids"
import { cn } from "@/lib/utils"
import styles from "./community-inbox-popover.module.css"

export function InboxUnreadTriageCard({
  unreadCount,
  isActive,
  pending = false,
  error = null,
  onAccept,
  onDismiss,
  onMute,
}: {
  unreadCount: number
  isActive: boolean
  pending?: boolean
  error?: string | null
  onAccept?: () => void
  onDismiss?: () => void
  onMute?: () => void
}) {
  const buttonTabIndex = isActive ? undefined : -1
  return (
    <article
      data-testid={tid.inboxTriageCard}
      data-slot="inbox-deck-card"
      data-triage-card="true"
      aria-label={`You have ${unreadCount} unreads`}
      className={cn("relative flex h-full min-h-0 flex-col overflow-hidden rounded-3xl", styles.triageCardSurface)}
    >
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center px-6 pt-5 pb-3 text-center">
        <div
          aria-hidden="true"
          data-slot="inbox-triage-sticker"
          className={cn("mb-4 grid size-20 shrink-0 place-items-center select-none sm:mb-5 sm:size-22", styles.triageSticker)}
        >
          <span className="text-5xl leading-none">🤯</span>
        </div>

        <h3 className="font-heading text-xl font-bold leading-tight tracking-tight text-foreground tabular-nums text-balance sm:text-2xl">
          You have {unreadCount} unreads
        </h3>
        <p className="mt-2 max-w-[26ch] text-sm leading-relaxed text-muted-foreground text-balance">
          Want an agent to sort them out for you?
        </p>

        {error && (
          <p role="alert" className="mt-3 max-w-[30ch] rounded-xl bg-destructive/10 px-3 py-1.5 text-xs leading-snug text-destructive">
            {error}
          </p>
        )}
      </div>

      <footer data-slot="inbox-card-footer" className="flex shrink-0 flex-col items-center gap-2 px-4 pt-1 pb-4 sm:px-5">
        <div className="grid w-full grid-cols-2 gap-2">
          <Button
            type="button"
            variant="outline"
            size="lg"
            tabIndex={buttonTabIndex}
            disabled={pending}
            data-testid={tid.inboxTriageDismiss}
            onClick={onDismiss}
            className="h-11 w-full border-foreground/15 bg-background/95 hover:bg-card dark:border-foreground/20 dark:bg-foreground/10 dark:hover:bg-foreground/15 sm:h-10"
          >
            No
          </Button>
          <Button
            type="button"
            variant="default"
            size="lg"
            tabIndex={buttonTabIndex}
            disabled={pending || !onAccept}
            aria-busy={pending || undefined}
            data-testid={tid.inboxTriageAccept}
            onClick={onAccept}
            className="h-11 w-full sm:h-10"
          >
            {pending ? (
              <>
                <LoaderCircle aria-hidden="true" className="size-4 animate-spin motion-reduce:animate-none" />
                <span>Starting…</span>
              </>
            ) : "Yes"}
          </Button>
        </div>

        <Button
          type="button"
          variant="ghost"
          size="sm"
          tabIndex={buttonTabIndex}
          disabled={pending}
          data-testid={tid.inboxTriageMute}
          onClick={onMute}
          className="relative h-8 rounded-full px-3 text-xs font-medium text-muted-foreground after:absolute after:-inset-y-1.5 after:inset-x-0 hover:text-foreground sm:h-7 sm:after:hidden"
        >
          Don&apos;t remind me
        </Button>
      </footer>
    </article>
  )
}
