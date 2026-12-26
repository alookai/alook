"use client"

import * as React from "react"
import { Menu as MenuPrimitive } from "@base-ui/react/menu"

import { useHoverCapable } from "@/hooks/use-hover-capable"
import { useSafeAreaBoundary } from "@/hooks/use-safe-area-boundary"

import { cn } from "@/lib/utils"
import { ChevronRightIcon, CheckIcon } from "@/components/icons/lucide";
import { ScrollAreaContent, ScrollAreaRoot, ScrollAreaViewport, ScrollBar } from "./scroll-area"
import { NativeBackRoot, useNativeBackPopupRender, useNativeBackRoot } from "./native-back-layer"
import { useOverlayFinalFocus, useOverlayPopupRef } from "./overlay-focus"
import { useBaseUiPortalContainer } from "@/lib/theme/portal-container"

function DropdownMenu({ highlightItemOnHover, ...props }: MenuPrimitive.Root.Props) {
  const back = useNativeBackRoot(props.onOpenChangeComplete)
  const hoverCapable = useHoverCapable()
  return <NativeBackRoot value={back.owner}><MenuPrimitive.Root data-slot="dropdown-menu" highlightItemOnHover={highlightItemOnHover ?? hoverCapable} {...props} onOpenChangeComplete={back.complete} /></NativeBackRoot>
}

function DropdownMenuPortal({ container, ...props }: MenuPrimitive.Portal.Props) {
  const resolvedContainer = useBaseUiPortalContainer(container)
  return <MenuPrimitive.Portal data-slot="dropdown-menu-portal" container={resolvedContainer} {...props} />
}

function DropdownMenuTrigger({ ...props }: MenuPrimitive.Trigger.Props) {
  return <MenuPrimitive.Trigger data-slot="dropdown-menu-trigger" {...props} />
}

function DropdownMenuSafeAreaPositioner(props: MenuPrimitive.Positioner.Props) {
  const safeBoundary = useSafeAreaBoundary()
  return <MenuPrimitive.Positioner collisionBoundary={safeBoundary} {...props} />
}

function DropdownMenuContent({
  align = "start",
  alignOffset = 0,
  side = "bottom",
  sideOffset = 4,
  anchor,
  positionMethod,
  collisionPadding,
  collisionAvoidance,
  className,
  children,
  initialFocus,
  finalFocus,
  ref,
  render,
  ...props
}: MenuPrimitive.Popup.Props & {
  initialFocus?: MenuPrimitive.Popup.Props["finalFocus"]
} &
  Pick<
    MenuPrimitive.Positioner.Props,
    | "align"
    | "alignOffset"
    | "side"
    | "sideOffset"
    | "anchor"
    | "positionMethod"
    | "collisionPadding"
    | "collisionAvoidance"
  >) {
  const renderPopup = useNativeBackPopupRender<MenuPrimitive.Popup.State>(render)
  const popupRef = React.useRef<HTMLDivElement>(null)
  const mergedRef = useOverlayPopupRef(popupRef, ref)
  const resolvedFinalFocus = useOverlayFinalFocus(finalFocus, popupRef)
  const initialFocusProps = (initialFocus === undefined
    ? undefined
    : { initialFocus }) as Partial<MenuPrimitive.Popup.Props> | undefined
  const portalContainer = useBaseUiPortalContainer()
  return (
    <MenuPrimitive.Portal container={portalContainer}>
      <DropdownMenuSafeAreaPositioner
        className="isolate z-70 outline-none"
        align={align}
        alignOffset={alignOffset}
        side={side}
        sideOffset={sideOffset}
        anchor={anchor}
        positionMethod={positionMethod}
        collisionPadding={collisionPadding}
        collisionAvoidance={collisionAvoidance}
      >
        <MenuPrimitive.Popup
          data-slot="dropdown-menu-content"
          data-alook-popup-motion=""
          className={cn("pointer-events-auto z-50 flex max-h-(--available-height) w-(--anchor-width) min-w-32 origin-(--transform-origin) flex-col overflow-hidden rounded-lg bg-popover p-0 text-popover-foreground shadow-md ring-1 ring-foreground/10 outline-none data-closed:overflow-hidden", className )}
          {...props}
          {...initialFocusProps}
          ref={mergedRef}
          finalFocus={resolvedFinalFocus}
          render={renderPopup}
        >
          <ScrollAreaRoot className="flex min-h-0 flex-1 flex-col">
            <ScrollAreaViewport className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto">
              <ScrollAreaContent data-alook-menu-items="" className="p-2">{children}</ScrollAreaContent>
            </ScrollAreaViewport>
            <ScrollBar />
          </ScrollAreaRoot>
        </MenuPrimitive.Popup>
      </DropdownMenuSafeAreaPositioner>
    </MenuPrimitive.Portal>
  )
}

