"use client"

import "./user-bar-extension-drawer.css"
import { useAtom, useCreateAtom } from "@tanstack/react-store";

import { cloneElement, useLayoutEffect, useRef, useState, type ReactElement } from "react"
import { SwipeRoot, SwipePortal, SwipeViewport, SwipePopup } from "@/components/ui/swipe-container"
import { hasOpenInboxChildOverlay } from "@/hooks/community/use-inbox-outside-dismiss"
import { useNativeKeyboard } from "@/hooks/use-native-keyboard"
import { tid } from "@/lib/community/testids"
import { COMMUNITY_USER_BAR_HEIGHT_CSS } from "../shell-frame-geometry"
import type { UserBarExtensionKind } from "./user-bar-extension-state"

type Content = ReactElement<{ active?: UserBarExtensionKind; interactive?: boolean; animate?: boolean; focusOnOpen?: boolean; onInitialFocus?: () => void }>

function focusPanel(host: HTMLDivElement | null, content: Content) {
  const panel = host?.querySelector<HTMLElement>(`[data-testid="${tid.userBarExtension}"]`)
  if (!panel) return
  panel.focus({ preventScroll: true })
  content.props.onInitialFocus?.()
}

export function UserBarExtensionDrawer({
  children,
  dismissNonce = 0,
  onDismiss,
  dismissSuspended = false,
  userBarHeightCss = COMMUNITY_USER_BAR_HEIGHT_CSS,
}: {
  children: Content | null
  dismissNonce?: number
  onDismiss: () => void
  dismissSuspended?: boolean
  userBarHeightCss?: string
}) {
  const keyboard = useNativeKeyboard()
  const overlayGpuKeyboard = keyboard?.mode === "overlay-gpu"
  const [host, setHost] = useState<HTMLDivElement | null>(null)
  const [retained, setRetained] = useAtom(useCreateAtom<{ content: Content; dismissNonce: number } | null>(null))
  const committedActive = useRef(children?.props.active)
  useLayoutEffect(() => {
    if (children) {
      setRetained((current) => ({
        content: children,
        dismissNonce: current ? current.dismissNonce : dismissNonce,
      }))
      return
    }
    const current = retained
    if (
      current && current.dismissNonce === dismissNonce
      || host?.closest("[data-slot='community-user-bar-overlay'][data-mobile-detail='true'], [data-slot='community-user-bar-overlay'][aria-hidden='true']")
    ) {
      setRetained(null)
    }
  }, [children, dismissNonce, host, retained, setRetained])
  useLayoutEffect(() => {
    const previous = committedActive.current
    const active = children?.props.active
    committedActive.current = active
    if (!children || previous === undefined || active === undefined || previous === active || !children.props.focusOnOpen) return
    focusPanel(host, children)
  }, [children, host])
  const open = children !== null
  const content = children ?? (retained && retained.dismissNonce !== dismissNonce ? retained.content : null)
  const gpuLayerActive = overlayGpuKeyboard && (open || content !== null)

  return (
    <div
      ref={setHost}
      data-inbox={content?.props.active === "inbox" ? "true" : undefined}
      data-alook-kb-gpu-layer={gpuLayerActive ? "true" : undefined}
      data-alook-kb-gpu-offset={gpuLayerActive ? "user-bar" : undefined}
      className={`community-user-bar-drawer-viewport${gpuLayerActive ? " alook-kb-gpu-layer" : ""}`}
      style={gpuLayerActive
        ? {
            ["--alook-kb-layer-translate-y" as string]: `calc(max(0px, calc(var(--alook-kb-layout-progress, 0px) - ${userBarHeightCss})) - max(0px, calc(var(--alook-kb-visual-progress, 0px) - ${userBarHeightCss})))`,
          }
        : undefined}
    >
      <SwipeRoot open={open} swipeDirection="down" modal={false} disablePointerDismissal
        onOpenChange={(next, details) => {
          if (next) return
          if (
            dismissSuspended
            || (
              content?.props.active === "inbox"
              && details.reason === "escape-key"
              && typeof document !== "undefined"
              && hasOpenInboxChildOverlay(document)
            )
          ) {
            details.cancel()
            return
          }
          onDismiss()
        }}
        onOpenChangeComplete={(next) => { if (!next) setRetained(null) }}>
        <SwipePortal container={host} keepMounted>
          <SwipeViewport>
            <SwipePopup role="presentation" initialFocus={() => {
              if (children?.props.focusOnOpen) focusPanel(host, children)
              return false
            }} finalFocus={false}
              data-slot="user-bar-swipe" data-inbox={content?.props.active === "inbox" ? "true" : undefined} className="community-user-bar-drawer" style={{ marginBottom: `max(0px, calc(var(--alook-keyboard-progress, 0px) - ${userBarHeightCss}))` }} inert={!open}>
              {content && cloneElement(content, { interactive: open, animate: false, focusOnOpen: false })}
            </SwipePopup>
          </SwipeViewport>
        </SwipePortal>
      </SwipeRoot>
    </div>
  )
}
