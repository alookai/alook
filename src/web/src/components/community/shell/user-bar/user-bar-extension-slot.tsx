"use client"

import { useEffect, useId, useRef, useState, type FocusEvent, type ReactNode } from "react"
import { CircleAlert, Download, LoaderCircle } from "@/components/icons/lucide";
import { Button } from "@/components/ui/button"
import type { MachineSummary } from "@/hooks/community/use-machines"
import { useKeyboardTransitionAttr, useNativeKeyboard, useNativeKeyboardOpen } from "@/hooks/use-native-keyboard"
import { tid } from "@/lib/community/testids"
import { cn } from "@/lib/utils"
import styles from "../inbox/community-inbox-popover.module.css"
import { COMMUNITY_USER_BAR_HEIGHT_CSS } from "../shell-frame-geometry"
import { installInboxOutsideDismissGuard, USER_BAR_INTERACTIVE_SELECTOR } from "@/hooks/community/use-inbox-outside-dismiss"
import {
  type UserBarExtensionKind,
  type UserBarUpdateState,
} from "./user-bar-extension-state"

function isTextEntryTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  return Boolean(target.closest("input, textarea, [contenteditable='true']"))
}

type Props = {
  id?: string
  active: Exclude<UserBarExtensionKind, "none">
  inbox?: ReactNode
  profile?: ReactNode
  profileCompanion?: ReactNode
  update: UserBarUpdateState | null
  eligibleMachines: readonly MachineSummary[]
  onDismiss: () => void
  onDismissOutside?: () => void
  onRequestUpdate: () => void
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
  profileCompanion,
  update,
  eligibleMachines,
  onDismiss,
  onDismissOutside = onDismiss,
  onRequestUpdate,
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
  const unframedMobileProfile = presentation === "slot" && active === "profile"
  const unframedInbox = active === "inbox"
  const unframed = unframedMobileProfile || unframedInbox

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
      if (event.key !== "Escape") return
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
    if ((!interactive && presentation === "slot") || !focusOnOpen) return
    ref.current?.focus({ preventScroll: true })
    onInitialFocus?.()
  }, [active, interactive, presentation, focusOnOpen, onInitialFocus])

  const title = active === "inbox"
    ? "Inbox"
    : active === "profile"
      ? "Your profile"
      : "Machine update"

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
          className={cn("flex min-h-0 flex-col gap-2", unframedMobileProfile ? "p-0" : "p-2")}
          style={{ maxHeight: boundedHeight }}
        >
          {profileCompanion && <div className="flex min-h-0 flex-col">{profileCompanion}</div>}
          <div className="shrink-0">{profile}</div>
        </div>
      )}
      {active === "update" && update && (
        <DaemonUpdateExtension
          update={update}
          eligibleMachines={eligibleMachines}
          onRequestUpdate={onRequestUpdate}
        />
      )}
    </div>
  )
}

function DaemonUpdateExtension({
  update,
  eligibleMachines,
  onRequestUpdate,
}: {
  update: UserBarUpdateState
  eligibleMachines: readonly MachineSummary[]
  onRequestUpdate: () => void
}) {
  const accepted = new Set(update.acceptedMachineIds)
  const pending = new Set(update.pendingMachineIds)
  const updatingCount = update.targetMachineIds.filter((machineId) => (
    accepted.has(machineId) || pending.has(machineId)
  )).length
  const retryCount = update.failedMachineIds.length
  const initialCount = update.targetMachineIds.length
  const activeCount = updatingCount || initialCount
  const unavailable = new Set([
    ...update.acceptedMachineIds,
    ...update.failedMachineIds,
    ...update.pendingMachineIds,
  ])
  const availableCount = update.targetMachineIds.filter((machineId) => (
    !unavailable.has(machineId)
  )).length
  const updating = update.phase === "updating" || update.pendingMachineIds.length > 0
  const retry = update.phase === "retry"
  const description = retry
    ? updatingCount > 0
      ? `${updatingCount} ${updatingCount === 1 ? "machine is" : "machines are"} updating. ${retryCount} ${retryCount === 1 ? "update" : "updates"} didn’t start.`
      : `${retryCount} ${retryCount === 1 ? "update" : "updates"} didn’t start.`
    : updating
      ? availableCount > 0
        ? `${updatingCount} ${updatingCount === 1 ? "machine is" : "machines are"} updating. ${availableCount} ${availableCount === 1 ? "machine is" : "machines are"} ready to update.`
        : `${activeCount} ${activeCount === 1 ? "machine is" : "machines are"} updating. This notice will disappear once finished.`
      : initialCount === 1
        ? "Update the connector on your machine to get the latest improvements."
        : "Update the connector on your machines to get the latest improvements."
  const Icon = retry ? CircleAlert : updating ? LoaderCircle : Download

  return (
    <div data-testid={tid.daemonUpdateNotice} className="flex min-h-36 flex-col justify-between gap-5 p-5">
      <div className="flex items-start gap-3">
        <div className="grid size-9 shrink-0 place-items-center rounded-lg bg-secondary text-secondary-foreground">
          <Icon
            className={cn("size-4", updating && "animate-spin motion-reduce:animate-none")}
            aria-hidden
          />
        </div>
        <div className="min-w-0">
          <h2 className="font-semibold">
            {retry ? "Connector update needs attention" : updating ? "Updating connectors" : "Connector update available"}
          </h2>
          <p className="mt-1 text-sm text-muted-foreground">{description}</p>
          {eligibleMachines.length > 0 && (
            <p className="mt-2 truncate text-xs text-muted-foreground">
              {eligibleMachines.map((machine) => machine.displayName || machine.hostname).join(", ")}
            </p>
          )}
        </div>
      </div>
      {(!updating || retry || availableCount > 0) && (
        <Button
          type="button"
          size="lg"
          data-testid={tid.daemonUpdateAction}
          className="self-end px-3 sm:px-2"
          onClick={onRequestUpdate}
        >
          {retry ? "Retry" : "Update"}
        </Button>
      )}
    </div>
  )
}
