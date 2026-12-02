"use client"

import * as React from "react"
import { Drawer as DialogPrimitive } from "@base-ui/react/drawer"

import { cn } from "@/lib/utils"
import { useFlipFromOrigin } from "@/hooks/use-continuity-motion"
import type { MotionRect } from "@/lib/motion/continuity"
import { Button } from "@/components/ui/button"
import { AppEdgeFade, appBackdropClassName } from "./app-edge-fade"
import { XIcon } from "@/components/icons/lucide";
import { SwipeRoot, SwipePortal, SwipeViewport, SwipePopup, SwipeBackdrop, type SwipeRootProps } from "./swipe-container"

function Dialog({ ...props }: SwipeRootProps) {
  return <SwipeRoot data-slot="dialog" {...props} />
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
  ...props
}: DialogPrimitive.Backdrop.Props) {
  return (
    <SwipeBackdrop
      data-slot="dialog-overlay"
      className={cn(
        appBackdropClassName,
        "fixed inset-0 z-50 duration-200 data-open:animate-in data-open:fade-in-0 data-closed:animate-out data-closed:fade-out-0 motion-reduce:animate-none motion-reduce:transition-opacity motion-reduce:duration-150",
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
  children,
  showCloseButton = true,
  originRect,
  ref,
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
  render,
  ...props
}: DialogPrimitive.Popup.Props & {
  showCloseButton?: boolean
  overlayClassName?: string
  originRect?: MotionRect | null
}) {
  const internalRef = React.useRef<HTMLDivElement>(null)
  const setRefs = React.useCallback((node: HTMLDivElement | null) => {
    internalRef.current = node
    if (typeof ref === "function") ref(node)
    else if (ref && "current" in ref) (ref as React.RefObject<HTMLDivElement | null>).current = node
  }, [ref])
  useFlipFromOrigin(internalRef, originRect, Boolean(originRect), { fadeIn: true })

  return (
    <DialogPortal>
      <DialogOverlay className={overlayClassName} forceRender />
      <SwipeViewport className="app-safe-viewport app-safe-overlay-viewport app-safe-portal-viewport fixed z-50">
      <SwipePopup
        ref={setRefs}
        data-slot="dialog-content"
        className={cn(
          "app-safe-popup scrollbar-none fixed top-1/2 left-1/2 z-50 grid w-full max-w-[calc(100%-2rem)] -translate-x-1/2 -translate-y-1/2 gap-4 rounded-xl bg-popover p-4 text-sm text-popover-foreground ring-1 ring-foreground/10 duration-(--motion-duration-panel) ease-continuity outline-none sm:max-w-sm motion-reduce:animate-none motion-reduce:transition-opacity motion-reduce:duration-150",
          !originRect && "data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95",
          className
        )}
        {...props}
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
        {children}
        {showCloseButton && (
          <DialogPrimitive.Close
            data-slot="dialog-close"
            render={
              <Button
                variant="ghost"
                className="absolute top-0.5 right-0.5 size-11 sm:top-2 sm:right-2 sm:size-7"
                size="icon-sm"
              />
            }
          >
            <XIcon
            />
            <span className="sr-only">Close</span>
          </DialogPrimitive.Close>
        )}
      </SwipePopup>
      </SwipeViewport>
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
        "-mx-4 -mb-4 flex flex-col-reverse gap-2 rounded-b-xl border-t bg-muted/50 p-4 sm:flex-row sm:justify-end",
        className
      )}
      {...props}
    >
      {children}
      {showCloseButton && (
        <DialogPrimitive.Close render={<Button variant="outline" />}>
          Close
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
        "font-heading text-base leading-none font-medium",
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