function DropdownMenuGroup({ ...props }: MenuPrimitive.Group.Props) {
  return <MenuPrimitive.Group data-slot="dropdown-menu-group" {...props} />
}

function DropdownMenuLabel({
  className,
  inset,
  ...props
}: MenuPrimitive.GroupLabel.Props & {
  inset?: boolean
}) {
  return (
    <MenuPrimitive.GroupLabel
      data-slot="dropdown-menu-label"
      data-inset={inset}
      className={cn(
        "px-2 py-2 text-xs font-medium text-muted-foreground data-inset:pl-7",
        className
      )}
      {...props}
    />
  )
}

function DropdownMenuItem({
  className,
  inset,
  variant = "default",
  ...props
}: MenuPrimitive.Item.Props & {
  inset?: boolean
  variant?: "default" | "destructive"
}) {
  return (
    <MenuPrimitive.Item
      data-slot="dropdown-menu-item"
      data-inset={inset}
      data-variant={variant}
      className={cn(
        "group/dropdown-menu-item relative flex cursor-default touch-manipulation items-center gap-2 rounded-md px-2 py-2 text-sm outline-hidden select-none max-sm:min-h-11 pointer-coarse:min-h-11 pointer-coarse:cursor-pointer focus:bg-accent focus:text-accent-foreground not-data-[variant=destructive]:focus:**:text-accent-foreground data-inset:pl-7 data-[variant=destructive]:text-destructive data-[variant=destructive]:focus:bg-destructive/10 data-[variant=destructive]:focus:text-destructive dark:data-[variant=destructive]:focus:bg-destructive/20 data-disabled:pointer-events-none data-disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4 data-[variant=destructive]:*:[svg]:text-destructive",
        className
      )}
      {...props}
    />
  )
}

function DropdownMenuSub({ highlightItemOnHover, ...props }: MenuPrimitive.SubmenuRoot.Props) {
  const back = useNativeBackRoot(props.onOpenChangeComplete)
  const hoverCapable = useHoverCapable()
  return <NativeBackRoot value={back.owner}><MenuPrimitive.SubmenuRoot data-slot="dropdown-menu-sub" highlightItemOnHover={highlightItemOnHover ?? hoverCapable} {...props} onOpenChangeComplete={back.complete} /></NativeBackRoot>
}

function DropdownMenuSubTrigger({
  className,
  inset,
  children,
  ...props
}: MenuPrimitive.SubmenuTrigger.Props & {
  inset?: boolean
}) {
  return (
    <MenuPrimitive.SubmenuTrigger
      data-slot="dropdown-menu-sub-trigger"
      data-inset={inset}
      className={cn(
        "flex cursor-default touch-manipulation items-center gap-2 rounded-md px-2 py-2 text-sm outline-hidden select-none max-sm:min-h-11 pointer-coarse:min-h-11 pointer-coarse:cursor-pointer focus:bg-accent focus:text-accent-foreground not-data-[variant=destructive]:focus:**:text-accent-foreground data-inset:pl-7 data-popup-open:bg-accent data-popup-open:text-accent-foreground data-open:bg-accent data-open:text-accent-foreground [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
        className
      )}
      {...props}
    >
      {children}
      <ChevronRightIcon className="ml-auto" />
    </MenuPrimitive.SubmenuTrigger>
  )
}

