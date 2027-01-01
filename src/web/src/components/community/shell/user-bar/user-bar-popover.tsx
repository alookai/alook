"use client"

import { useRef, useState, type ReactNode, type RefObject } from "react"
import { Popover, PopoverPortal, PopoverPositioner, PopoverPopup } from "@/components/ui/popover"
import { PopoverLayerProvider } from "@/lib/popover-layer"
import { tid } from "@/lib/community/testids"
import { useUserBarMorph } from "@/hooks/community/use-user-bar-morph"
import { isClosingPopoverForNavigation } from "@/hooks/community/use-inbox-auto-collapse"
import { InboxDeckStaggerContext } from "@/hooks/use-deferred-mount"
import {
  hasOpenInboxChildOverlay,
  isInboxOutsideDismissExempt,
  useInboxOutsideDismiss,
} from "@/hooks/community/use-inbox-outside-dismiss"
import { USER_BAR_INTERACTIVE_SELECTOR } from "@/hooks/community/use-inbox-outside-dismiss"
import { cn } from "@/lib/utils"
import inboxStyles from "../inbox/community-inbox-popover.module.css"

export function UserBarPopover({
  open = true,
  anchor,
  children,
  inbox,
  modeKey,
  dismissNonce = 0,
  onDismiss,
  onEscape,
  onInitialFocus,
  dismissSuspended = false,
}: {
  open?: boolean
  anchor: RefObject<HTMLElement | null>
  children: ReactNode
  inbox?: boolean
  modeKey?: string
  dismissNonce?: number
  onDismiss: () => void
  onEscape: () => void
  onInitialFocus?: () => void
  dismissSuspended?: boolean
}) {
  const [localDismissNonce, setLocalDismissNonce] = useState(0)
  const effectiveDismissNonce = dismissNonce + localDismissNonce
  const [retained, setRetained] = useState<{
    children: ReactNode
    inbox?: boolean
    modeKey?: string
    dismissNonce: number
  } | null>(null)
  const snapshot = open && children
    ? { children, inbox, modeKey, dismissNonce: retained ? retained.dismissNonce : effectiveDismissNonce }
    : null
  if (snapshot && (
    retained?.children !== snapshot.children
    || retained?.inbox !== snapshot.inbox
    || retained?.modeKey !== snapshot.modeKey
  )) {
    setRetained(snapshot)
  }
  // Only retain DOM for the retract morph on explicit user dismissals
  // (Escape, outside click, or UserBar toggle). Programmatic closes triggered
  // by clicking an Inbox channel/DM link unmount immediately so stale Inbox
  // message rows never overlap the destination channel.
  const displayed = snapshot ?? (retained && retained.dismissNonce !== effectiveDismissNonce ? retained : null)
  const cardRef = useRef<HTMLDivElement | null>(null)

  const bindCardRef = useUserBarMorph({
    cardRef,
    anchorRef: anchor,
    open: Boolean(open && children),
    modeKey: displayed?.modeKey ?? (displayed?.inbox ? "inbox" : "other"),
  })

  useInboxOutsideDismiss(
    Boolean(open && children && !dismissSuspended),
    () => {
      setLocalDismissNonce((count) => count + 1)
      onDismiss()
    },
  )

  if (!displayed) return null

  return (
    <PopoverLayerProvider value="shell">
      <Popover
        open={Boolean(open && children)}
        dismissOutside={false}
        keepOpenOnModalOverlay={dismissSuspended}
        onOpenChange={(nextOpen, details) => {
        if (nextOpen) return
        if (dismissSuspended) {
          details.cancel()
          return
        }
        if (details.reason === "focus-out" && isClosingPopoverForNavigation()) {
          details.cancel()
          return
        }
        if (details.reason === "escape-key") {
          if (inbox && typeof document !== "undefined" && hasOpenInboxChildOverlay(document)) {
            details.cancel()
            return
          }
          setLocalDismissNonce((count) => count + 1)
          onEscape()
          return
        }
        const target = details.event instanceof FocusEvent
          ? details.event.relatedTarget
          : details.event?.target
        if (
          target instanceof Element
          && (
            target.closest(USER_BAR_INTERACTIVE_SELECTOR)?.closest(`[data-testid="${tid.userBar}"]`)
            || (inbox && isInboxOutsideDismissExempt(target))
          )
        ) {
          details.cancel()
          return
        }
        setLocalDismissNonce((count) => count + 1)
        onDismiss()
      }}
      onOpenChangeComplete={(nextOpen) => {
        if (!nextOpen) setRetained(null)
      }}
    >
      <PopoverPortal>
        <PopoverPositioner
          anchor={anchor}
          side="top"
          align="start"
          sideOffset={8}
          collisionPadding={8}
          sticky
          trackAvailableSize={false}
          trackAnchorAncestors={false}
          collisionAvoidance={{ side: "shift", align: "shift", fallbackAxisSide: "none" }}
          className={displayed.inbox ? "pointer-events-none" : undefined}
        >
          <PopoverPopup
            role="presentation"
            data-alook-userbar-popover=""
            data-inbox={displayed.inbox ? "true" : undefined}
            className={cn(
              "relative max-w-[calc(var(--app-safe-width)-1rem)] overflow-visible",
              "border-0 bg-transparent p-0 shadow-none",
              displayed.inbox ? "pointer-events-none w-146" : "w-80 origin-bottom-left",
            )}
            initialFocus={() => {
              const target =
                cardRef.current?.querySelector<HTMLElement>(
                  `[data-testid="${tid.userBarExtension}"]`,
                ) ?? false
              if (target) onInitialFocus?.()
              return target
            }}
            finalFocus={false}
          >
            {displayed.inbox && (
              <div aria-hidden="true" data-slot="inbox-backdrop" className={inboxStyles.cardHalo} />
            )}
            <div
              ref={bindCardRef}
              data-alook-userbar-card=""
              className={displayed.inbox ? "pointer-events-none origin-bottom" : "origin-bottom-left"}
            >
              {displayed.inbox ? (
                <InboxDeckStaggerContext value={true}>{displayed.children}</InboxDeckStaggerContext>
              ) : (
                displayed.children
              )}
            </div>
          </PopoverPopup>
        </PopoverPositioner>
      </PopoverPortal>
      </Popover>
    </PopoverLayerProvider>
  )
}
