"use client"

import * as React from "react"
import { Popover as PopoverPrimitive } from "@base-ui/react/popover"

import { useSafeAreaBoundary } from "@/hooks/use-safe-area-boundary"

import { cn } from "@/lib/utils"
import { NativeBackRoot, useNativeBackPopupRender, useNativeBackRoot } from "./native-back-layer"
import { useOverlayFinalFocus, useOverlayPopupRef } from "./overlay-focus"
import { useBaseUiPortalContainer, useScopedPortalHost } from "@/lib/theme/portal-container"

function Popover({ ...props }: PopoverPrimitive.Root.Props) {
  const back = useNativeBackRoot(props.onOpenChangeComplete)
  return <NativeBackRoot value={back.owner}><PopoverPrimitive.Root data-slot="popover" {...props} onOpenChangeComplete={back.complete} /></NativeBackRoot>
}

function PopoverTrigger({ ...props }: PopoverPrimitive.Trigger.Props) {
  return <PopoverPrimitive.Trigger data-slot="popover-trigger" {...props} />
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
  ...props
}: PopoverPrimitive.Positioner.Props) {
  const safeBoundary = useSafeAreaBoundary()
  return (
    <PopoverPrimitive.Positioner collisionBoundary={safeBoundary}
      data-slot="popover-positioner"
      style={{ zIndex: 60, ...style }}
      {...props}
    />
  )
}

function PopoverPopup({
  className,
  finalFocus,
  ref,
  render,
  ...props
}: PopoverPrimitive.Popup.Props) {
  const renderPopup = useNativeBackPopupRender<PopoverPrimitive.Popup.State>(render)
  const popupRef = React.useRef<HTMLDivElement>(null)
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

function PopoverSafeAreaPositioner(props: PopoverPrimitive.Positioner.Props) {
  const safeBoundary = useSafeAreaBoundary()
  return (
    <PopoverPrimitive.Positioner collisionBoundary={safeBoundary} {...props} />
  )
}

function PopoverContent({
  className,
  children,
  anchor,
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
  side?: "top" | "bottom" | "left" | "right" | "inline-end" | "inline-start"
  sideOffset?: number
  align?: "start" | "center" | "end"
  alignOffset?: number
  collisionPadding?: PopoverPrimitive.Positioner.Props["collisionPadding"]
  collisionAvoidance?: PopoverPrimitive.Positioner.Props["collisionAvoidance"]
  positionMethod?: PopoverPrimitive.Positioner.Props["positionMethod"]
  disableAnchorTracking?: PopoverPrimitive.Positioner.Props["disableAnchorTracking"]
}) {
  const renderPopup = useNativeBackPopupRender<PopoverPrimitive.Popup.State>(render)
  const popupRef = React.useRef<HTMLDivElement>(null)
  const mergedRef = useOverlayPopupRef(popupRef, ref)
  const resolvedFinalFocus = useOverlayFinalFocus(finalFocus, popupRef)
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
        style={{ zIndex: 60 }}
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
  PopoverPopup,
  PopoverPortal,
  PopoverPositioner,
  PopoverTitle,
  PopoverTrigger,
}
