"use client"

import { memo, useId, type Ref } from "react"
import { ChevronUpIcon, Inbox } from "@/components/icons/lucide"
import { NumberTicker } from "@/components/ui/number-ticker"
import type { Breakpoint } from "@/hooks/use-mobile"
import { tid } from "@/lib/community/testids"
import { cn } from "@/lib/utils"
import { InboxUnreadOverflowIcon } from "./inbox-unread-indicator"
import styles from "./inbox-dock-trigger.module.css"

type InboxDockState = "idle" | "unread" | "questions" | "open"

function resolveInboxDockState({
  open,
  unreadCount,
  todoCount,
}: {
  open: boolean
  unreadCount: number
  todoCount: number
}): InboxDockState {
  if (open) return "open"
  if (todoCount > 0) return "questions"
  if (unreadCount > 0) return "unread"
  return "idle"
}

function formatInboxQuestionCue(todoCount: number): string {
  return todoCount === 1 ? "1 question" : `${todoCount} questions`
}

export const InboxDockTrigger = memo(function InboxDockTrigger({
  breakpoint,
  hasUnread,
  unreadCount,
  unreadCountPartial = false,
  todoCount = 0,
  open = false,
  opening = false,
  ariaControls,
  buttonRef,
  onRequestFocus,
  onPrefetch,
  onOpenChange,
}: {
  breakpoint: Breakpoint
  hasUnread: boolean
  unreadCount?: number
  unreadCountPartial?: boolean
  todoCount?: number
  open?: boolean
  opening?: boolean
  ariaControls?: string
  buttonRef?: Ref<HTMLButtonElement>
  onRequestFocus?: () => void
  onPrefetch?: () => void
  onOpenChange?: (open: boolean) => void
}) {
  const descriptionId = useId()
  const mobile = breakpoint === "mobile"
  const effectiveUnreadCount = Math.max(0, unreadCount ?? (hasUnread ? 1 : 0))
  const effectivePartial = unreadCountPartial || (unreadCount === undefined && hasUnread)
  const effectiveTodoCount = Math.max(0, todoCount)
  const hasAttention = effectiveUnreadCount > 0 || effectiveTodoCount > 0
  const state = resolveInboxDockState({
    open,
    unreadCount: effectiveUnreadCount,
    todoCount: effectiveTodoCount,
  })
  const displayCount = effectiveUnreadCount > 0 ? effectiveUnreadCount : effectiveTodoCount
  const overflow = displayCount > 99 || effectivePartial
  const countText = displayCount > 99 ? "99+" : `${displayCount}${effectivePartial ? "+" : ""}`
  const baseLabel = mobile ? (open || opening ? "Close Inbox" : "Open Inbox") : "Inbox"
  const ariaLabel = effectiveTodoCount > 0 && !open
    ? effectiveUnreadCount > 0
      ? `${baseLabel}, ${formatInboxQuestionCue(effectiveTodoCount)}, ${countText} unread`
      : `${baseLabel}, ${formatInboxQuestionCue(effectiveTodoCount)}`
    : effectiveUnreadCount > 0 && !open
      ? `${baseLabel}, ${countText} unread`
      : baseLabel
  const srDescription = effectiveUnreadCount > 0
    ? `${countText} unread conversations or requests${effectiveTodoCount > 0 ? `, including ${formatInboxQuestionCue(effectiveTodoCount)}` : ""}`
    : effectiveTodoCount > 0
      ? `${formatInboxQuestionCue(effectiveTodoCount)} waiting for your response`
      : "No unread items"

  return (
    <button
      ref={buttonRef}
      type="button"
      data-slot="community-inbox-bar"
      data-testid={tid.inboxTrigger}
      data-inbox-dock-state={state}
      data-inbox-open={open ? "true" : undefined}
      aria-label={ariaLabel}
      aria-describedby={descriptionId}
      aria-controls={open ? ariaControls : undefined}
      aria-busy={opening || undefined}
      aria-expanded={open}
      aria-pressed={mobile ? open : undefined}
      onPointerEnter={onPrefetch}
      onFocus={onPrefetch}
      onClick={() => {
        onRequestFocus?.()
        onOpenChange?.(!open && !opening)
      }}
      className={cn(
        styles.bar,
        "focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset focus-visible:outline-none max-sm:after:absolute max-sm:after:inset-x-0 max-sm:after:-top-2 max-sm:after:bottom-0 max-sm:after:content-['']",
      )}
    >
      <span id={descriptionId} className="sr-only">{srDescription}</span>
      <span
        data-slot="inbox-dock-icon"
        className="grid w-7 shrink-0 place-items-center"
      >
        <Inbox
          aria-hidden="true"
          className={cn(
            "size-4 shrink-0",
            hasAttention || open ? "text-foreground" : "text-muted-foreground",
          )}
        />
      </span>
      <span className={cn(
        "shrink-0 text-sm leading-none tracking-tight",
        hasAttention || open ? "font-semibold text-foreground" : "font-medium text-foreground/85",
      )}>
        Inbox
      </span>
      {effectiveTodoCount > 0 && (
        <span
          data-slot="inbox-dock-question-cue"
          className={cn(styles.questionCue, "truncate text-xs font-medium leading-none text-muted-foreground")}
        >
          · {formatInboxQuestionCue(effectiveTodoCount)}
        </span>
      )}
      <span
        data-slot="inbox-unread-indicator"
        data-count={String(effectiveUnreadCount)}
        data-unread={hasAttention && !open ? "true" : "false"}
        data-partial={effectivePartial ? "true" : "false"}
        className="ml-auto flex shrink-0 items-center gap-1"
      >
        {hasAttention ? (
          <span
            data-slot="inbox-unread-circle"
            aria-hidden="true"
            className={styles.countPill}
          >
            {displayCount > 99
              ? "99+"
              : overflow
                ? <InboxUnreadOverflowIcon />
                : <NumberTicker value={displayCount} duration={220} />}
          </span>
        ) : (
          <span
            aria-hidden="true"
            className={cn(styles.shortcutHint, "hidden font-mono text-muted-foreground/65 sm:inline-flex")}
          >
            ⌘I
          </span>
        )}
        <span
          data-slot="inbox-dock-chevron"
          className="grid w-11 shrink-0 place-items-center sm:w-7"
        >
          <ChevronUpIcon
            aria-hidden="true"
            className={cn(
              styles.chevron,
              "size-3.5 shrink-0",
              hasAttention || open ? "text-muted-foreground" : "text-muted-foreground/60",
            )}
          />
        </span>
      </span>
    </button>
  )
})
