"use client"

import { memo, useCallback, useId, type Ref } from "react"
import * as m from "#paraglide/messages"
import { Inbox } from "@/components/icons/lucide"
import { IconButton } from "@/components/ui/icon-button"
import { NumberTicker } from "@/components/ui/number-ticker"
import { useDesktopPrimaryPointerToggle } from "@/hooks/community/use-desktop-primary-pointer-toggle"
import { isPrimaryUnmodifiedPointerDown } from "@/lib/analytics-foundation"
import type { Breakpoint } from "@/hooks/use-mobile"
import { tid } from "@/lib/community/testids"
import { cn } from "@/lib/utils"
import { InboxUnreadOverflowIcon, useRetainedInboxCount } from "./inbox-unread-indicator"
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
  return todoCount === 1
    ? m.community_shell_inbox_dock_question_one()
    : m.community_shell_inbox_dock_question_many({ count: todoCount })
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
  onOpenPointerDown,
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
  onOpenPointerDown?: () => void
  onOpenChange?: (open: boolean) => void
}) {
  const descriptionId = useId()
  const mobile = breakpoint === "mobile"
  const toggleInbox = useCallback(() => {
    onRequestFocus?.()
    onOpenChange?.(!open && !opening)
  }, [onOpenChange, onRequestFocus, open, opening])
  const { onPointerDown: handlePointerDown, onClick: handleClick } = useDesktopPrimaryPointerToggle({
    disabled: mobile,
    onPrefetch,
    onToggle: toggleInbox,
  })
  const effectiveUnreadCount = Math.max(0, unreadCount ?? (hasUnread ? 1 : 0))
  const effectivePartial = unreadCountPartial || (unreadCount === undefined && hasUnread)
  const effectiveTodoCount = Math.max(0, todoCount)
  const total = effectiveUnreadCount || effectiveTodoCount
  const retainedCount = useRetainedInboxCount(total)
  const hasAttention = total > 0
  const showCount = hasAttention && !open
  const state = resolveInboxDockState({
    open,
    unreadCount: effectiveUnreadCount,
    todoCount: effectiveTodoCount,
  })
  const overflow = retainedCount > 99
  const countText = total > 99 ? "99+" : `${total}${effectivePartial ? "+" : ""}`
  const baseLabel = mobile
    ? (open || opening ? m.community_shell_inbox_close_label() : m.community_messages_route_open_inbox())
    : m.home_preview_inbox()
  const questionCue = effectiveTodoCount > 0 ? formatInboxQuestionCue(effectiveTodoCount) : ""
  const ariaLabel = effectiveTodoCount > 0 && !open
    ? effectiveUnreadCount > 0
      ? m.community_shell_inbox_dock_aria_questions_unread({
          baseLabel,
          questions: questionCue,
          count: countText,
        })
      : m.community_shell_inbox_dock_aria_questions({ baseLabel, questions: questionCue })
    : effectiveUnreadCount > 0 && !open
      ? m.community_shell_inbox_dock_aria_unread({ baseLabel, count: countText })
      : baseLabel
  const questions = effectiveTodoCount > 0
    ? m.community_shell_inbox_dock_questions_waiting({ questions: questionCue })
    : ""
  const srDescription = effectiveUnreadCount > 0
    ? (questions
      ? m.community_shell_inbox_dock_unread_with_questions({ count: countText, questions })
      : m.community_shell_inbox_unread_sr_count({ count: countText }))
    : questions || m.community_shell_inbox_no_unread_items()

  return (
    <IconButton
      variant="ghost"
      size="icon-sm"
      tooltip={
        open || opening
          ? null
          : questions
            ? m.community_shell_inbox_tooltip_with_desc({ description: srDescription })
            : m.home_preview_inbox()
      }
      ref={buttonRef}
      type="button"
      data-slot="community-inbox-action"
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
      onPointerDown={(event) => {
        if (!open && !opening && isPrimaryUnmodifiedPointerDown(event)) onOpenPointerDown?.()
        handlePointerDown(event)
      }}
      onTouchStart={onPrefetch}
      onFocus={onPrefetch}
      onClick={handleClick}
      className={cn(
        styles.trigger,
        "w-auto gap-0 rounded-full border-0 bg-transparent p-0 hover:bg-transparent focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none dark:hover:bg-transparent",
        hasAttention || open ? "text-foreground" : "text-muted-foreground hover:text-foreground aria-expanded:text-foreground",
      )}
    >
      <span id={descriptionId} className="sr-only">{srDescription}</span>
      <span
        data-slot="inbox-action-surface" data-variant={showCount ? "unread" : undefined} data-has-count={showCount ? "true" : undefined} data-open={open ? "true" : undefined}
        className={cn(styles.surface, "relative isolate inline-flex items-center justify-center rounded-full bg-transparent px-3 whitespace-nowrap shadow-none data-[has-count=true]:pr-1.75 data-[variant=unread]:text-(--inbox-unread-foreground)")}
      >
        <span data-slot="inbox-action-icon" className="relative z-1 inline-grid flex-none place-items-center">
          <Inbox aria-hidden="true" className="size-4.5 shrink-0" />
        </span>
        <span data-slot="inbox-action-label" className={cn(styles.label, "relative z-1 inline-grid flex-none items-center text-sm leading-normal whitespace-nowrap", showCount ? "font-semibold" : "font-medium")}>
          <span className="min-w-0 overflow-hidden">{m.home_preview_inbox()}</span>
        </span>
        <span
          data-slot="inbox-unread-indicator" data-count={String(effectiveUnreadCount)} data-unread={showCount ? "true" : "false"} data-partial={effectivePartial ? "true" : "false"} aria-hidden="true"
          className={cn(styles.countSlot, "relative z-1 inline-grid flex-none items-center")}
        >
          <span className="inline-flex min-w-0 items-center overflow-hidden">
            <span data-slot="inbox-unread-circle" className={cn(styles.countPill, "inline-grid flex-none place-items-center rounded-full leading-normal font-bold tabular-nums")}>
              {overflow ? <span data-slot="inbox-unread-overflow-count">99+</span> : effectivePartial ? <InboxUnreadOverflowIcon /> : <NumberTicker value={retainedCount} duration={220} />}
            </span>
          </span>
        </span>
      </span>
    </IconButton>
  )
})
