"use client"

import { useAtom, useCreateAtom } from "@tanstack/react-store";
import * as React from "react"
import { ContextMenu as ContextMenuPrimitive } from "@base-ui/react/context-menu"
import { useRender } from "@base-ui/react/use-render"

import { useHoverCapable } from "@/hooks/use-hover-capable"
import { useSafeAreaBoundary } from "@/hooks/use-safe-area-boundary"

import { cn } from "@/lib/utils"
import { ChevronRightIcon, CheckIcon } from "@/components/icons/lucide";
import { useAuthenticatedContextMenuPolicy } from "@/components/runtime/authenticated-context-menu-boundary"
import { ScrollAreaContent, ScrollAreaRoot, ScrollAreaViewport, ScrollBar } from "./scroll-area"
import { NativeBackRoot, useNativeBackPopupRender, useNativeBackRoot } from "./native-back-layer"
import { useOverlayFinalFocus, useOverlayPopupRef } from "./overlay-focus"
import { useBaseUiPortalContainer } from "@/lib/theme/portal-container"

type NativeContextGesture = {
  token: number
  source: EventTarget
  pointerId: number | null
  pointerType: string
  button: number
  ctrlKey: boolean
  startedAt: number
  clientX: number
  clientY: number
}

const LONG_PRESS_MOVE_THRESHOLD_PX = 10
const claimedContextMenuTouchStarts = new WeakSet<Event>()

type NativeContextGestureController = {
  current(): NativeContextGesture | null
  isDisabled(): boolean
  arm(event: React.PointerEvent<HTMLElement>): void
  clear(token: number): void
  beginTouch(event: React.TouchEvent<HTMLElement>, cancelBaseLongPress: () => void): void
  finishTouch(event: React.TouchEvent<HTMLElement>): void
  cancelTouch(): void
}

const NativeContextGestureContext = React.createContext<NativeContextGestureController | null>(null)

function contextPointerId(event: MouseEvent): number | null {
  return "pointerId" in event && typeof event.pointerId === "number"
    ? event.pointerId
    : null
}

export function isSecondaryContextPointer({ button, ctrlKey }: Pick<MouseEvent, "button" | "ctrlKey">) {
  return button === 2 || (button === 0 && ctrlKey)
}

export function isKeyboardContextMenu({ key, shiftKey }: Pick<KeyboardEvent, "key" | "shiftKey">) {
  return key === "ContextMenu" || (key === "F10" && shiftKey)
}

export function nativeContextGestureMatches(
  gesture: NativeContextGesture,
  event: MouseEvent,
  source: EventTarget,
): boolean {
  if (gesture.source !== source || !isSecondaryContextPointer(event)) return false
  const pointerId = contextPointerId(event)
  return gesture.pointerId === null || pointerId === null || gesture.pointerId === pointerId
}

