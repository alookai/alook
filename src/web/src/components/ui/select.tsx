"use client"

import * as React from "react"
import { Select as SelectPrimitive } from "@base-ui/react/select"

import { useHoverCapable } from "@/hooks/use-hover-capable"
import { useSafeAreaBoundary } from "@/hooks/use-safe-area-boundary"

import { cn } from "@/lib/utils"
import { ChevronDownIcon, CheckIcon, ChevronUpIcon } from "@/components/icons/lucide";
import { ScrollAreaContent, ScrollAreaRoot, ScrollAreaViewport, ScrollBar } from "./scroll-area"
import { NativeBackRoot, useNativeBackPopupRender, useNativeBackRoot } from "./native-back-layer"
import { useBaseUiPortalContainer } from "@/lib/theme/portal-container"

function Select<Value, Multiple extends boolean | undefined = false>({ highlightItemOnHover, ...props }: SelectPrimitive.Root.Props<Value, Multiple>) {
  const back = useNativeBackRoot(props.onOpenChangeComplete)
  const hoverCapable = useHoverCapable()
  return <NativeBackRoot value={back.owner}><SelectPrimitive.Root highlightItemOnHover={highlightItemOnHover ?? hoverCapable} {...props} onOpenChangeComplete={back.complete} /></NativeBackRoot>
}

function SelectGroup({ className, ...props }: SelectPrimitive.Group.Props) {
  return (
    <SelectPrimitive.Group
      data-slot="select-group"
      className={cn("scroll-my-1 p-1", className)}
      {...props}
    />
  )
}

function SelectValue({ className, ...props }: SelectPrimitive.Value.Props) {
  return (
    <SelectPrimitive.Value
      data-slot="select-value"
      className={cn("flex flex-1 text-left", className)}
      {...props}
    />
  )
}

function SelectTrigger({
  className,
  size = "default",
  children,
  ...props
}: SelectPrimitive.Trigger.Props & {
  size?: "sm" | "default"
}) {
  return (
    <SelectPrimitive.Trigger
      data-slot="select-trigger"
      data-size={size}
      className={cn(
        "alook-field-touch relative flex w-fit items-center justify-between gap-2 rounded-lg border border-input bg-control-field py-2 pr-2 pl-2.5 text-sm whitespace-nowrap transition-colors outline-none select-none hover:bg-control-field-hover focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-50 aria-invalid:border-destructive aria-invalid:ring-3 aria-invalid:ring-destructive/20 data-placeholder:text-muted-foreground data-[size=default]:h-8 data-[size=sm]:h-7 data-[size=sm]:rounded-[min(var(--radius-md),10px)] *:data-[slot=select-value]:line-clamp-1 *:data-[slot=select-value]:flex *:data-[slot=select-value]:items-center *:data-[slot=select-value]:gap-2 dark:aria-invalid:border-destructive/50 dark:aria-invalid:ring-destructive/40 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
        className
      )}
      {...props}
    >
      {children}
      <SelectPrimitive.Icon
        render={
          <ChevronDownIcon className="pointer-events-none size-4 text-muted-foreground" />
        }
      />
    </SelectPrimitive.Trigger>
  )
}

function SelectSafeAreaPositioner(props: SelectPrimitive.Positioner.Props) {
  const safeBoundary = useSafeAreaBoundary()
  return (
    <SelectPrimitive.Positioner collisionBoundary={safeBoundary} {...props} />
  )
}

