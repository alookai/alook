"use client"

import { useState, type ReactNode, type RefObject } from "react"
import { usePathname } from "next/navigation"
import { Popover, PopoverPortal, PopoverPositioner, PopoverPopup } from "@/components/ui/popover"
import { tid } from "@/lib/community/testids"
import { useProfileSecondaryPosition } from "@/components/community/social/profile-secondary-position"
import { useUserBarMorph } from "@/hooks/use-user-bar-morph"
import { USER_BAR_INTERACTIVE_SELECTOR } from "./user-bar-extension-state"

export function UserBarPopover({ open = true, anchor, children, companion, inbox, modeKey, onDismiss, onEscape }: {
  open?: boolean
  anchor: RefObject<HTMLElement | null>
  children: ReactNode
  companion?: ReactNode
  inbox?: boolean
  modeKey?: string
  onDismiss: () => void
  onEscape: () => void
}) {
  const pathname = usePathname()
  const [retained, setRetained] = useState<{
    children: ReactNode
    companion?: ReactNode
    inbox?: boolean
    modeKey?: string
    pathname: string | null
  } | null>(null)
  const snapshot = open && children
    ? { children, companion, inbox, modeKey, pathname }
    : null
  if (snapshot && (
    retained?.children !== snapshot.children
    || retained?.companion !== snapshot.companion
    || retained?.inbox !== snapshot.inbox
    || retained?.modeKey !== snapshot.modeKey
    || retained?.pathname !== snapshot.pathname
  )) {
    setRetained(snapshot)
  }
  const displayed = snapshot ?? (retained && retained.pathname === pathname ? retained : null)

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

  if (!displayed) return null

  return (
    <Popover
      open={Boolean(open && children)}
      onOpenChange={(nextOpen, details) => {
        if (nextOpen) return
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
        >
          <PopoverPopup
            ref={popoverRef}
            role="presentation"
            data-alook-userbar-popover=""
            className={`relative max-w-[calc(var(--app-safe-width)-1rem)] origin-bottom-left border-0 bg-transparent p-0 shadow-none ${displayed.inbox ? "w-[30rem]" : "w-80"} ${displayed.companion && !ready ? "overflow-hidden" : "overflow-visible"}`}
            initialFocus={() => cardRef.current?.querySelector<HTMLElement>(`[data-testid="${tid.userBarExtension}"]`) ?? false}
            finalFocus={false}
          >
            <div ref={bindCardRef} className="origin-bottom-left">{displayed.children}</div>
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