function ContextMenu({
  disabled,
  highlightItemOnHover,
  onOpenChange,
  ...props
}: ContextMenuPrimitive.Root.Props) {
  const back = useNativeBackRoot(props.onOpenChangeComplete)
  const policy = useAuthenticatedContextMenuPolicy()
  const hoverCapable = useHoverCapable()
  const nextTokenRef = React.useRef(0)
  const gestureRef = React.useRef<NativeContextGesture | null>(null)
  const touchActiveRef = React.useRef(false)
  const openedDuringTouchRef = React.useRef(false)
  const touchMoveCleanupRef = React.useRef<(() => void) | null>(null)
  const [gesture, setGesture] = useAtom(useCreateAtom<NativeContextGesture | null>(null))

  const clearTouchMoveWatch = React.useCallback(() => {
    touchMoveCleanupRef.current?.()
    touchMoveCleanupRef.current = null
  }, [])

  const beginTouch = React.useCallback((
    event: React.TouchEvent<HTMLElement>,
    cancelBaseLongPress: () => void,
  ) => {
    clearTouchMoveWatch()
    touchActiveRef.current = true
    openedDuringTouchRef.current = false
    const touch = event.touches[0]
    const win = event.currentTarget?.ownerDocument?.defaultView
    if (!touch || !win) return
    const startX = touch.clientX
    const startY = touch.clientY
    const onMove = (moveEvent: TouchEvent) => {
      if (moveEvent.touches.length !== 1) {
        clearTouchMoveWatch()
        cancelBaseLongPress()
        return
      }
      const next = moveEvent.touches[0]
      if (
        !next
        || Math.abs(next.clientX - startX) > LONG_PRESS_MOVE_THRESHOLD_PX
        || Math.abs(next.clientY - startY) > LONG_PRESS_MOVE_THRESHOLD_PX
      ) {
        clearTouchMoveWatch()
        cancelBaseLongPress()
      }
    }
    win.addEventListener("touchmove", onMove, { capture: true, passive: true })
    touchMoveCleanupRef.current = () => win.removeEventListener("touchmove", onMove, true)
  }, [clearTouchMoveWatch])

  const finishTouch = React.useCallback((event: React.TouchEvent<HTMLElement>) => {
    if (event.touches.length > 0) return
    clearTouchMoveWatch()
    if (openedDuringTouchRef.current) event.preventDefault()
    touchActiveRef.current = false
    openedDuringTouchRef.current = false
  }, [clearTouchMoveWatch])

  const cancelTouch = React.useCallback(() => {
    clearTouchMoveWatch()
    touchActiveRef.current = false
    openedDuringTouchRef.current = false
  }, [clearTouchMoveWatch])

  const clear = React.useCallback((token: number) => {
    if (gestureRef.current?.token !== token) return
    gestureRef.current = null
    setGesture((current) => current?.token === token ? null : current)
  }, [setGesture])

  const arm = React.useCallback((event: React.PointerEvent<HTMLElement>) => {
    if (disabled || !policy || !isSecondaryContextPointer(event.nativeEvent)) return
    if (policy.disposition(event.nativeEvent) !== "native") return
    const nativeEvent = event.nativeEvent
    const next: NativeContextGesture = {
      token: ++nextTokenRef.current,
      source: event.currentTarget,
      pointerId: contextPointerId(nativeEvent),
      pointerType: nativeEvent.pointerType,
      button: nativeEvent.button,
      ctrlKey: nativeEvent.ctrlKey,
      startedAt: nativeEvent.timeStamp,
      clientX: nativeEvent.clientX,
      clientY: nativeEvent.clientY,
    }
    gestureRef.current = next
    setGesture(next)
  }, [disabled, policy, setGesture])

  React.useEffect(() => {
    if (!gesture) return
    const { token, pointerId } = gesture
    const clearMatchingPointer = (event: PointerEvent) => {
      if (pointerId === null || pointerId === event.pointerId) clear(token)
    }
    const clearOnBlur = () => clear(token)
    window.addEventListener("pointerup", clearMatchingPointer, true)
    window.addEventListener("pointercancel", clearMatchingPointer, true)
    window.addEventListener("blur", clearOnBlur)
    return () => {
      window.removeEventListener("pointerup", clearMatchingPointer, true)
      window.removeEventListener("pointercancel", clearMatchingPointer, true)
      window.removeEventListener("blur", clearOnBlur)
    }
  }, [clear, gesture])

  React.useEffect(() => () => {
    gestureRef.current = null
    clearTouchMoveWatch()
  }, [clearTouchMoveWatch])

  const controller = React.useMemo<NativeContextGestureController>(() => ({
    current: () => gestureRef.current,
    isDisabled: () => Boolean(disabled || gestureRef.current !== null),
    arm,
    clear,
    beginTouch,
    finishTouch,
    cancelTouch,
  }), [arm, beginTouch, cancelTouch, clear, disabled, finishTouch])

  return (
    <NativeBackRoot value={back.owner}><NativeContextGestureContext.Provider value={controller}>
      <ContextMenuPrimitive.Root
        data-slot="context-menu"
        disabled={disabled || gesture !== null}
        highlightItemOnHover={highlightItemOnHover ?? hoverCapable}
        {...props}
        onOpenChange={(nextOpen, details) => {
          onOpenChange?.(nextOpen, details)
          if (details.isCanceled) return
          if (nextOpen) {
            clearTouchMoveWatch()
            if (touchActiveRef.current || details.event?.type.startsWith("touch")) {
              openedDuringTouchRef.current = true
            }
          } else {
            openedDuringTouchRef.current = false
          }
        }}
        onOpenChangeComplete={back.complete}
      />
    </NativeContextGestureContext.Provider></NativeBackRoot>
  )
}

