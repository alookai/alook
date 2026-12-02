"use client"

import * as React from "react"
import { Popover as PopoverPrimitive } from "@base-ui/react/popover"

import { useSafeAreaBoundary } from "@/hooks/use-safe-area-boundary"

import { cn } from "@/lib/utils"
import { NativeBackRoot, useNativeBackPopupRender, useNativeBackRoot } from "./native-back-layer"

function Popover({ ...props }: PopoverPrimitive.Root.Props) {
  const back = useNativeBackRoot(props.onOpenChangeComplete)
  return <NativeBackRoot value={back.owner}><PopoverPrimitive.Root data-slot="popover" {...props} onOpenChangeComplete={back.complete} /></NativeBackRoot>
}

function PopoverTrigger({ ...props }: PopoverPrimitive.Trigger.Props) {
  return <PopoverPrimitive.Trigger data-slot="popover-trigger" {...props} />
}

function PopoverPortal({ container, ...props }: PopoverPrimitive.Portal.Props) {
  const resolvedContainer = container
    ?? (typeof document !== "undefined" ? document.body : null)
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
        "fixed z-50 bg-black/20 backdrop-blur-[2px] transition-[opacity,backdrop-filter] duration-150 ease-out data-ending-style:opacity-0 data-ending-style:backdrop-blur-none data-starting-style:opacity-0 data-starting-style:backdrop-blur-none",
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
  render,
  ...props
}: PopoverPrimitive.Popup.Props) {
  const renderPopup = useNativeBackPopupRender<PopoverPrimitive.Popup.State>(render)
  return (
    <PopoverPrimitive.Popup
      data-slot="popover-content"
      className={cn(
        "origin-(--transform-origin) rounded-lg border bg-popover text-popover-foreground shadow-md duration-(--motion-duration-panel) ease-continuity outline-none",
        "data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95",
        "data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95",
        "motion-reduce:animate-none motion-reduce:transition-opacity motion-reduce:duration-150",
        className,
      )}
      {...props}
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

function PopoverContent({
  className,
  children,
  side,
  sideOffset = 6,
  align = "start",
  render,
  ...props
}: PopoverPrimitive.Popup.Props & {
  side?: "top" | "bottom" | "left" | "right" | "inline-end" | "inline-start"
  sideOffset?: number
  align?: "start" | "center" | "end"
}) {
  const renderPopup = useNativeBackPopupRender<PopoverPrimitive.Popup.State>(render)
  // Always portal to document.body so popovers escape parent portals
  // (e.g. Sheet/Dialog). Without this, base-ui's FloatingPortal falls back to
  // the nearest parentPortalNode, which inherits the Sheet's width constraint
  // and causes the popover to render inline inside the Sheet.
  const container =
    typeof document !== "undefined" ? document.body : null
  const safeBoundary = useSafeAreaBoundary()
  return (
    <PopoverPrimitive.Portal container={container}>
      <PopoverPrimitive.Positioner collisionBoundary={safeBoundary}
        side={side}
        sideOffset={sideOffset}
        align={align}
        style={{ zIndex: 60 }}
      >
        <PopoverPrimitive.Popup
          data-slot="popover-content"
          className={cn(
            "w-72 origin-(--transform-origin) rounded-lg border bg-popover p-2 text-popover-foreground shadow-md duration-(--motion-duration-panel) ease-continuity outline-none",
            "data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95",
            "data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95",
            "motion-reduce:animate-none motion-reduce:transition-opacity motion-reduce:duration-150",
            className
          )}
          {...props}
          render={renderPopup}
        >
          {children}
        </PopoverPrimitive.Popup>
      </PopoverPrimitive.Positioner>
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
