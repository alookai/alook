"use client"

import * as React from "react"
import { Popover as PopoverPrimitive } from "@base-ui/react/popover"

import { useOutsideDismiss, resolveEventTargetElement } from "@/hooks/use-outside-dismiss"
import { useOnModalOverlayOpen } from "@/hooks/use-modal-overlay-state"
import { useSafeAreaBoundary } from "@/hooks/use-safe-area-boundary"

import { cn } from "@/lib/utils"
import { NativeBackRoot, useNativeBackPopupRender, useNativeBackRoot } from "./native-back-layer"
import { useOverlayFinalFocus, useOverlayPopupRef } from "./overlay-focus"
import { PopoverLayerProvider, usePopoverLayer, type PopoverLayer } from "./popover-layer"
import { useBaseUiPortalContainer, useScopedPortalHost } from "@/lib/theme/portal-container"

const POPOVER_CHILD_OVERLAY_SELECTOR = [
  "[data-slot='dropdown-menu-content']",
  "[data-slot='dropdown-menu-sub-content']",
  "[data-slot='context-menu-content']",
  "[data-slot='context-menu-sub-content']",
  "[data-slot='context-menu-backdrop']",
  "[data-slot='select-content']",
  "[data-slot='dialog-content']",
  "[data-slot='dialog-overlay']",
  "[data-slot='alert-dialog-content']",
  "[data-slot='alert-dialog-overlay']",
  "[data-slot='sheet-content']",
  "[data-slot='sheet-overlay']",
  "[data-slot='tooltip-content']",
  "[data-slot='composer-suggestion-popup']",
  "[data-slot='message-selection-quote-overlay']",
  "[data-message-touch-menu]",
  ".app-safe-overlay-viewport",
  "[data-sonner-toast]",
].join(",")

type PopoverOutsideContextValue = {
  dismissOutside: boolean
  triggerRef: React.RefObject<HTMLElement | null>
  close: () => void
}

const popoverOutsideContext = React.createContext<PopoverOutsideContextValue | null>(null)
const popoverAnchorContext = React.createContext<PopoverPrimitive.Positioner.Props["anchor"]>(undefined)
const FALLBACK_TRIGGER_REF: React.RefObject<HTMLElement | null> = { current: null }

function resolveAnchorElement(anchor: PopoverPrimitive.Positioner.Props["anchor"]): Element | null {
  if (!anchor) return null
  if (typeof Element !== "undefined" && anchor instanceof Element) return anchor
  if ("current" in anchor && typeof Element !== "undefined" && anchor.current instanceof Element) {
    return anchor.current
  }
  return null
}

function isPopoverOutsideDismissExempt(
  target: EventTarget | null,
  event: Event,
  popupEl: HTMLElement | null,
  triggerEl: HTMLElement | null,
  anchorEl: Element | null,
): boolean {
  const element = resolveEventTargetElement(target)
  if (!element) return true
  if (popupEl?.contains(element)) return true
  if (triggerEl?.contains(element)) return true
  if (event.type === "click" && anchorEl?.contains(element)) return true
  if (element.closest(POPOVER_CHILD_OVERLAY_SELECTOR)) return true
  return false
}

function PopoverDismissPopup({
  elementProps,
  state,
  renderPopup,
  popupRef,
}: {
  elementProps: React.ComponentPropsWithRef<"div">
  state: PopoverPrimitive.Popup.State
  renderPopup: (elementProps: React.ComponentPropsWithRef<"div">, state: PopoverPrimitive.Popup.State) => React.ReactElement
  popupRef: React.RefObject<HTMLDivElement | null>
}) {
  const ctx = React.useContext(popoverOutsideContext)
  const anchor = React.useContext(popoverAnchorContext)
  useOutsideDismiss(
    Boolean(ctx?.dismissOutside && state.open),
    () => {
      const popupEl = popupRef.current
      const activeEl = popupEl?.ownerDocument.activeElement
      if (
        activeEl instanceof HTMLElement
        && activeEl !== popupEl?.ownerDocument.body
        && (popupEl?.contains(activeEl) || !activeEl.closest("input, textarea, [contenteditable='true']"))
      ) {
        activeEl.blur()
      }
      ctx?.close()
    },
    (target, event) => isPopoverOutsideDismissExempt(
      target,
      event,
      popupRef.current,
      ctx?.triggerRef.current ?? null,
      resolveAnchorElement(anchor),
    ),
  )
  return renderPopup(elementProps, state)
}

