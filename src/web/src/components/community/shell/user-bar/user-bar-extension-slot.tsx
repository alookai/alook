"use client"

import { useEffect, useId, useRef, useState, type FocusEvent, type ReactNode } from "react"
import {
  community_shell_profile_your_profile,
} from "#paraglide/messages/community_shell_profile_your_profile"
import { home_preview_inbox } from "#paraglide/messages/home_preview_inbox"
import { isImeConfirming } from "@/lib/ime"
import { useKeyboardTransitionAttr, useNativeKeyboard, useNativeKeyboardOpen } from "@/hooks/use-native-keyboard"
import { tid } from "@/lib/community/testids"
import { cn } from "@/lib/utils"
import styles from "../inbox/community-inbox-popover.module.css"
import { COMMUNITY_USER_BAR_HEIGHT_CSS } from "../shell-frame-geometry"
import { installInboxOutsideDismissGuard, USER_BAR_INTERACTIVE_SELECTOR } from "@/hooks/community/use-inbox-outside-dismiss"

function isTextEntryTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  return Boolean(target.closest("input, textarea, [contenteditable='true']"))
}

type Props = {
  id?: string
  active: "inbox" | "profile"
  inbox?: ReactNode
  profile?: ReactNode
  onDismiss: () => void
  onDismissOutside?: () => void
  interactive?: boolean
  dismissSuspended?: boolean
  animate?: boolean
  focusOnOpen?: boolean
  onInitialFocus?: () => void
  presentation?: "slot" | "popup"
  userBarHeightCss?: string
}