function ContextMenuPortal({ container, ...props }: ContextMenuPrimitive.Portal.Props) {
  const resolvedContainer = useBaseUiPortalContainer(container)
  return (
    <ContextMenuPrimitive.Portal data-slot="context-menu-portal" container={resolvedContainer} {...props} />
  )
}

type ContextMenuTriggerElementProps = React.ComponentPropsWithRef<"div"> & {
  renderProp?: ContextMenuPrimitive.Trigger.Props["render"]
  suppressStopRef: React.RefObject<boolean>
  baseTouchCancelRef: React.RefObject<React.TouchEventHandler<HTMLDivElement> | undefined>
}

const ContextMenuTriggerElement = React.forwardRef<HTMLDivElement, ContextMenuTriggerElementProps>(
  function ContextMenuTriggerElement(
    { renderProp, suppressStopRef, baseTouchCancelRef, onTouchStart, onTouchCancel, ...elementProps },
    ref,
  ) {
    const wrappedTouchStart = onTouchStart
      ? (event: React.TouchEvent<HTMLDivElement>) => {
          baseTouchCancelRef.current = onTouchCancel
          const originalStopPropagation = event.stopPropagation
          const hasOwnStop = Object.prototype.hasOwnProperty.call(event, "stopPropagation")
          event.stopPropagation = () => {
            if (suppressStopRef.current) return
            originalStopPropagation.call(event)
          }
          try {
            onTouchStart(event)
          } finally {
            suppressStopRef.current = false
            if (hasOwnStop) event.stopPropagation = originalStopPropagation
            else Reflect.deleteProperty(event, "stopPropagation")
          }
        }
      : undefined
    return useRender<ContextMenuPrimitive.Trigger.State & Record<string, unknown>, HTMLDivElement>({
      defaultTagName: "div",
      render: renderProp,
      state: { open: "data-popup-open" in elementProps },
      ref,
      props: {
        ...elementProps,
        onTouchStart: wrappedTouchStart,
        onTouchCancel,
      },
    })
  },
)

