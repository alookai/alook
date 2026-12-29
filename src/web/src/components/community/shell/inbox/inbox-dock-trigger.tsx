"use client"

import { memo, useCallback, useId, useRef, type MouseEvent, type PointerEvent, type Ref } from "react"
import { Inbox } from "@/components/icons/lucide"
import { IconButton } from "@/components/ui/icon-button"
import { NumberTicker } from "@/components/ui/number-ticker"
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
  const suppressNextClickRef = useRef(false)
  const clearPointerListenersRef = useRef<(() => void) | null>(null)
  const mobile = breakpoint === "mobile"
  const toggleInbox = useCallback(() => {
    onRequestFocus?.()
    onOpenChange?.(!open && !opening)
  }, [onOpenChange, onRequestFocus, open, opening])
  const handlePointerDown = useCallback((event: PointerEvent<HTMLButtonElement>) => {
    onPrefetch?.()
    if (
      mobile
      || event.button !== 0
      || event.pointerType === "touch"
      || event.metaKey
      || event.ctrlKey
      || event.altKey
      || event.shiftKey
    ) {
      return
    }
    suppressNextClickRef.current = true
    clearPointerListenersRef.current?.()
    if (typeof window !== "undefined") {
      const cleanup = () => {
        window.removeEventListener("pointerup", onRelease)
        window.removeEventListener("pointercancel", onRelease)
        if (clearPointerListenersRef.current === cleanup) {
          clearPointerListenersRef.current = null
        }
      }
      const onRelease = () => {
        cleanup()
        window.setTimeout(() => {
          suppressNextClickRef.current = false
        }, 0)
      }
      clearPointerListenersRef.current = cleanup
      window.addEventListener("pointerup", onRelease)
      window.addEventListener("pointercancel", onRelease)
    }
    toggleInbox()
  }, [mobile, onPrefetch, toggleInbox])
  const handleClick = useCallback((event: MouseEvent<HTMLButtonElement>) => {
    clearPointerListenersRef.current?.()
    if (suppressNextClickRef.current) {
      suppressNextClickRef.current = false
      if (event.detail > 0 || event.isTrusted === false) return
    }
    toggleInbox()
  }, [toggleInbox])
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
  const baseLabel = mobile ? (open || opening ? "Close Inbox" : "Open Inbox") : "Inbox"
  const ariaLabel = effectiveTodoCount > 0 && !open
    ? effectiveUnreadCount > 0
      ? `${baseLabel}, ${formatInboxQuestionCue(effectiveTodoCount)}, ${countText} unread`
      : `${baseLabel}, ${formatInboxQuestionCue(effectiveTodoCount)}`
    : effectiveUnreadCount > 0 && !open
      ? `${baseLabel}, ${countText} unread`
      : baseLabel
  const questions = effectiveTodoCount > 0 ? `${formatInboxQuestionCue(effectiveTodoCount)} waiting for your response` : ""
  const srDescription = effectiveUnreadCount > 0
    ? `${countText} unread conversations or requests${questions ? `, including ${questions}` : ""}`
    : questions || "No unread items"

  return (
    <IconButton
      variant="ghost"
      size="icon-sm"
      tooltip={open || opening ? null : questions ? `Inbox · ${srDescription}` : "Inbox"}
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
      onPointerDown={handlePointerDown}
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
          <span className="min-w-0 overflow-hidden">Inbox</span>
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
