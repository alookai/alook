"use client"

import * as React from "react"
import { Drawer as AlertDialogPrimitive } from "@base-ui/react/drawer"

import { cn } from "@/lib/utils"
import { Button } from "@/components/ui/button"
import { AppEdgeFade, appBackdropClassName } from "./app-edge-fade"
import { SwipeRoot, SwipePortal, SwipeViewport, SwipePopup, SwipeBackdrop, type SwipeRootProps } from "./swipe-container"
import { useOverlayFinalFocus, useOverlayPopupRef } from "./overlay-focus"
import { PopoverLayerProvider } from "@/lib/popover-layer"

function AlertDialog({ ...props }: SwipeRootProps) {
  return <SwipeRoot data-slot="alert-dialog" {...props} modal disablePointerDismissal trackModalOverlay />
}

function AlertDialogTrigger({ ...props }: AlertDialogPrimitive.Trigger.Props) {
  return (
    <AlertDialogPrimitive.Trigger data-slot="alert-dialog-trigger" {...props} />
  )
}

function AlertDialogPortal({ ...props }: AlertDialogPrimitive.Portal.Props) {
  return (
    <SwipePortal data-slot="alert-dialog-portal" {...props} />
  )
}

function AlertDialogOverlay({
  className,
  children,
  ...props
}: AlertDialogPrimitive.Backdrop.Props) {
  return (
    <SwipeBackdrop
      data-slot="alert-dialog-overlay"
      data-alook-dialog-overlay=""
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

function AlertDialogContent({
  className,
  size = "default",
  finalFocus,
  ref,
  render,
  ...props
}: AlertDialogPrimitive.Popup.Props & {
  size?: "default" | "sm"
}) {
  const popup = React.useRef<HTMLDivElement>(null)
  const mergedRef = useOverlayPopupRef(popup, ref)
  const resolvedFinalFocus = useOverlayFinalFocus(finalFocus, popup)
  return (
    <AlertDialogPortal>
      <AlertDialogOverlay forceRender />
      <PopoverLayerProvider value="floating">
      <SwipeViewport className="app-safe-viewport app-safe-overlay-viewport app-safe-portal-viewport fixed z-50">
      <SwipePopup
        ref={mergedRef}
        role="alertdialog"
        initialFocus={() => popup.current?.querySelector<HTMLElement>('[data-slot="alert-dialog-cancel"]') ?? popup.current ?? false}
        data-slot="alert-dialog-content"
        data-alook-dialog-motion=""
        data-size={size}
        className={cn(
          "group/alert-dialog-content app-safe-popup scrollbar-none fixed top-1/2 left-1/2 z-50 grid w-full -translate-x-1/2 -translate-y-1/2 gap-4 rounded-xl bg-popover p-4 text-popover-foreground ring-1 ring-foreground/10 outline-none data-[size=default]:max-w-xs data-[size=sm]:max-w-xs data-[size=default]:sm:max-w-sm",
          className
        )}
        {...props}
        finalFocus={resolvedFinalFocus}
        render={render}
      />
      </SwipeViewport>
      </PopoverLayerProvider>
    </AlertDialogPortal>
  )
}

function AlertDialogHeader({
  className,
  ...props
}: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="alert-dialog-header"
      className={cn(
        "flex min-w-0 flex-col gap-2 text-left has-data-[slot=alert-dialog-media]:grid has-data-[slot=alert-dialog-media]:grid-cols-[auto_minmax(0,1fr)] has-data-[slot=alert-dialog-media]:gap-x-4",
        className
      )}
      {...props}
    />
  )
}

function AlertDialogFooter({
  className,
  ...props
}: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="alert-dialog-footer"
      className={cn(
        "flex flex-col-reverse gap-2 pt-2 group-data-[size=sm]/alert-dialog-content:grid group-data-[size=sm]/alert-dialog-content:grid-cols-2 sm:flex-row sm:justify-end",
        className
      )}
      {...props}
    />
  )
}

function AlertDialogMedia({
  className,
  ...props
}: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="alert-dialog-media"
      className={cn(
        "mb-2 inline-flex size-10 items-center justify-center rounded-md bg-muted sm:group-data-[size=default]/alert-dialog-content:row-span-2 *:[svg:not([class*='size-'])]:size-6",
        className
      )}
      {...props}
    />
  )
}

function AlertDialogTitle({
  className,
  ...props
}: React.ComponentProps<typeof AlertDialogPrimitive.Title>) {
  return (
    <AlertDialogPrimitive.Title
      data-slot="alert-dialog-title"
      className={cn(
        "font-heading text-base leading-snug font-medium text-balance wrap-anywhere sm:group-data-[size=default]/alert-dialog-content:group-has-data-[slot=alert-dialog-media]/alert-dialog-content:col-start-2",
        className
      )}
      {...props}
    />
  )
}

function AlertDialogDescription({
  className,
  ...props
}: React.ComponentProps<typeof AlertDialogPrimitive.Description>) {
  return (
    <AlertDialogPrimitive.Description
      data-slot="alert-dialog-description"
      className={cn(
        "text-sm text-muted-foreground *:[a]:underline *:[a]:underline-offset-3 *:[a]:hover:text-foreground",
        className
      )}
      {...props}
    />
  )
}

function AlertDialogAction({
  className,
  ...props
}: React.ComponentProps<typeof Button>) {
  return (
    <Button
      data-slot="alert-dialog-action"
      className={cn(className)}
      {...props}
    />
  )
}

function AlertDialogCancel({
  className,
  variant = "outline",
  size = "default",
  ...props
}: AlertDialogPrimitive.Close.Props &
  Pick<React.ComponentProps<typeof Button>, "variant" | "size">) {
  return (
    <AlertDialogPrimitive.Close
      data-slot="alert-dialog-cancel"
      className={cn(className)}
      render={<Button variant={variant} size={size} />}
      {...props}
    />
  )
}

export {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogMedia,
  AlertDialogOverlay,
  AlertDialogPortal,
  AlertDialogTitle,
  AlertDialogTrigger,
}