function ContextMenuTrigger({
  className,
  render,
  onPointerDownCapture,
  onPointerLeave,
  onContextMenu,
  onKeyDown,
  onTouchStart,
  onTouchEnd,
  onTouchCancel,
  ...props
}: ContextMenuPrimitive.Trigger.Props) {
  const policy = useAuthenticatedContextMenuPolicy()
  const gestureController = React.useContext(NativeContextGestureContext)
  const suppressBaseUITouchStartStopRef = React.useRef(false)
  const baseTouchCancelRef = React.useRef<React.TouchEventHandler<HTMLDivElement> | undefined>(undefined)
  const internalTouchCancelRef = React.useRef(false)
  const cancelBaseLongPress = React.useCallback(() => {
    internalTouchCancelRef.current = true
    try {
      baseTouchCancelRef.current?.({} as React.TouchEvent<HTMLDivElement>)
    } finally {
      internalTouchCancelRef.current = false
    }
  }, [])
  return (
    <ContextMenuPrimitive.Trigger
      data-slot="context-menu-trigger"
      className={cn("select-none", className)}
      render={
        <ContextMenuTriggerElement
          renderProp={render}
          suppressStopRef={suppressBaseUITouchStartStopRef}
          baseTouchCancelRef={baseTouchCancelRef}
        />
      }
      onPointerDownCapture={(event) => {
        onPointerDownCapture?.(event)
        gestureController?.arm(event)
      }}
      onPointerLeave={(event) => {
        onPointerLeave?.(event)
        const gesture = gestureController?.current()
        if (gesture && gesture.source === event.currentTarget) {
          gestureController?.clear(gesture.token)
        }
      }}
      onTouchStart={(event) => {
        onTouchStart?.(event)
        if (event.touches.length !== 1) {
          gestureController?.cancelTouch()
          return
        }
        if (event.nativeEvent && claimedContextMenuTouchStarts.has(event.nativeEvent)) {
          event.preventBaseUIHandler?.()
          return
        }
        if (event.baseUIHandlerPrevented || gestureController?.isDisabled()) {
          gestureController?.cancelTouch()
          return
        }
        if (event.nativeEvent) claimedContextMenuTouchStarts.add(event.nativeEvent)
        gestureController?.beginTouch(event, cancelBaseLongPress)
        suppressBaseUITouchStartStopRef.current = true
      }}
      onTouchEnd={(event) => {
        onTouchEnd?.(event)
        gestureController?.finishTouch(event)
      }}
      onTouchCancel={(event) => {
        if (!internalTouchCancelRef.current) onTouchCancel?.(event)
        gestureController?.cancelTouch()
      }}
      onContextMenu={(event) => {
        onContextMenu?.(event)
        const gesture = gestureController?.current()
        if (!gesture) return
        const matches = nativeContextGestureMatches(
          gesture,
          event.nativeEvent,
          event.currentTarget,
        ) && policy?.disposition(event.nativeEvent) === "native"
        if (matches) event.preventBaseUIHandler()
        gestureController?.clear(gesture.token)
      }}
      onKeyDown={(event) => {
        onKeyDown?.(event)
        if (event.defaultPrevented || !isKeyboardContextMenu(event.nativeEvent)) return
        event.preventDefault()
        const rect = event.currentTarget.getBoundingClientRect()
        event.currentTarget.dispatchEvent(new MouseEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          button: 2,
          clientX: rect.left + rect.width / 2,
          clientY: rect.top + rect.height / 2,
        }))
      }}
      {...props}
    />
  )
}

const contextMenuSubContext = React.createContext(false)

function ContextMenuSafeAreaPositioner(
  props: ContextMenuPrimitive.Positioner.Props,
) {
  const safeBoundary = useSafeAreaBoundary()
  return (
    <ContextMenuPrimitive.Positioner collisionBoundary={safeBoundary} {...props} />
  )
}

function ContextMenuContent({
  className,
  children,
  finalFocus,
  ref,
  render,
  align = "start",
  alignOffset = 4,
  side = "right",
  sideOffset = 0,
  ...props
}: ContextMenuPrimitive.Popup.Props &
  Pick<
    ContextMenuPrimitive.Positioner.Props,
    "align" | "alignOffset" | "side" | "sideOffset"
  >) {
  const isSubmenu = React.useContext(contextMenuSubContext)
  const renderPopup = useNativeBackPopupRender<ContextMenuPrimitive.Popup.State>(render)
  const popupRef = React.useRef<HTMLDivElement>(null)
  const mergedRef = useOverlayPopupRef(popupRef, ref)
  const resolvedFinalFocus = useOverlayFinalFocus(finalFocus, popupRef)
  const portalContainer = useBaseUiPortalContainer()
  return (
    <ContextMenuPrimitive.Portal container={portalContainer}>
      {!isSubmenu && (
        <ContextMenuPrimitive.Backdrop
          data-slot="context-menu-backdrop"
          className="fixed inset-0 z-70"
        />
      )}
      <ContextMenuSafeAreaPositioner
        className="isolate z-70 outline-none"
        align={align}
        alignOffset={alignOffset}
        side={side}
        sideOffset={sideOffset}
      >
        <ContextMenuPrimitive.Popup
          data-slot="context-menu-content"
          data-alook-popup-motion=""
          className={cn("pointer-events-auto z-50 flex max-h-(--available-height) min-w-36 origin-(--transform-origin) flex-col overflow-hidden rounded-lg bg-popover p-0 text-popover-foreground shadow-md ring-1 ring-foreground/10 outline-none data-closed:overflow-hidden", className )}
          {...props}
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
        </ContextMenuPrimitive.Popup>
      </ContextMenuSafeAreaPositioner>
    </ContextMenuPrimitive.Portal>
  )
}

