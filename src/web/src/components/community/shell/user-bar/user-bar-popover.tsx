"use client"

import { useState, type ReactNode, type RefObject } from "react"
import { Popover, PopoverPortal, PopoverPositioner, PopoverPopup } from "@/components/ui/popover"
import { tid } from "@/lib/community/testids"
import { useProfileSecondaryPosition } from "@/components/community/social/profile-secondary-position"
import { useUserBarMorph } from "@/hooks/community/use-user-bar-morph"
import {
  hasOpenInboxChildOverlay,
  isInboxOutsideDismissExempt,
  useInboxOutsideDismiss,
} from "@/hooks/community/use-inbox-outside-dismiss"
import { USER_BAR_INTERACTIVE_SELECTOR } from "@/hooks/community/use-inbox-outside-dismiss"
import inboxStyles from "../inbox/community-inbox-popover.module.css"

export function UserBarPopover({ open = true, anchor, children, companion, inbox, modeKey, dismissNonce = 0, onDismiss, onEscape, dismissSuspended = false }: {
  open?: boolean
  anchor: RefObject<HTMLElement | null>
  children: ReactNode
  companion?: ReactNode
  inbox?: boolean
  modeKey?: string
  dismissNonce?: number
  onDismiss: () => void
  onEscape: () => void
  dismissSuspended?: boolean
}) {
  const [localDismissNonce, setLocalDismissNonce] = useState(0)
  const effectiveDismissNonce = dismissNonce + localDismissNonce
  const [retained, setRetained] = useState<{
    children: ReactNode
    companion?: ReactNode
    inbox?: boolean
    modeKey?: string
    dismissNonce: number
  } | null>(null)
  const snapshot = open && children
    ? { children, companion, inbox, modeKey, dismissNonce: retained ? retained.dismissNonce : effectiveDismissNonce }
    : null
  if (snapshot && (
    retained?.children !== snapshot.children
    || retained?.companion !== snapshot.companion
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

  const {
    popoverRef,
    cardRef,
    previewRef,
    position,
    ready,
  } = useProfileSecondaryPosition(Boolean(displayed?.companion), "user-bar-profile", 0, 0)

  const bindCardRef = useUserBarMorph({
    cardRef,
    anchorRef: anchor,
    open: Boolean(open && children),
    modeKey: displayed?.modeKey ?? (displayed?.inbox ? "inbox" : "other"),
  })

  useInboxOutsideDismiss(
    Boolean(open && children && inbox && !dismissSuspended),
    () => {
      setLocalDismissNonce((count) => count + 1)
      onDismiss()
    },
  )

  if (!displayed) return null

  return (
    <Popover
      open={Boolean(open && children)}
      onOpenChange={(nextOpen, details) => {
        if (nextOpen) return
        if (dismissSuspended) {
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
          : details.event.target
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
          collisionAvoidance={{ side: "shift", align: "shift", fallbackAxisSide: "none" }}
          className={displayed.inbox ? "pointer-events-none" : undefined}
        >
          <PopoverPopup
            ref={popoverRef}
            role="presentation"
            data-alook-userbar-popover=""
            data-inbox={displayed.inbox ? "true" : undefined}
            className={`relative max-w-[calc(var(--app-safe-width)-1rem)] border-0 bg-transparent p-0 shadow-none ${displayed.inbox ? "pointer-events-none w-[28.5rem]" : "w-80 origin-bottom-left"} ${displayed.companion && !ready ? "overflow-hidden" : "overflow-visible"}`}
            initialFocus={() => cardRef.current?.querySelector<HTMLElement>(`[data-testid="${tid.userBarExtension}"]`) ?? false}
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
              {displayed.children}
            </div>
            {displayed.companion && (
              <div
                ref={previewRef}
                data-testid={tid.userBarProfileSecondaryDock}
                data-placement={position?.placement}
                data-measurement-ready={ready ? "true" : "false"}
                aria-hidden={!ready}
                className="absolute w-full"
                style={{
                  left: position?.left ?? 0,
                  top: position?.top ?? 0,
                  height: position?.height,
                  visibility: ready ? "visible" : "hidden",
                  pointerEvents: ready ? undefined : "none",
                }}
              >
                {displayed.companion}
              </div>
            )}
          </PopoverPopup>
        </PopoverPositioner>
      </PopoverPortal>
    </Popover>
  )
}
