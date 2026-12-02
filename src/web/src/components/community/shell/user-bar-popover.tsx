"use client"

import type { ReactNode, RefObject } from "react"
import { Popover, PopoverPortal, PopoverPositioner, PopoverPopup } from "@/components/ui/popover"
import { tid } from "@/lib/community/testids"
import { useFlipMorph } from "@/hooks/use-continuity-motion"
import { useProfileSecondaryPosition } from "@/components/community/social/profile-secondary-position"
import { USER_BAR_INTERACTIVE_SELECTOR } from "./user-bar-extension-state"

export function UserBarPopover({ anchor, children, companion, inbox, onDismiss, onEscape }: {
  anchor: RefObject<HTMLElement | null>
  children: ReactNode
  companion?: ReactNode
  inbox?: boolean
  onDismiss: () => void
  onEscape: () => void
}) {
  const {
    popoverRef,
    cardRef,
    previewRef,
    position,
    ready,
  } = useProfileSecondaryPosition(Boolean(companion), "user-bar-profile", 0, 0)
  const panelMorphKey = inbox ? "inbox" : companion ? "profile" : "other"
  useFlipMorph(cardRef, panelMorphKey, true, { phoneMs: 360, desktopMs: 240 })

  return (
    <Popover open onOpenChange={(open, details) => {
      if (open) return
      const target = details.event instanceof FocusEvent
        ? details.event.relatedTarget
        : details.event.target
      if (
        target instanceof Element
        && target.closest(USER_BAR_INTERACTIVE_SELECTOR)?.closest(`[data-testid="${tid.userBar}"]`)
      ) {
        details.cancel()
        return
      }
      if (details.reason === "escape-key") onEscape()
      else onDismiss()
    }}>
      <PopoverPortal>
        <PopoverPositioner
          anchor={anchor}
          side="top"
          align="start"
          sideOffset={8}
          collisionPadding={8}
          sticky
          collisionAvoidance={{ side: "shift", align: "shift", fallbackAxisSide: "none" }}
        >
          <PopoverPopup
            ref={popoverRef}
            role="presentation"
            className={`relative max-w-[calc(var(--app-safe-width)-1rem)] border-0 bg-transparent p-0 shadow-none ${inbox ? "w-[30rem]" : "w-80"} ${companion && !ready ? "overflow-hidden" : "overflow-visible"}`}
            initialFocus={() => cardRef.current?.querySelector<HTMLElement>(`[data-testid="${tid.userBarExtension}"]`) ?? false}
            finalFocus={false}
          >
            <div ref={cardRef}>{children}</div>
            {companion && (
              <div
                ref={previewRef}
                data-testid={tid.userBarProfileSecondaryDock}
                data-placement={position?.placement}
                data-measurement-ready={ready ? "true" : "false"}
                aria-hidden={!ready}
                className="alook-companion-dock absolute w-full"
                style={{
                  left: position?.left ?? 0,
                  top: position?.top ?? 0,
                  height: position?.height,
                  pointerEvents: ready ? undefined : "none",
                }}
              >
                {companion}
              </div>
            )}
          </PopoverPopup>
        </PopoverPositioner>
      </PopoverPortal>
    </Popover>
  )
}