export function UserBarExtensionSlot({
  id,
  active,
  inbox,
  profile,
  onDismiss,
  onDismissOutside = onDismiss,
  interactive = true,
  dismissSuspended = false,
  animate = true,
  focusOnOpen = false,
  onInitialFocus,
  presentation = "slot",
  userBarHeightCss = COMMUNITY_USER_BAR_HEIGHT_CSS,
}: Props) {
  const generatedId = useId()
  const ref = useRef<HTMLDivElement>(null)
  const keyboard = useNativeKeyboard()
  const keyboardOpen = useNativeKeyboardOpen()
  const [composerFocused, setComposerFocused] = useState(false)
  const overlayGpuKeyboard = keyboard?.mode === "overlay-gpu"
  const mobileInboxActive = presentation === "slot" && active === "inbox" && interactive
  const mobileKeyboardExpanded = mobileInboxActive && (
    overlayGpuKeyboard
      ? keyboardOpen
      : (keyboardOpen || (keyboard?.bottomInset ?? 0) > 0 || composerFocused)
  )
  const popupClearance = `var(--app-popup-user-bar-clearance, ${userBarHeightCss})`
  const effectiveKbProgress = overlayGpuKeyboard
    ? "max(var(--alook-keyboard-progress, 0px), var(--alook-kb-visual-progress, 0px))"
    : "var(--alook-keyboard-progress, 0px)"
  const slotClearance = `max(0px, calc(${userBarHeightCss} - ${effectiveKbProgress}))`
  const slotBoundedHeight = `min(28rem, max(0px, calc(var(--app-overlay-safe-height) - ${slotClearance})))`
  const inFlightKbInset = "max(0px, calc(var(--alook-kb-visual-progress, 0px) - var(--alook-kb-layout-progress, 0px)))"
  const mobileInboxSafeHeight = overlayGpuKeyboard
    ? `max(0px, calc(var(--app-overlay-safe-height) - ${inFlightKbInset} - ${slotClearance} - 0.5rem))`
    : `max(0px, calc(var(--app-overlay-safe-height) - ${slotClearance} - 0.5rem))`
  const mobileInboxBoundedHeight = mobileKeyboardExpanded
    ? mobileInboxSafeHeight
    : `min(calc(var(--app-native-window-height, 100lvh) * 0.75), ${mobileInboxSafeHeight})`
  const popupBoundedHeight = `min(28rem, max(0px, calc(var(--app-overlay-safe-height) - ${popupClearance} - 1rem)))`
  const desktopInboxBoundedHeight = `min(50rem, max(0px, calc(var(--app-overlay-safe-height) - ${popupClearance} - 1rem)))`
  const boundedHeight = presentation === "popup" ? popupBoundedHeight : slotBoundedHeight
  const activeHeight = active === "inbox"
    ? presentation === "popup"
      ? desktopInboxBoundedHeight
      : mobileInboxBoundedHeight
    : boundedHeight
  const unframedInbox = active === "inbox"
  const unframed = active === "profile" || unframedInbox

  useKeyboardTransitionAttr(ref, mobileKeyboardExpanded)

  const handleFocusCapture = (event: FocusEvent<HTMLDivElement>) => {
    if (!mobileInboxActive) return
    setComposerFocused(isTextEntryTarget(event.target))
  }

  const handleBlurCapture = (event: FocusEvent<HTMLDivElement>) => {
    if (!mobileInboxActive) return
    const next = event.relatedTarget
    if (!(next instanceof Node) || !event.currentTarget.contains(next)) {
      setComposerFocused(false)
      return
    }
    setComposerFocused(isTextEntryTarget(next))
  }

  useEffect(() => {
    if (!interactive || dismissSuspended) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || isImeConfirming(event)) return
      event.preventDefault()
      onDismiss()
    }
    document.addEventListener("keydown", onKeyDown)
    if (active === "inbox") {
      const cleanupOutside = installInboxOutsideDismissGuard(document, onDismiss)
      return () => {
        document.removeEventListener("keydown", onKeyDown)
        cleanupOutside()
      }
    }
    const onClick = (event: MouseEvent) => {
      const target = event.target
      if (!(target instanceof Element)) return
      if (ref.current?.contains(target)) return
      const interactiveTarget = target.closest(USER_BAR_INTERACTIVE_SELECTOR)
      if (interactiveTarget?.closest(`[data-testid='${tid.userBar}']`)) return
      if (interactiveTarget) onDismissOutside()
      else onDismiss()
    }
    document.addEventListener("click", onClick)
    return () => {
      document.removeEventListener("keydown", onKeyDown)
      document.removeEventListener("click", onClick)
    }
  }, [active, dismissSuspended, interactive, onDismiss, onDismissOutside])

  useEffect(() => {
    if (!interactive || !focusOnOpen) return
    ref.current?.focus({ preventScroll: true })
    onInitialFocus?.()
  }, [active, interactive, focusOnOpen, onInitialFocus])

  const title = active === "inbox"
    ? home_preview_inbox()
    : community_shell_profile_your_profile()

  return (
    <div
      ref={ref}
      id={id ?? generatedId}
      role="dialog"
      aria-modal="false"
      aria-label={title}
      data-testid={tid.userBarExtension}
      data-alook="user-bar-extension"
      data-extension={active}
      data-presentation={presentation}
      data-inbox-keyboard-expanded={mobileKeyboardExpanded ? "true" : undefined}
      data-swipe-dismiss-surface={active === "inbox" ? "" : undefined}
      tabIndex={-1}
      onFocusCapture={handleFocusCapture}
      onBlurCapture={handleBlurCapture}
      className={cn(
        "relative min-h-0 origin-bottom outline-none",
        unframedInbox && "pointer-events-none flex flex-col justify-end overflow-visible border-0 bg-transparent shadow-none",
        presentation === "slot" && active === "inbox" && styles.mobileInboxSlot,
        !unframed && (presentation === "popup"
          ? "overflow-hidden rounded-xl border border-border/40 bg-popover text-popover-foreground shadow-(--e2)"
          : "overflow-hidden rounded-t-xl rounded-b-none border-x border-t border-b-0 border-border/40 bg-muted text-popover-foreground shadow-(--e2) [clip-path:inset(-2rem_-2rem_0)]"),
        animate && "motion-safe:animate-in motion-safe:fade-in motion-safe:duration-150",
      )}
      style={{
        maxHeight: activeHeight,
        ...(presentation === "popup" ? {
          ["--app-popup-user-bar-clearance" as string]: `max(0px, calc(${userBarHeightCss} - var(--app-popup-user-bar-covered, 0px)))`,
        } : {}),
        ...(active === "inbox" ? { ["--inbox-max-height" as string]: activeHeight } : {}),
      }}
    >
      {active === "inbox" && inbox}
      {active === "profile" && (
        <div
          className="flex min-h-0 flex-col gap-2 p-0"
          style={{ maxHeight: boundedHeight }}
        >
          <div className="shrink-0">{profile}</div>
        </div>
      )}
    </div>
  )
}