function ContextMenuGroup({ ...props }: ContextMenuPrimitive.Group.Props) {
  return (
    <ContextMenuPrimitive.Group data-slot="context-menu-group" {...props} />
  )
}

function ContextMenuLabel({
  className,
  inset,
  ...props
}: ContextMenuPrimitive.GroupLabel.Props & {
  inset?: boolean
}) {
  return (
    <ContextMenuPrimitive.GroupLabel
      data-slot="context-menu-label"
      data-inset={inset}
      className={cn(
        "px-2 py-2 text-xs font-medium text-muted-foreground data-inset:pl-7",
        className
      )}
      {...props}
    />
  )
}

function ContextMenuItem({
  className,
  inset,
  variant = "default",
  ...props
}: ContextMenuPrimitive.Item.Props & {
  inset?: boolean
  variant?: "default" | "destructive"
}) {
  return (
    <ContextMenuPrimitive.Item
      data-slot="context-menu-item"
      data-inset={inset}
      data-variant={variant}
      className={cn(
        "group/context-menu-item relative flex cursor-default touch-manipulation items-center gap-2 rounded-md px-2 py-2 text-sm outline-hidden select-none max-sm:min-h-11 pointer-coarse:min-h-11 pointer-coarse:cursor-pointer focus:bg-accent focus:text-accent-foreground data-inset:pl-7 data-[variant=destructive]:text-destructive data-[variant=destructive]:focus:bg-destructive/10 data-[variant=destructive]:focus:text-destructive dark:data-[variant=destructive]:focus:bg-destructive/20 data-disabled:pointer-events-none data-disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4 focus:*:[svg]:text-accent-foreground data-[variant=destructive]:*:[svg]:text-destructive",
        className
      )}
      {...props}
    />
  )
}

function ContextMenuSub({ highlightItemOnHover, ...props }: ContextMenuPrimitive.SubmenuRoot.Props) {
  const back = useNativeBackRoot(props.onOpenChangeComplete)
  const hoverCapable = useHoverCapable()
  return (
    <contextMenuSubContext.Provider value={true}>
      <NativeBackRoot value={back.owner}><ContextMenuPrimitive.SubmenuRoot data-slot="context-menu-sub" highlightItemOnHover={highlightItemOnHover ?? hoverCapable} {...props} onOpenChangeComplete={back.complete} /></NativeBackRoot>
    </contextMenuSubContext.Provider>
  )
}

function ContextMenuSubTrigger({
  className,
  inset,
  children,
  ...props
}: ContextMenuPrimitive.SubmenuTrigger.Props & {
  inset?: boolean
}) {
  return (
    <ContextMenuPrimitive.SubmenuTrigger
      data-slot="context-menu-sub-trigger"
      data-inset={inset}
      className={cn(
        "flex cursor-default touch-manipulation items-center gap-2 rounded-md px-2 py-2 text-sm outline-hidden select-none max-sm:min-h-11 pointer-coarse:min-h-11 pointer-coarse:cursor-pointer focus:bg-accent focus:text-accent-foreground data-inset:pl-7 data-open:bg-accent data-open:text-accent-foreground [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
        className
      )}
      {...props}
    >
      {children}
      <ChevronRightIcon className="ml-auto" />
    </ContextMenuPrimitive.SubmenuTrigger>
  )
}

