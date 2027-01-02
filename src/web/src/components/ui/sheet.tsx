"use client"

import * as React from "react"
import { community_bots_tasks_close_tooltip } from "#paraglide/messages/community_bots_tasks_close_tooltip"
import { Drawer as SheetPrimitive } from "@base-ui/react/drawer"

import { cn } from "@/lib/utils"
import { Button } from "@/components/ui/button"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { useHoverCapable } from "@/hooks/use-hover-capable"
import { ScrollAreaContent, ScrollAreaRoot, ScrollAreaViewport, ScrollBar } from "./scroll-area"
import { AppEdgeFade, appBackdropClassName } from "./app-edge-fade"
import { XIcon } from "@/components/icons/lucide";
import { SwipeRoot, SwipePortal, SwipeViewport, SwipePopup, SwipeBackdrop, type SwipeRootProps } from "./swipe-container"
import { useOverlayFinalFocus, useOverlayPopupRef } from "./overlay-focus"
import { PopoverLayerProvider } from "@/lib/popover-layer"
import type { SwipeDirection } from "./swipe-gesture-policy"

const SheetDirectionContext = React.createContext<React.Dispatch<React.SetStateAction<SwipeDirection>> | null>(null)

function Sheet({ ...props }: SwipeRootProps) {
  const [direction, setDirection] = React.useState<SwipeDirection>(props.swipeDirection ?? "right")
  return (
    <SheetDirectionContext value={setDirection}>
      <SwipeRoot data-slot="sheet" {...props} swipeDirection={direction} trackModalOverlay={props.modal !== false} />
    </SheetDirectionContext>
  )
}

function SheetTrigger({ ...props }: SheetPrimitive.Trigger.Props) {
  return <SheetPrimitive.Trigger data-slot="sheet-trigger" {...props} />
}

function SheetClose({ ...props }: SheetPrimitive.Close.Props) {
  return <SheetPrimitive.Close data-slot="sheet-close" {...props} />
}

function SheetPortal({ ...props }: SheetPrimitive.Portal.Props) {
  return <SwipePortal data-slot="sheet-portal" {...props} />
}

function SheetOverlay({
  className,
  children,
  showEdgeFade,
  ...props
}: SheetPrimitive.Backdrop.Props & { showEdgeFade?: boolean }) {
  return (
    <SwipeBackdrop
      data-slot="sheet-overlay"
      className={cn(
        appBackdropClassName,
        "fixed inset-0 z-50 transition-opacity duration-200 ease-out data-ending-style:opacity-0 data-starting-style:opacity-0",
        className
      )}
      {...props}
    >
      {showEdgeFade !== false && <AppEdgeFade />}
      {children}
    </SwipeBackdrop>
  )
}