function usePopoverPopupRender(
  render: PopoverPrimitive.Popup.Props["render"] | undefined,
  popupRef: React.RefObject<HTMLDivElement | null>,
) {
  const renderPopup = useNativeBackPopupRender<PopoverPrimitive.Popup.State>(render)
  return React.useCallback(
    (elementProps: React.ComponentPropsWithRef<"div">, state: PopoverPrimitive.Popup.State) => (
      <PopoverDismissPopup
        elementProps={elementProps}
        state={state}
        renderPopup={renderPopup}
        popupRef={popupRef}
      />
    ),
    [popupRef, renderPopup],
  )
}

function Popover({
  dismissOutside = true,
  keepOpenOnModalOverlay = false,
  onOpenChange,
  onOpenChangeComplete,
  actionsRef,
  ...props
}: PopoverPrimitive.Root.Props & {
  dismissOutside?: boolean
  keepOpenOnModalOverlay?: boolean
}) {
  const back = useNativeBackRoot(onOpenChangeComplete)
  const internalActionsRef = React.useRef<PopoverPrimitive.Root.Actions | null>(null)
  const resolvedActionsRef = actionsRef ?? internalActionsRef
  const triggerRef = React.useRef<HTMLElement | null>(null)
  const [openedByHover, setOpenedByHover] = React.useState(false)
  const [uncontrolledOpen, setUncontrolledOpen] = React.useState(Boolean(props.defaultOpen))
  const layer = usePopoverLayer()
  const isOpen = props.open ?? uncontrolledOpen
  useOnModalOverlayOpen(layer === "shell" && isOpen && !keepOpenOnModalOverlay, () => {
    resolvedActionsRef.current?.close()
  })
  const handleOpenChange: PopoverPrimitive.Root.Props["onOpenChange"] = (nextOpen, details) => {
    setOpenedByHover(nextOpen && details.reason === "trigger-hover")
    onOpenChange?.(nextOpen, details)
    if (props.open === undefined && !details.isCanceled) setUncontrolledOpen(nextOpen)
  }
  const outsideCtx = React.useMemo<PopoverOutsideContextValue>(() => ({
    dismissOutside: dismissOutside && !openedByHover,
    triggerRef,
    close: () => { resolvedActionsRef.current?.close() },
  }), [dismissOutside, openedByHover, resolvedActionsRef])
  return (
    <NativeBackRoot value={back.owner}>
      <popoverOutsideContext.Provider value={outsideCtx}>
        <PopoverPrimitive.Root
          data-slot="popover"
          {...props}
          actionsRef={resolvedActionsRef}
          onOpenChange={handleOpenChange}
          onOpenChangeComplete={back.complete}
        />
      </popoverOutsideContext.Provider>
    </NativeBackRoot>
  )
}

function PopoverTrigger({ ref, ...props }: PopoverPrimitive.Trigger.Props) {
  const ctx = React.useContext(popoverOutsideContext)
  const mergedRef = useOverlayPopupRef(ctx?.triggerRef ?? FALLBACK_TRIGGER_REF, ref)
  return <PopoverPrimitive.Trigger data-slot="popover-trigger" {...props} ref={mergedRef} />
}

function PopoverPortal({ container, ...props }: PopoverPrimitive.Portal.Props) {
  const resolvedContainer = useBaseUiPortalContainer(container)
  return (
    <PopoverPrimitive.Portal
      data-slot="popover-portal"
      container={resolvedContainer}
      {...props}
    />
  )
}

function PopoverBackdrop({
  className,
  ...props
}: PopoverPrimitive.Backdrop.Props) {
  return (
    <PopoverPrimitive.Backdrop
      data-slot="popover-backdrop"
      className={cn(
        "fixed z-50 bg-black/20 backdrop-blur-[2px] transition-opacity duration-150 ease-out data-ending-style:opacity-0 data-starting-style:opacity-0",
        className,
      )}
      {...props}
    />
  )
}

function PopoverPositioner({
  style,
  anchor,
  layer,
  children,
  ...props
}: PopoverPrimitive.Positioner.Props & {
  layer?: PopoverLayer
}) {
  const safeBoundary = useSafeAreaBoundary()
  const contextLayer = usePopoverLayer()
  const resolvedLayer = layer ?? contextLayer
  return (
    <popoverAnchorContext.Provider value={anchor}>
      <PopoverPrimitive.Positioner collisionBoundary={safeBoundary}
        data-slot="popover-positioner"
        anchor={anchor}
        style={resolvedLayer === "shell" ? { zIndex: 45, ...style } : { zIndex: 60, ...style }}
        {...props}
      >
        {children}
      </PopoverPrimitive.Positioner>
    </popoverAnchorContext.Provider>
  )
}

