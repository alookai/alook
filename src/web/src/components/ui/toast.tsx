"use client"

import * as React from "react"
import { common_notifications_aria } from "#paraglide/messages/common_notifications_aria"
import {
  community_bots_tasks_close_tooltip,
} from "#paraglide/messages/community_bots_tasks_close_tooltip"
import { errors_toast_close_notification } from "#paraglide/messages/errors_toast_close_notification"
import { Toast as ToastPrimitive } from "@base-ui/react/toast"
import { CircleCheckIcon, InfoIcon, Loader2Icon, OctagonXIcon, TriangleAlertIcon, XIcon } from "lucide-react";
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { useHoverCapable } from "@/hooks/use-hover-capable"
import { cn } from "@/lib/utils"
import { useThemePack } from "@/lib/theme/theme-context"

export type MessageNotificationData = {
  bareIcon?: boolean
  closeLabel?: string
  icon?: React.ReactNode
  testId?: string
}

const messageNotification = ToastPrimitive.createToastManager<MessageNotificationData>()

function ToastProvider(props: ToastPrimitive.Provider.Props) {
  return <ToastPrimitive.Provider {...props} />
}

function ToastPortal(props: ToastPrimitive.Portal.Props) {
  return <ToastPrimitive.Portal data-slot="message-notification-portal" {...props} />
}

function ToastViewport({ className, ...props }: ToastPrimitive.Viewport.Props) {
  const { activePackId, bodyClass, effectiveMode } = useThemePack()
  return (
    <ToastPrimitive.Viewport
      aria-label={common_notifications_aria()}
      data-slot="message-notification-viewport"
      data-alook-theme={activePackId}
      data-theme-mode={effectiveMode}
      data-color-mode={effectiveMode}
      data-tn-mode={effectiveMode}
      className={cn(
        bodyClass,
        "pointer-events-none fixed left-[calc(var(--app-safe-area-left)+1rem)] right-[calc(var(--app-safe-area-right)+1rem)] top-[calc(var(--app-shell-top)+1rem)] z-100 mx-auto w-auto max-w-lg outline-none",
        className,
      )}
      {...props}
    />
  )
}

function Toast({ className, ...props }: ToastPrimitive.Root.Props) {
  return (
    <ToastPrimitive.Root
      data-slot="message-notification"
      data-type={props.toast?.type}
      swipeDirection={["up", "left", "right"]}
      className={cn(
        "group/message-notification pointer-events-auto absolute top-0 left-0 z-[calc(1000-var(--toast-index))] w-full origin-top rounded-2xl text-popover-foreground outline-none select-none focus-visible:ring-3 focus-visible:ring-ring/50",
        "[--gap:0.5rem] [--height:var(--toast-frontmost-height,var(--toast-height))] [--offset-y:calc(var(--toast-offset-y)+calc(var(--toast-index)*var(--gap))+var(--toast-swipe-movement-y))] [--peek:0.5rem] [--scale:calc(max(0,1-(var(--toast-index)*0.04)))] [--shrink:calc(1-var(--scale))]",
        "h-(--height) transform-[translateX(var(--toast-swipe-movement-x))_translateY(calc(var(--toast-swipe-movement-y)+(var(--toast-index)*var(--peek))+(var(--shrink)*var(--height))))_scale(var(--scale))] [transition:transform_300ms_cubic-bezier(0.2,0.8,0.2,1),opacity_200ms,height_150ms] motion-reduce:transition-none",
        "after:absolute after:bottom-full after:left-0 after:h-[calc(var(--gap)+1px)] after:w-full after:content-['']",
        "data-expanded:h-(--toast-height) data-expanded:transform-[translateX(var(--toast-swipe-movement-x))_translateY(var(--offset-y))]",
        "data-limited:opacity-0 data-starting-style:transform-[translateY(-150%)]",
        "[&[data-ending-style]:not([data-limited]):not([data-swipe-direction])]:transform-[translateY(-150%)]",
        "data-ending-style:data-[swipe-direction=up]:transform-[translateY(calc(var(--toast-swipe-movement-y)-150%))]",
        "data-ending-style:data-[swipe-direction=left]:transform-[translateX(calc(var(--toast-swipe-movement-x)-150%))_translateY(var(--offset-y))]",
        "data-ending-style:data-[swipe-direction=right]:transform-[translateX(calc(var(--toast-swipe-movement-x)+150%))_translateY(var(--offset-y))]",
        className,
      )}
      {...props}
    />
  )
}

function ToastContent({ className, ...props }: ToastPrimitive.Content.Props) {
  return (
    <ToastPrimitive.Content
      data-slot="message-notification-content"
      className={cn(
        "grid h-full grid-cols-[auto_minmax(0,1fr)_auto] items-start gap-x-3 gap-y-3 overflow-hidden px-5 py-4 transition-opacity duration-200 ease-out data-behind:opacity-0 data-expanded:opacity-100 motion-reduce:transition-none sm:grid-cols-[auto_minmax(0,1fr)_auto_auto] sm:items-center",
        className,
      )}
      {...props}
    />
  )
}

function ToastTitle({ className, ...props }: ToastPrimitive.Title.Props) {
  return (
    <ToastPrimitive.Title
      data-slot="message-notification-title"
      className={cn("text-sm font-semibold leading-5", className)}
      {...props}
    />
  )
}