function SheetContent({
  className,
  children,
  side = "right",
  showCloseButton = true,
  showOverlay = true,
  overlayClassName,
  showOverlayEdgeFade = true,
  finalFocus,
  ref,
  render,
  ...props
}: SheetPrimitive.Popup.Props & {
  side?: "top" | "right" | "bottom" | "left"
  showCloseButton?: boolean
  showOverlay?: boolean
  overlayClassName?: string
  showOverlayEdgeFade?: boolean
}) {
  const hoverCapable = useHoverCapable()
  const popupRef = React.useRef<HTMLDivElement>(null)
  const mergedRef = useOverlayPopupRef(popupRef, ref)
  const resolvedFinalFocus = useOverlayFinalFocus(finalFocus, popupRef)
  const closeButton = showCloseButton ? (
    <Button
      variant="ghost"
      className="absolute top-3 right-3 z-10"
      size="icon-sm"
    />
  ) : null
  const isSideSheet = side === "right" || side === "left"
  const setDirection = React.useContext(SheetDirectionContext)
  React.useLayoutEffect(() => {
    setDirection?.(side === "bottom" ? "down" : side === "top" ? "up" : side)
  }, [setDirection, side])
  const content = (
    <>
      {children}
      {closeButton && (
        hoverCapable ? (
          <Tooltip>
            <SheetPrimitive.Close
              data-slot="sheet-close"
              render={<TooltipTrigger render={closeButton} />}
            >
              <XIcon />
              <span className="sr-only">{community_bots_tasks_close_tooltip()}</span>
            </SheetPrimitive.Close>
            <TooltipContent>{community_bots_tasks_close_tooltip()}</TooltipContent>
          </Tooltip>
        ) : (
          <SheetPrimitive.Close data-slot="sheet-close" render={closeButton}>
            <XIcon />
            <span className="sr-only">{community_bots_tasks_close_tooltip()}</span>
          </SheetPrimitive.Close>
        )
      )}
    </>
  )
  return (
    <SheetPortal>
      {showOverlay && (
        <SheetOverlay forceRender className={overlayClassName} showEdgeFade={showOverlayEdgeFade} />
      )}
      <PopoverLayerProvider value="floating">
      <SwipeViewport className={cn(
        "app-safe-viewport app-safe-overlay-viewport app-safe-portal-viewport fixed z-50",
        isSideSheet && "app-safe-side-sheet-viewport",
      )}>
      <SwipePopup
        data-slot="sheet-content"
        data-side={side}
        className={cn(
          "fixed z-50 flex flex-col bg-background text-foreground shadow-xl outline-none",
          isSideSheet && "app-safe-side-sheet-popup",
          "data-[side=right]:inset-y-0 data-[side=right]:right-0 data-[side=right]:h-full data-[side=right]:w-full data-[side=right]:max-w-md data-[side=right]:border-l",
          "data-[side=left]:inset-y-0 data-[side=left]:left-0 data-[side=left]:h-full data-[side=left]:w-full data-[side=left]:max-w-md data-[side=left]:border-r",
          "data-[side=top]:inset-x-0 data-[side=top]:top-0 data-[side=top]:h-auto data-[side=top]:border-b",
          "data-[side=bottom]:inset-x-0 data-[side=bottom]:bottom-0 data-[side=bottom]:h-auto data-[side=bottom]:border-t",
          className
        )}
        {...props}
        ref={mergedRef}
        finalFocus={resolvedFinalFocus}
        render={render}
      >
        {isSideSheet ? (
          <div
            data-slot="sheet-safe-frame"
            className="relative flex min-h-0 min-w-0 flex-1 flex-col alook-rounded-inherit"
          >
            {content}
          </div>
        ) : (
          content
        )}
      </SwipePopup>
      </SwipeViewport>
      </PopoverLayerProvider>
    </SheetPortal>
  )
}

function SheetHeader({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="sheet-header"
      className={cn("flex flex-col gap-1 px-4 sm:px-6 pt-5 pb-3", className)}
      {...props}
    />
  )
}

function SheetBody({
  className,
  viewportClassName,
  scrollable = true,
  children,
  ref,
  ...props
}: React.ComponentProps<"div"> & { viewportClassName?: string; scrollable?: boolean }) {
  if (!scrollable) {
    return (
      <div
        ref={ref}
        data-slot="sheet-body"
        className={cn("min-h-0 flex-1 overflow-hidden", viewportClassName, className)}
        {...props}
      >
        {children}
      </div>
    )
  }
  return (
    <ScrollAreaRoot className="min-h-0 flex-1 overflow-hidden">
      <ScrollAreaViewport
        ref={ref}
        data-slot="sheet-body"
        className={cn("size-full overflow-x-hidden overflow-y-auto", viewportClassName)}
        {...props}
      >
        <ScrollAreaContent className={cn("min-h-full px-4 sm:px-6 py-4", className)}>
          {children}
        </ScrollAreaContent>
      </ScrollAreaViewport>
      <ScrollBar />
    </ScrollAreaRoot>
  )
}

function SheetFooter({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="sheet-footer"
      className={cn(
        "flex flex-col-reverse gap-2 px-4 sm:px-6 py-4 sm:flex-row sm:justify-end",
        className
      )}
      {...props}
    />
  )
}

function SheetTitle({ className, ...props }: SheetPrimitive.Title.Props) {
  return (
    <SheetPrimitive.Title
      data-slot="sheet-title"
      className={cn(
        "font-heading text-lg leading-snug font-semibold text-balance",
        className
      )}
      {...props}
    />
  )
}

function SheetDescription({
  className,
  ...props
}: SheetPrimitive.Description.Props) {
  return (
    <SheetPrimitive.Description
      data-slot="sheet-description"
      className={cn("text-sm text-muted-foreground", className)}
      {...props}
    />
  )
}

export {
  Sheet,
  SheetClose,
  SheetContent,
  SheetBody,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetOverlay,
  SheetPortal,
  SheetTitle,
  SheetTrigger,
}