function PopoverPopup({
  className,
  finalFocus,
  ref,
  render,
  ...props
}: PopoverPrimitive.Popup.Props) {
  const popupRef = React.useRef<HTMLDivElement>(null)
  const renderPopup = usePopoverPopupRender(render, popupRef)
  const mergedRef = useOverlayPopupRef(popupRef, ref)
  const resolvedFinalFocus = useOverlayFinalFocus(finalFocus, popupRef)
  return (
    <PopoverPrimitive.Popup
      data-slot="popover-content"
      data-alook-popup-motion=""
      className={cn(
        "origin-(--transform-origin) rounded-lg border bg-popover text-popover-foreground shadow-md outline-none",
        className,
      )}
      {...props}
      ref={mergedRef}
      finalFocus={resolvedFinalFocus}
      render={renderPopup}
    />
  )
}

function PopoverClose({ ...props }: PopoverPrimitive.Close.Props) {
  return <PopoverPrimitive.Close data-slot="popover-close" {...props} />
}

function PopoverTitle({
  className,
  ...props
}: PopoverPrimitive.Title.Props) {
  return (
    <PopoverPrimitive.Title
      data-slot="popover-title"
      className={cn("font-heading font-semibold", className)}
      {...props}
    />
  )
}

function PopoverSafeAreaPositioner({ anchor, children, ...props }: PopoverPrimitive.Positioner.Props) {
  const safeBoundary = useSafeAreaBoundary()
  return (
    <popoverAnchorContext.Provider value={anchor}>
      <PopoverPrimitive.Positioner collisionBoundary={safeBoundary} anchor={anchor} {...props}>
        {children}
      </PopoverPrimitive.Positioner>
    </popoverAnchorContext.Provider>
  )
}

function PopoverContent({
  className,
  children,
  anchor,
  layer,
  side,
  sideOffset = 6,
  align = "start",
  alignOffset,
  collisionPadding,
  collisionAvoidance,
  positionMethod,
  disableAnchorTracking,
  finalFocus,
  ref,
  render,
  ...props
}: PopoverPrimitive.Popup.Props & {
  anchor?: PopoverPrimitive.Positioner.Props["anchor"]
  layer?: PopoverLayer
  side?: "top" | "bottom" | "left" | "right" | "inline-end" | "inline-start"
  sideOffset?: number
  align?: "start" | "center" | "end"
  alignOffset?: number
  collisionPadding?: PopoverPrimitive.Positioner.Props["collisionPadding"]
  collisionAvoidance?: PopoverPrimitive.Positioner.Props["collisionAvoidance"]
  positionMethod?: PopoverPrimitive.Positioner.Props["positionMethod"]
  disableAnchorTracking?: PopoverPrimitive.Positioner.Props["disableAnchorTracking"]
}) {
  const popupRef = React.useRef<HTMLDivElement>(null)
  const renderPopup = usePopoverPopupRender(render, popupRef)
  const mergedRef = useOverlayPopupRef(popupRef, ref)
  const resolvedFinalFocus = useOverlayFinalFocus(finalFocus, popupRef)
  const contextLayer = usePopoverLayer()
  const resolvedLayer = layer ?? contextLayer
  // Always portal to document.body so popovers escape parent portals
  // (e.g. Sheet/Dialog). Without this, base-ui's FloatingPortal falls back to
  // the nearest parentPortalNode, which inherits the Sheet's width constraint
  // and causes the popover to render inline inside the Sheet.
  const scopedPortalHost = useScopedPortalHost()
  const container = scopedPortalHost ?? (typeof document !== "undefined" ? document.body : null)
  return (
    <PopoverPrimitive.Portal container={container}>
      <PopoverSafeAreaPositioner
        anchor={anchor}
        side={side}
        sideOffset={sideOffset}
        align={align}
        alignOffset={alignOffset}
        collisionPadding={collisionPadding}
        collisionAvoidance={collisionAvoidance}
        positionMethod={positionMethod}
        disableAnchorTracking={disableAnchorTracking}
        style={resolvedLayer === "shell" ? { zIndex: 45 } : { zIndex: 60 }}
      >
        <PopoverPrimitive.Popup
          data-slot="popover-content"
          data-alook-popup-motion=""
          className={cn(
            "pointer-events-auto w-72 origin-(--transform-origin) rounded-lg border bg-popover p-2 text-popover-foreground shadow-md outline-none",
            className
          )}
          {...props}
          ref={mergedRef}
          finalFocus={resolvedFinalFocus}
          render={renderPopup}
        >
          {children}
        </PopoverPrimitive.Popup>
      </PopoverSafeAreaPositioner>
    </PopoverPrimitive.Portal>
  )
}

export {
  Popover,
  PopoverBackdrop,
  PopoverClose,
  PopoverContent,
  PopoverLayerProvider,
  PopoverPopup,
  PopoverPortal,
  PopoverPositioner,
  PopoverTitle,
  PopoverTrigger,
}
export type { PopoverLayer }