function ToastDescription({ className, ...props }: ToastPrimitive.Description.Props) {
  return (
    <ToastPrimitive.Description
      data-slot="message-notification-description"
      className={cn("text-sm leading-5 text-muted-foreground", className)}
      {...props}
    />
  )
}

function ToastAction({
  className,
  render = <Button />,
  ...props
}: ToastPrimitive.Action.Props) {
  return (
    <ToastPrimitive.Action
      data-slot="message-notification-action"
      render={render}
      className={cn(
        "col-span-2 col-start-2 row-start-2 h-11 w-full shrink-0 sm:col-span-1 sm:col-start-3 sm:row-start-1 sm:h-8 sm:w-auto",
        className,
      )}
      {...props}
    />
  )
}

function ToastClose({
  className,
  children,
  render,
  tooltip,
  ...props
}: ToastPrimitive.Close.Props & { tooltip?: React.ReactNode }) {
  const hoverCapable = useHoverCapable()
  const resolvedTooltip = tooltip ?? props["aria-label"] ?? community_bots_tasks_close_tooltip()
  const closeElement = (
    <ToastPrimitive.Close
      data-slot="message-notification-close"
      render={render ?? <Button variant="ghost" size="icon-sm" />}
      className={cn(
        "col-start-3 row-start-1 shrink-0 text-muted-foreground hover:text-foreground sm:col-start-4",
        className,
      )}
      {...props}
    >
      {children ?? <XIcon aria-hidden="true" />}
    </ToastPrimitive.Close>
  )

  if (!hoverCapable || !resolvedTooltip) {
    return closeElement
  }

  return (
    <Tooltip>
      <TooltipTrigger render={closeElement} />
      <TooltipContent>{resolvedTooltip}</TooltipContent>
    </Tooltip>
  )
}

function resolveToastIcon(toastItem: ToastPrimitive.Root.ToastObject<MessageNotificationData>) {
  const customIcon = toastItem.data?.icon
  const statusIcon = toastItem.type === "success"
    ? <CircleCheckIcon />
    : toastItem.type === "info"
      ? <InfoIcon />
      : toastItem.type === "warning"
        ? <TriangleAlertIcon />
        : toastItem.type === "error"
          ? <OctagonXIcon />
          : toastItem.type === "loading"
            ? <Loader2Icon className="animate-spin motion-reduce:animate-none" />
            : null
  return customIcon ?? statusIcon
}

function ToastIcon({ toastItem, icon }: { toastItem: ToastPrimitive.Root.ToastObject<MessageNotificationData>; icon: React.ReactNode }) {
  if (!icon) return null

  return (
    <span
      aria-hidden="true"
      data-slot="message-notification-icon"
      className={cn(
        "flex size-10 shrink-0 items-center justify-center [&_svg]:pointer-events-none [&_svg:not([class*='size-'])]:size-5",
        !toastItem.data?.bareIcon && "rounded-lg",
        !toastItem.data?.bareIcon && (
          toastItem.type === "warning"
            ? "bg-warning/15 text-warning"
            : toastItem.type === "error"
              ? "bg-destructive/10 text-destructive"
              : toastItem.type === "success"
                ? "bg-primary/10 text-primary"
                : "bg-muted text-muted-foreground"
        ),
      )}
    >
      {icon}
    </span>
  )
}

function ToastList() {
  const { toasts } = ToastPrimitive.useToastManager<MessageNotificationData>()

  return toasts.map((toastItem) => {
    const icon = resolveToastIcon(toastItem)
    const hasIcon = Boolean(icon)
    const closeLabel = toastItem.data?.closeLabel ?? errors_toast_close_notification()

    return (
      <Toast
        key={toastItem.id}
        toast={toastItem}
        data-testid={toastItem.data?.testId}
      >
        <Card surface="sticker" size="sm" className="h-full gap-0 py-0">
          <ToastContent
            className={hasIcon
              ? undefined
              : "grid-cols-[minmax(0,1fr)_auto] sm:grid-cols-[minmax(0,1fr)_auto_auto]"}
          >
            <ToastIcon toastItem={toastItem} icon={icon} />
            <div className={cn(
              "row-start-1 flex min-w-0 flex-col gap-1",
              hasIcon ? "col-start-2" : "col-start-1",
            )}>
              <ToastTitle />
              <ToastDescription />
            </div>
            <ToastAction
              className={hasIcon
                ? undefined
                : "col-span-2 col-start-1 sm:col-span-1 sm:col-start-2"}
            />
            <ToastClose
              aria-label={closeLabel}
              tooltip={closeLabel}
              className={hasIcon ? undefined : "col-start-2 sm:col-start-3"}
            >
              <XIcon aria-hidden="true" />
              <span className="sr-only">{closeLabel}</span>
            </ToastClose>
          </ToastContent>
        </Card>
      </Toast>
    )
  })
}

function MessageNotificationToaster({
  toastManager = messageNotification,
  ...props
}: ToastPrimitive.Provider.Props) {
  return (
    <ToastProvider toastManager={toastManager} limit={3} {...props}>
      <ToastPortal>
        <ToastViewport>
          <ToastList />
        </ToastViewport>
      </ToastPortal>
    </ToastProvider>
  )
}

export {
  MessageNotificationToaster,
  Toast,
  ToastAction,
  ToastClose,
  ToastContent,
  ToastDescription,
  ToastPortal,
  ToastProvider,
  ToastTitle,
  ToastViewport,
  messageNotification,
}