function SelectContent({
  className,
  children,
  side = "bottom",
  sideOffset = 4,
  align = "center",
  alignOffset = 0,
  alignItemWithTrigger = true,
  portalContainer,
  render,
  ...props
}: SelectPrimitive.Popup.Props & { portalContainer?: React.ComponentProps<typeof SelectPrimitive.Portal>["container"] } &
  Pick<
    SelectPrimitive.Positioner.Props,
    "align" | "alignOffset" | "side" | "sideOffset" | "alignItemWithTrigger"
  >) {
  const renderPopup = useNativeBackPopupRender<SelectPrimitive.Popup.State>(render)
  const resolvedContainer = useBaseUiPortalContainer(portalContainer)
  return (
    <SelectPrimitive.Portal container={resolvedContainer}>
      <SelectSafeAreaPositioner
        side={side}
        sideOffset={sideOffset}
        align={align}
        alignOffset={alignOffset}
        alignItemWithTrigger={alignItemWithTrigger}
        className="isolate z-70"
      >
        <SelectPrimitive.Popup
          data-slot="select-content"
          data-alook-popup-motion=""
          data-align-trigger={alignItemWithTrigger}
          className={cn("pointer-events-auto relative isolate z-50 flex max-h-(--available-height) w-(--anchor-width) min-w-36 origin-(--transform-origin) flex-col overflow-hidden rounded-lg bg-popover text-popover-foreground shadow-md ring-1 ring-foreground/10", className )}
          {...props}
          render={renderPopup}
        >
          <SelectScrollUpButton />
          <ScrollAreaRoot className="flex min-h-0 flex-1 flex-col">
            <ScrollAreaViewport
              render={<SelectPrimitive.List />}
              className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto"
            >
              <ScrollAreaContent data-alook-menu-items="" className="p-1">{children}</ScrollAreaContent>
            </ScrollAreaViewport>
            <ScrollBar />
          </ScrollAreaRoot>
          <SelectScrollDownButton />
        </SelectPrimitive.Popup>
      </SelectSafeAreaPositioner>
    </SelectPrimitive.Portal>
  )
}

function SelectLabel({
  className,
  ...props
}: SelectPrimitive.GroupLabel.Props) {
  return (
    <SelectPrimitive.GroupLabel
      data-slot="select-label"
      className={cn("px-2 py-1 text-xs text-muted-foreground", className)}
      {...props}
    />
  )
}

function SelectItem({
  className,
  children,
  ...props
}: SelectPrimitive.Item.Props) {
  return (
    <SelectPrimitive.Item
      data-slot="select-item"
      className={cn(
        "relative flex w-full cursor-default touch-manipulation items-center gap-2 rounded-md py-1 pr-8 pl-1.5 text-sm outline-hidden select-none max-sm:min-h-11 pointer-coarse:min-h-11 pointer-coarse:cursor-pointer focus:bg-accent focus:text-accent-foreground not-data-[variant=destructive]:focus:**:text-accent-foreground data-disabled:pointer-events-none data-disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4 *:[span]:last:flex *:[span]:last:items-center *:[span]:last:gap-2",
        className
      )}
      {...props}
    >
      <SelectPrimitive.ItemText className="flex flex-1 shrink-0 gap-2 whitespace-nowrap">
        {children}
      </SelectPrimitive.ItemText>
      <SelectPrimitive.ItemIndicator
        render={
          <span className="pointer-events-none absolute right-2 flex size-4 items-center justify-center" />
        }
      >
        <CheckIcon className="pointer-events-none" />
      </SelectPrimitive.ItemIndicator>
    </SelectPrimitive.Item>
  )
}

function SelectSeparator({
  className,
  ...props
}: SelectPrimitive.Separator.Props) {
  return (
    <SelectPrimitive.Separator
      data-slot="select-separator"
      className={cn("pointer-events-none -mx-1 my-1 h-px bg-border", className)}
      {...props}
    />
  )
}

function SelectScrollUpButton({
  className,
  ...props
}: React.ComponentProps<typeof SelectPrimitive.ScrollUpArrow>) {
  return (
    <SelectPrimitive.ScrollUpArrow
      data-slot="select-scroll-up-button"
      className={cn(
        "inset-x-0 top-0 z-10 flex w-full cursor-default items-center justify-center bg-popover py-1 [&_svg:not([class*='size-'])]:size-4",
        className
      )}
      {...props}
    >
      <ChevronUpIcon
      />
    </SelectPrimitive.ScrollUpArrow>
  )
}

function SelectScrollDownButton({
  className,
  ...props
}: React.ComponentProps<typeof SelectPrimitive.ScrollDownArrow>) {
  return (
    <SelectPrimitive.ScrollDownArrow
      data-slot="select-scroll-down-button"
      className={cn(
        "inset-x-0 bottom-0 z-10 flex w-full cursor-default items-center justify-center bg-popover py-1 [&_svg:not([class*='size-'])]:size-4",
        className
      )}
      {...props}
    >
      <ChevronDownIcon
      />
    </SelectPrimitive.ScrollDownArrow>
  )
}

export {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectScrollDownButton,
  SelectScrollUpButton,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
}