function ContextMenuSubContent({
  alignOffset = -3,
  ...props
}: React.ComponentProps<typeof ContextMenuContent>) {
  return (
    <ContextMenuContent
      data-slot="context-menu-sub-content"
      className="shadow-lg"
      side="right"
      alignOffset={alignOffset}
      {...props}
    />
  )
}

function ContextMenuCheckboxItem({
  className,
  children,
  checked,
  inset,
  ...props
}: ContextMenuPrimitive.CheckboxItem.Props & {
  inset?: boolean
}) {
  return (
    <ContextMenuPrimitive.CheckboxItem
      data-slot="context-menu-checkbox-item"
      data-inset={inset}
      className={cn(
        "relative flex cursor-default touch-manipulation items-center gap-2 rounded-md py-2 pr-8 pl-2 text-sm outline-hidden select-none max-sm:min-h-11 pointer-coarse:min-h-11 pointer-coarse:cursor-pointer focus:bg-accent focus:text-accent-foreground data-inset:pl-7 data-disabled:pointer-events-none data-disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
        className
      )}
      checked={checked}
      {...props}
    >
      <span className="pointer-events-none absolute right-2">
        <ContextMenuPrimitive.CheckboxItemIndicator>
          <CheckIcon
          />
        </ContextMenuPrimitive.CheckboxItemIndicator>
      </span>
      {children}
    </ContextMenuPrimitive.CheckboxItem>
  )
}

function ContextMenuRadioGroup({
  ...props
}: ContextMenuPrimitive.RadioGroup.Props) {
  return (
    <ContextMenuPrimitive.RadioGroup
      data-slot="context-menu-radio-group"
      {...props}
    />
  )
}

function ContextMenuRadioItem({
  className,
  children,
  inset,
  ...props
}: ContextMenuPrimitive.RadioItem.Props & {
  inset?: boolean
}) {
  return (
    <ContextMenuPrimitive.RadioItem
      data-slot="context-menu-radio-item"
      data-inset={inset}
      className={cn(
        "relative flex cursor-default touch-manipulation items-center gap-2 rounded-md py-2 pr-8 pl-2 text-sm outline-hidden select-none max-sm:min-h-11 pointer-coarse:min-h-11 pointer-coarse:cursor-pointer focus:bg-accent focus:text-accent-foreground data-inset:pl-7 data-disabled:pointer-events-none data-disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
        className
      )}
      {...props}
    >
      <span className="pointer-events-none absolute right-2">
        <ContextMenuPrimitive.RadioItemIndicator>
          <CheckIcon
          />
        </ContextMenuPrimitive.RadioItemIndicator>
      </span>
      {children}
    </ContextMenuPrimitive.RadioItem>
  )
}

function ContextMenuSeparator({
  className,
  ...props
}: ContextMenuPrimitive.Separator.Props) {
  return (
    <ContextMenuPrimitive.Separator
      data-slot="context-menu-separator"
      className={cn("-mx-1 my-1 h-px bg-border", className)}
      {...props}
    />
  )
}

function ContextMenuShortcut({
  className,
  ...props
}: React.ComponentProps<"span">) {
  return (
    <span
      data-slot="context-menu-shortcut"
      className={cn(
        "ml-auto text-xs tracking-widest text-muted-foreground group-focus/context-menu-item:text-accent-foreground",
        className
      )}
      {...props}
    />
  )
}

export {
  ContextMenu,
  ContextMenuTrigger,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuCheckboxItem,
  ContextMenuRadioItem,
  ContextMenuLabel,
  ContextMenuSeparator,
  ContextMenuShortcut,
  ContextMenuGroup,
  ContextMenuPortal,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
  ContextMenuRadioGroup,
}
