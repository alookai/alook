"use client"
import { useAtom, useCreateAtom } from "@tanstack/react-store";
import { useLayoutEffect } from "react"


import { Inbox } from "@/components/icons/lucide";
import { NumberTicker } from "@/components/ui/number-ticker"
import styles from "./inbox-unread-indicator.module.css"

export const INBOX_IDENTITY_ACTION_CLASS_NAME = "group/inbox-identity inline-flex h-auto min-h-10 w-fit max-w-full min-w-0 shrink cursor-pointer items-center justify-start gap-2 overflow-visible px-2.5 py-1.5 text-left text-sm whitespace-normal focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:min-h-8"
export const INBOX_IDENTITY_STICKER_STYLE = { rotate: "-1deg" } as const

export function useRetainedInboxCount(count: number) {
  const [lastCount, setLastCount] = useAtom(useCreateAtom(count))
  useLayoutEffect(() => {
    if (count > 0) setLastCount(count)
  }, [count, setLastCount])
  return count > 0 ? count : lastCount
}

export function InboxUnreadOverflowIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true" data-slot="inbox-unread-ellipsis">
      <circle cx="3" cy="8" r="1.5" />
      <circle cx="8" cy="8" r="1.5" />
      <circle cx="13" cy="8" r="1.5" />
    </svg>
  )
}

export function InboxDeckCountPill({ count }: { count: number }) {
  const displayCount = useRetainedInboxCount(count)
  if (count <= 0) return null
  const label = `${count} unread ${count === 1 ? "message" : "messages"}`
  return (
    <span
      role="img"
      aria-label={label}
      data-slot="inbox-card-unread-count"
      className="inline-flex h-6 min-w-6 shrink-0 items-center justify-center rounded-full bg-foreground/7 px-2 text-xs font-medium leading-none tabular-nums text-muted-foreground dark:bg-white/8"
    >
      {displayCount > 99 ? <InboxUnreadOverflowIcon /> : displayCount}
    </span>
  )
}

export function InboxUnreadIndicator({ count, fallbackCount = 0, partial = false, open, descriptionId, description, showOverflowCount = false }: {
  count: number
  partial?: boolean
  open: boolean
  descriptionId?: string
  description?: string
  showOverflowCount?: boolean
  fallbackCount?: number
}) {
  const total = count || fallbackCount
  const displayCount = useRetainedInboxCount(total)
  const overflow = displayCount > 99
  return (
    <>
      <span id={descriptionId} className="sr-only">{description ?? (count > 0 ? `${count}${partial ? "+" : ""} unread conversations or requests` : "No unread items")}</span>
      <span className={`${styles.indicator} ${styles.motion}`} data-unread={total > 0 && !open} data-count={count} data-partial={partial} aria-hidden="true" data-slot="inbox-unread-indicator">
        <span className={`${styles.circle} ${styles.countMotion}`} data-slot="inbox-unread-circle">
          {overflow && showOverflowCount ? <span data-slot="inbox-unread-overflow-count">99+</span> : overflow || partial ? <InboxUnreadOverflowIcon /> : <NumberTicker value={displayCount} duration={220} />}
        </span>
        <span className={`${styles.icon} ${styles.iconMotion}`}><Inbox className="size-4" /></span>
      </span>
    </>
  )
}