function DropdownMenuSubContent({
  align = "start",
  alignOffset = -3,
  side = "right",
  sideOffset = 0,
  className,
  ...props
}: React.ComponentProps<typeof DropdownMenuContent>) {
  return (
    <DropdownMenuContent
      data-slot="dropdown-menu-sub-content"
      className={cn("w-auto min-w-24 rounded-lg bg-popover p-0 text-popover-foreground shadow-lg ring-1 ring-foreground/10", className )}
      align={align}
      alignOffset={alignOffset}
      side={side}
      sideOffset={sideOffset}
      {...props}
    />
  )
}

function DropdownMenuCheckboxItem({
  className,
  children,
  checked,
  inset,
  ...props
}: MenuPrimitive.CheckboxItem.Props & {
  inset?: boolean
}) {
  return (
    <MenuPrimitive.CheckboxItem
      data-slot="dropdown-menu-checkbox-item"
      data-inset={inset}
      className={cn(
        "relative flex cursor-default touch-manipulation items-center gap-2 rounded-md py-2 pr-8 pl-2 text-sm outline-hidden select-none max-sm:min-h-11 pointer-coarse:min-h-11 pointer-coarse:cursor-pointer focus:bg-accent focus:text-accent-foreground focus:**:text-accent-foreground data-inset:pl-7 data-disabled:pointer-events-none data-disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
        className
      )}
      checked={checked}
      {...props}
    >
      <span
        className="pointer-events-none absolute right-2 flex items-center justify-center"
        data-slot="dropdown-menu-checkbox-item-indicator"
      >
        <MenuPrimitive.CheckboxItemIndicator>
          <CheckIcon
          />
        </MenuPrimitive.CheckboxItemIndicator>
      </span>
      {children}
    </MenuPrimitive.CheckboxItem>
  )
}

function DropdownMenuRadioGroup({ ...props }: MenuPrimitive.RadioGroup.Props) {
  return (
    <MenuPrimitive.RadioGroup
      data-slot="dropdown-menu-radio-group"
      {...props}
    />
  )
}

function DropdownMenuRadioItem({
  className,
  children,
  inset,
  ...props
}: MenuPrimitive.RadioItem.Props & {
  inset?: boolean
}) {
  return (
    <MenuPrimitive.RadioItem
      data-slot="dropdown-menu-radio-item"
      data-inset={inset}
      className={cn(
        "relative flex cursor-default touch-manipulation items-center gap-2 rounded-md py-2 pr-8 pl-2 text-sm outline-hidden select-none max-sm:min-h-11 pointer-coarse:min-h-11 pointer-coarse:cursor-pointer focus:bg-accent focus:text-accent-foreground focus:**:text-accent-foreground data-inset:pl-7 data-disabled:pointer-events-none data-disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
        className
      )}
      {...props}
    >
      <span
        className="pointer-events-none absolute right-2 flex items-center justify-center"
        data-slot="dropdown-menu-radio-item-indicator"
      >
        <MenuPrimitive.RadioItemIndicator>
          <CheckIcon
          />
        </MenuPrimitive.RadioItemIndicator>
      </span>
      {children}
    </MenuPrimitive.RadioItem>
  )
}

function DropdownMenuSeparator({
  className,
  ...props
}: MenuPrimitive.Separator.Props) {
  return (
    <MenuPrimitive.Separator
      data-slot="dropdown-menu-separator"
      className={cn("-mx-2 my-2 h-px bg-border", className)}
      {...props}
    />
  )
}

function DropdownMenuShortcut({
  className,
  ...props
}: React.ComponentProps<"span">) {
  return (
    <span
      data-slot="dropdown-menu-shortcut"
      className={cn(
        "ml-auto text-xs tracking-widest text-muted-foreground group-focus/dropdown-menu-item:text-accent-foreground",
        className
      )}
      {...props}
    />
  )
}

export {
  DropdownMenu,
  DropdownMenuPortal,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuLabel,
  DropdownMenuItem,
  DropdownMenuCheckboxItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuSub,
  DropdownMenuSubTrigger,
  DropdownMenuSubContent,
}
