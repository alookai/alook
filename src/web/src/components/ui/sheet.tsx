"use client"

import * as React from "react"
import { Drawer as SheetPrimitive } from "@base-ui/react/drawer"

import { cn } from "@/lib/utils"
import { useFlipFromOrigin } from "@/hooks/use-continuity-motion"
import type { MotionRect } from "@/lib/motion/continuity"
import { Button } from "@/components/ui/button"
import { ScrollAreaContent, ScrollAreaRoot, ScrollAreaViewport, ScrollBar } from "./scroll-area"
import { AppEdgeFade, appBackdropClassName } from "./app-edge-fade"
import { XIcon } from "@/components/icons/lucide";
import { SwipeRoot, SwipePortal, SwipeViewport, SwipePopup, SwipeBackdrop, type SwipeRootProps } from "./swipe-container"
import type { SwipeDirection } from "./swipe-gesture-policy"

const SheetDirectionContext = React.createContext<React.Dispatch<React.SetStateAction<SwipeDirection>> | null>(null)

function Sheet({ ...props }: SwipeRootProps) {
  const [direction, setDirection] = React.useState<SwipeDirection>(props.swipeDirection ?? "right")
  return <SheetDirectionContext value={setDirection}><SwipeRoot data-slot="sheet" {...props} swipeDirection={direction} /></SheetDirectionContext>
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

function SheetOverlay({ className, children, ...props }: SheetPrimitive.Backdrop.Props) {
  return (
    <SwipeBackdrop
      data-slot="sheet-overlay"
      className={cn(
        appBackdropClassName,
        "fixed inset-0 z-50 transition-[opacity,backdrop-filter] duration-200 ease-out data-ending-style:opacity-0 data-ending-style:backdrop-blur-none data-starting-style:opacity-0 data-starting-style:backdrop-blur-none motion-reduce:transition-opacity motion-reduce:duration-150",
        className
      )}
      {...props}
    >
      <AppEdgeFade />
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
  originRect,
  ref,
  render,
  ...props
}: SheetPrimitive.Popup.Props & {
  side?: "top" | "right" | "bottom" | "left"
  showCloseButton?: boolean
  showOverlay?: boolean
  originRect?: MotionRect | null
}) {
  const internalRef = React.useRef<HTMLDivElement>(null)
  const setRefs = React.useCallback((node: HTMLDivElement | null) => {
    internalRef.current = node
    if (typeof ref === "function") ref(node)
    else if (ref && "current" in ref) (ref as React.RefObject<HTMLDivElement | null>).current = node
  }, [ref])
  useFlipFromOrigin(internalRef, originRect, Boolean(originRect), { fadeIn: true })

  const setDirection = React.useContext(SheetDirectionContext)
  React.useLayoutEffect(() => {
    setDirection?.(side === "bottom" ? "down" : side === "top" ? "up" : side)
  }, [setDirection, side])
  return (
    <SheetPortal>
      {showOverlay && <SheetOverlay forceRender />}
      <SwipeViewport className="app-safe-viewport app-safe-overlay-viewport app-safe-portal-viewport fixed z-50">
      <SwipePopup
        ref={setRefs}
        data-slot="sheet-content"
        data-side={side}
        className={cn(
          "fixed z-50 flex flex-col bg-background text-foreground shadow-xl outline-none transition-[transform,opacity] duration-(--motion-duration-expand) ease-continuity data-ending-style:opacity-0 data-starting-style:opacity-0 motion-reduce:transition-opacity motion-reduce:duration-150",
          "data-[side=right]:inset-y-0 data-[side=right]:right-0 data-[side=right]:h-full data-[side=right]:w-full data-[side=right]:max-w-md data-[side=right]:border-l data-[side=right]:data-ending-style:translate-x-10 data-[side=right]:data-starting-style:translate-x-10",
          "data-[side=left]:inset-y-0 data-[side=left]:left-0 data-[side=left]:h-full data-[side=left]:w-full data-[side=left]:max-w-md data-[side=left]:border-r data-[side=left]:data-ending-style:-translate-x-10 data-[side=left]:data-starting-style:-translate-x-10",
          "data-[side=top]:inset-x-0 data-[side=top]:top-0 data-[side=top]:h-auto data-[side=top]:border-b data-[side=top]:data-ending-style:-translate-y-10 data-[side=top]:data-starting-style:-translate-y-10",
          "data-[side=bottom]:inset-x-0 data-[side=bottom]:bottom-0 data-[side=bottom]:h-auto data-[side=bottom]:border-t data-[side=bottom]:data-ending-style:translate-y-10 data-[side=bottom]:data-starting-style:translate-y-10",
          className
        )}
        {...props}
        render={render}
      >
        {children}
        {showCloseButton && (
          <SheetPrimitive.Close
            data-slot="sheet-close"
            render={
              <Button
                variant="ghost"
                className="absolute top-3 right-3 z-10"
                size="icon-sm"
              />
            }
          >
            <XIcon />
            <span className="sr-only">Close</span>
          </SheetPrimitive.Close>
        )}
      </SwipePopup>
      </SwipeViewport>
    </SheetPortal>
  )
}

function SheetHeader({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="sheet-header"
      className={cn("flex flex-col gap-1 border-b px-4 sm:px-6 py-4", className)}
      {...props}
    />
  )
}

function SheetBody({
  className,
  viewportClassName,
  children,
  ref,
  ...props
}: React.ComponentProps<"div"> & { viewportClassName?: string }) {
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
        "flex flex-col-reverse gap-2 border-t bg-muted/50 px-4 sm:px-6 py-4 sm:flex-row sm:justify-end",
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
        "font-heading text-lg leading-tight font-semibold",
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
