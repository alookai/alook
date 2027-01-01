"use client"

import * as React from "react"
import { community_bots_tasks_close_tooltip } from "#paraglide/messages/community_bots_tasks_close_tooltip"
import { Drawer as DialogPrimitive } from "@base-ui/react/drawer"

import { cn } from "@/lib/utils"
import { Button } from "@/components/ui/button"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { useHoverCapable } from "@/hooks/use-hover-capable"
import { AppEdgeFade, appBackdropClassName } from "./app-edge-fade"
import { XIcon } from "@/components/icons/lucide";
import { SwipeRoot, SwipePortal, SwipeViewport, SwipePopup, SwipeBackdrop, type SwipeRootProps } from "./swipe-container"
import { useOverlayFinalFocus, useOverlayPopupRef } from "./overlay-focus"
import { PopoverLayerProvider } from "@/lib/popover-layer"

function Dialog({ ...props }: SwipeRootProps) {
  return <SwipeRoot data-slot="dialog" {...props} trackModalOverlay={props.modal !== false} />
}

function DialogTrigger({ ...props }: DialogPrimitive.Trigger.Props) {
  return <DialogPrimitive.Trigger data-slot="dialog-trigger" {...props} />
}

function DialogPortal({ ...props }: DialogPrimitive.Portal.Props) {
  return <SwipePortal data-slot="dialog-portal" {...props} />
}

function DialogClose({ ...props }: DialogPrimitive.Close.Props) {
  return <DialogPrimitive.Close data-slot="dialog-close" {...props} />
}

function DialogOverlay({
  className,
  children,
  disableAnimation = false,
  ...props
}: DialogPrimitive.Backdrop.Props & {
  disableAnimation?: boolean
}) {
  return (
    <SwipeBackdrop
      data-slot="dialog-overlay"
      data-alook-dialog-overlay={disableAnimation ? undefined : ""}
      className={cn(
        appBackdropClassName,
        "fixed inset-0 z-50",
        className
      )}
      {...props}
    >
      <AppEdgeFade />
      {children}
    </SwipeBackdrop>
  )
}

function DialogContent({
  className,
  overlayClassName,
  overlayStyle,
  children,
  showCloseButton = true,
  disableContentAnimation = false,
  fullBleed = false,
  onClick,
  onContextMenu,
  onPointerCancel,
  onPointerDown,
  onPointerMove,
  onPointerUp,
  onTouchCancel,
  onTouchEnd,
  onTouchMove,
  onTouchStart,
  finalFocus,
  ref,
  render,
  ...props
}: DialogPrimitive.Popup.Props & {
  showCloseButton?: boolean
  overlayClassName?: string
  overlayStyle?: React.CSSProperties
  disableContentAnimation?: boolean
  fullBleed?: boolean
}) {
  const hoverCapable = useHoverCapable()
  const popupRef = React.useRef<HTMLDivElement>(null)
  const mergedRef = useOverlayPopupRef(popupRef, ref)
  const resolvedFinalFocus = useOverlayFinalFocus(finalFocus, popupRef)
  const closeButton = showCloseButton ? (
    <Button
      variant="ghost"
      className={cn(
        "absolute top-2.5 right-2.5 sm:top-2 sm:right-2",
        fullBleed && "z-10",
      )}
      size="icon-sm"
    />
  ) : null

  return (
    <DialogPortal>
      <DialogOverlay className={overlayClassName} style={overlayStyle} disableAnimation={disableContentAnimation} forceRender />
      <PopoverLayerProvider value="floating">
      <SwipeViewport className="app-safe-viewport app-safe-overlay-viewport app-safe-portal-viewport fixed z-50">
      <SwipePopup
        data-slot="dialog-content"
        data-alook={fullBleed ? "bleed-dialog" : undefined}
        data-alook-dialog-motion={disableContentAnimation ? undefined : ""}
        className={cn(
          "app-safe-popup scrollbar-none fixed top-1/2 left-1/2 z-50 w-full max-w-[calc(100%-2rem)] -translate-x-1/2 -translate-y-1/2 rounded-xl bg-popover text-sm text-popover-foreground ring-1 ring-foreground/10 outline-none sm:max-w-sm",
          fullBleed ? "flex flex-col gap-0 p-0" : "grid gap-4 p-4",
          className
        )}
        {...props}
        ref={mergedRef}
        finalFocus={resolvedFinalFocus}
        render={render}
        onClick={onClick}
        onContextMenu={onContextMenu}
        onPointerCancel={onPointerCancel}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onTouchCancel={onTouchCancel}
        onTouchEnd={onTouchEnd}
        onTouchMove={onTouchMove}
        onTouchStart={onTouchStart}
      >
        {fullBleed ? (
          <div
            data-slot="dialog-surface"
            className="alook-rounded-inherit flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
          >
            {children}
          </div>
        ) : (
          children
        )}
        {closeButton && (
          hoverCapable ? (
            <Tooltip>
              <DialogPrimitive.Close
                data-slot="dialog-close"
                render={<TooltipTrigger render={closeButton} />}
              >
                <XIcon />
                <span className="sr-only">{community_bots_tasks_close_tooltip()}</span>
              </DialogPrimitive.Close>
              <TooltipContent>{community_bots_tasks_close_tooltip()}</TooltipContent>
            </Tooltip>
          ) : (
            <DialogPrimitive.Close data-slot="dialog-close" render={closeButton}>
              <XIcon />
              <span className="sr-only">{community_bots_tasks_close_tooltip()}</span>
            </DialogPrimitive.Close>
          )
        )}
      </SwipePopup>
      </SwipeViewport>
      </PopoverLayerProvider>
    </DialogPortal>
  )
}

function DialogHeader({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="dialog-header"
      className={cn("flex min-w-0 flex-col gap-2", className)}
      {...props}
    />
  )
}

function DialogFooter({
  className,
  showCloseButton = false,
  children,
  ...props
}: React.ComponentProps<"div"> & {
  showCloseButton?: boolean
}) {
  return (
    <div
      data-slot="dialog-footer"
      className={cn(
        "flex flex-col-reverse gap-2 pt-2 sm:flex-row sm:justify-end",
        className
      )}
      {...props}
    >
      {children}
      {showCloseButton && (
        <DialogPrimitive.Close render={<Button variant="outline" />}>
          {community_bots_tasks_close_tooltip()}
        </DialogPrimitive.Close>
      )}
    </div>
  )
}

function DialogTitle({ className, ...props }: DialogPrimitive.Title.Props) {
  return (
    <DialogPrimitive.Title
      data-slot="dialog-title"
      className={cn(
        "font-heading text-base leading-snug font-medium text-balance",
        className
      )}
      {...props}
    />
  )
}

function DialogDescription({
  className,
  ...props
}: DialogPrimitive.Description.Props) {
  return (
    <DialogPrimitive.Description
      data-slot="dialog-description"
      className={cn(
        "text-sm text-muted-foreground *:[a]:underline *:[a]:underline-offset-3 *:[a]:hover:text-foreground",
        className
      )}
      {...props}
    />
  )
}

export {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogOverlay,
  DialogPortal,
  DialogTitle,
  DialogTrigger,
}
