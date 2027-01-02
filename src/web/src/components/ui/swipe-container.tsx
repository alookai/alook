"use client"

import * as React from "react"
import { Drawer } from "@base-ui/react/drawer"
import { useRender } from "@base-ui/react/use-render"
import { useIsMobile } from "@/hooks/use-mobile"
import { useRegisterModalOverlay } from "@/hooks/use-modal-overlay-state"
import { useSwipeViewportLifecycle } from "@/hooks/use-swipe-viewport-lifecycle"
import { useConversationActivity } from "@/contexts/view-activity"
import { cn } from "@/lib/utils"
import {
  hasNativeBackOwner,
  NativeBackRoot,
  subscribeNativeBackOwners,
  useNativeBackPopupRender,
  useNativeBackRoot,
} from "./native-back-layer"
import { useOverlayFinalFocus, useOverlayPopupRef } from "./overlay-focus"
import { NestedPortalBoundary, useBaseUiPortalContainer } from "@/lib/theme/portal-container"
import { canStartSwipe, isSystemSwipeStart, type SwipeDirection } from "./swipe-gesture-policy"
import styles from "./swipe-container.module.css"

const NON_INHERITED_DRAWER_CSS_VARS = [
  "--nested-drawers",
  "--drawer-height",
  "--drawer-frontmost-height",
] as const

let drawerCssPropsRegistered = false

function ensureNonInheritedDrawerCssProps() {
  if (drawerCssPropsRegistered || typeof CSS === "undefined" || typeof CSS.registerProperty !== "function") return
  drawerCssPropsRegistered = true
  for (const name of NON_INHERITED_DRAWER_CSS_VARS) {
    try {
      CSS.registerProperty({ name, syntax: "*", inherits: false })
    } catch {
      // Already registered or unsupported.
    }
  }
}

type SwipeKind = "page" | "overlay"
const SwipeContext = React.createContext({
  enabled: false,
  active: true,
  passthrough: false,
  kind: "overlay" as SwipeKind,
  swipeDirection: "right" as SwipeDirection,
  cancelledRef: { current: false },
  cancelActiveSwipeRef: { current: null as (() => void) | null },
})

export type SwipeRootProps = Drawer.Root.Props & {
  kind?: SwipeKind
  swipeEnabled?: boolean
  passthrough?: boolean
  trackModalOverlay?: boolean
}

export function SwipeRoot({
  kind = "overlay", swipeEnabled = true, passthrough = false, trackModalOverlay = false, swipeDirection = "right",
  onOpenChange, onOpenChangeComplete, ...props
}: SwipeRootProps) {
  ensureNonInheritedDrawerCssProps()
  const mobile = useIsMobile()
  const conversationActive = useConversationActivity()
  const active = kind === "page" || conversationActive
  const [uncontrolledOpen, setUncontrolledOpen] = React.useState(props.defaultOpen ?? false)
  const effectiveOpen = !passthrough && active && (props.open ?? uncontrolledOpen)
  useRegisterModalOverlay(Boolean(trackModalOverlay && kind === "overlay" && effectiveOpen))
  const cancelledRef = React.useRef(false)
  const cancelActiveSwipeRef = React.useRef<(() => void) | null>(null)
  const back = useNativeBackRoot(onOpenChangeComplete)
  const root = <SwipeContext value={{ enabled: mobile && swipeEnabled && active && !passthrough, active, passthrough, kind, swipeDirection, cancelledRef, cancelActiveSwipeRef }}>
    <Drawer.Root {...props} swipeDirection={swipeDirection}
      open={effectiveOpen}
      onOpenChange={(next, details) => {
        if (!next && details.reason === "swipe" && (cancelledRef.current || details.event.type.endsWith("cancel"))) {
          details.cancel()
          return
        }
        onOpenChange?.(next, details)
        if (!details.isCanceled && props.open === undefined) setUncontrolledOpen(next)
      }}
      {...(kind === "page" ? { modal: false, disablePointerDismissal: true } : {})}
      onOpenChangeComplete={kind === "page" ? onOpenChangeComplete : back.complete} />
  </SwipeContext>
  return kind === "overlay" ? <NativeBackRoot value={back.owner}>{root}</NativeBackRoot> : root
}

// Stop React portal bubbling without calling native Event.prototype.stopPropagation,
// so document/window listeners owned by controls inside overlays still receive events.
function stopReactPropagation(event: React.SyntheticEvent) {
  const native = event.nativeEvent
  if (!Object.isExtensible(native)) {
    event.stopPropagation()
    return
  }
  const descriptor = Object.getOwnPropertyDescriptor(native, "stopPropagation")
  Object.defineProperty(native, "stopPropagation", { configurable: true, value: () => {} })
  try {
    event.stopPropagation()
  } finally {
    if (descriptor) Object.defineProperty(native, "stopPropagation", descriptor)
    else Reflect.deleteProperty(native, "stopPropagation")
  }
}

const SwipeViewportElement = React.forwardRef<HTMLDivElement, React.ComponentProps<"div">>(function SwipeViewportElement({
  onPointerDown, onPointerMove, onPointerUp, onPointerCancel,
  onTouchStart, onTouchMove, onTouchEnd, onTouchCancel, onClick, onContextMenu, ...props
}, ref) {
  const { enabled, kind, passthrough, swipeDirection, cancelledRef, cancelActiveSwipeRef } = React.useContext(SwipeContext)
  const sequence = React.useRef({ started: false, owned: false, touch: false, retired: false })
  const overlayUnsubRef = React.useRef<(() => void) | null>(null)
  const detachOverlayWatch = React.useCallback(() => {
    overlayUnsubRef.current?.()
    overlayUnsubRef.current = null
    cancelActiveSwipeRef.current = null
  }, [cancelActiveSwipeRef])
  const mergedRef = React.useCallback((node: HTMLDivElement | null) => {
    if (typeof ref === "function") ref(node)
    else if (ref) ref.current = node
  }, [ref])
  const cancelOnDisable = React.useCallback(() => {
    if (sequence.current.owned && !sequence.current.retired) {
      cancelledRef.current = true
      cancelActiveSwipeRef.current?.()
    }
    detachOverlayWatch()
    sequence.current = { started: false, owned: false, touch: false, retired: false }
  }, [cancelActiveSwipeRef, cancelledRef, detachOverlayWatch])
  useSwipeViewportLifecycle(enabled, cancelOnDisable, detachOverlayWatch)
  const begin = (admitted: boolean, touch: boolean) => {
    detachOverlayWatch()
    sequence.current = { started: true, owned: admitted, touch, retired: false }
    cancelledRef.current = !admitted
    if (admitted && touch) {
      const activeCancel = onTouchCancel
      cancelActiveSwipeRef.current = () => {
        if (!sequence.current.owned) return
        cancelTouch({
          touches: [],
          nativeEvent: new Event("touchcancel"),
          timeStamp: performance.now(),
        } as unknown as React.TouchEvent<HTMLDivElement>, activeCancel)
      }
    }
  }
  const finish = () => {
    detachOverlayWatch()
    sequence.current = { started: false, owned: false, touch: false, retired: false }
  }
  const isolate = (event: React.SyntheticEvent) => {
    if (sequence.current.owned) event.stopPropagation()
    else if (kind === "overlay") stopReactPropagation(event)
  }
  const cancelTouch = (
    event: React.TouchEvent<HTMLDivElement>,
    cancelHandler = onTouchCancel,
  ) => {
    detachOverlayWatch()
    cancelledRef.current = true
    if (!sequence.current.retired) {
      sequence.current.retired = true
      cancelHandler?.(event)
    }
  }
  const watchPageOverlay = (doc: Document) => {
    if (kind !== "page" || overlayUnsubRef.current) return
    const activeCancel = onTouchCancel
    overlayUnsubRef.current = subscribeNativeBackOwners(doc, () => {
      if (!hasNativeBackOwner(doc)) return
      cancelTouch({
        touches: [],
        nativeEvent: new Event("touchcancel"),
        timeStamp: performance.now(),
      } as unknown as React.TouchEvent<HTMLDivElement>, activeCancel)
    })
  }
  if (!enabled) {
    return (
      <div
        {...props}
        hidden={passthrough ? undefined : props.hidden}
        ref={mergedRef}
        data-swipe-viewport={kind}
        onClick={(event) => { onClick?.(event); if (kind === "overlay") event.stopPropagation() }}
        onContextMenu={(event) => { onContextMenu?.(event); if (kind === "overlay") event.stopPropagation() }}
      />
    )
  }
  return <div {...props} hidden={passthrough ? undefined : props.hidden} ref={mergedRef} data-swipe-viewport={kind}
    onPointerDown={(event) => {
      if (sequence.current.started && sequence.current.touch && event.isPrimary === false) {
        if (sequence.current.owned) cancelledRef.current = true
        isolate(event)
        return
      }
      const blockedByOverlay = kind === "page" && hasNativeBackOwner(event.currentTarget.ownerDocument)
      const admitted = !blockedByOverlay && canStartSwipe({ target: event.target, x: event.clientX, y: event.clientY, root: event.currentTarget,
        enabled, kind, swipeDirection, pointerType: event.pointerType })
      begin(admitted, event.pointerType === "touch")
      if (admitted) onPointerDown?.(event)
      isolate(event)
    }}
    onTouchStart={(event) => {
      const touch = event.touches[0]
      if (sequence.current.started && !sequence.current.owned) {
        sequence.current.touch = true
        isolate(event)
        return
      }
      const blockedByOverlay = kind === "page" && hasNativeBackOwner(event.currentTarget.ownerDocument)
      const admitted = !blockedByOverlay && !!touch && canStartSwipe({ target: event.target, x: touch.clientX, y: touch.clientY, root: event.currentTarget,
        enabled, kind, swipeDirection, pointerType: "touch", touches: event.touches.length })
      if (!sequence.current.started) begin(admitted, true)
      sequence.current.touch = true
      if (sequence.current.owned) {
        if (!admitted || cancelledRef.current) cancelTouch(event)
        else {
          watchPageOverlay(event.currentTarget.ownerDocument)
          onTouchStart?.(event)
        }
      }
      isolate(event)
    }}
    onPointerMove={(event) => {
      if (sequence.current.owned && !cancelledRef.current && !sequence.current.retired) onPointerMove?.(event)
      isolate(event)
    }}
    onPointerUp={(event) => {
      if (sequence.current.owned && !cancelledRef.current && !sequence.current.retired) onPointerUp?.(event)
      isolate(event)
      if (!sequence.current.touch) finish()
    }}
    onPointerCancel={(event) => {
      if (sequence.current.owned) {
        cancelledRef.current = true
        if (!sequence.current.retired) onPointerCancel?.(event)
      }
      isolate(event)
      if (!sequence.current.touch) finish()
    }}
    onTouchMove={(event) => {
      if (sequence.current.owned) {
        const selection = event.currentTarget.ownerDocument.getSelection()
        if ((event.touches.length > 1 || selection && !selection.isCollapsed) && !cancelledRef.current) {
          cancelTouch(event)
        } else if (!cancelledRef.current) onTouchMove?.(event)
      }
      isolate(event)
    }}
    onTouchEnd={(event) => {
      if (sequence.current.owned) {
        if (cancelledRef.current) cancelTouch(event)
        else if (!sequence.current.retired) {
          sequence.current.retired = true
          onTouchEnd?.(event)
        }
      }
      isolate(event)
      if (event.touches.length === 0) finish()
    }}
    onTouchCancel={(event) => {
      if (sequence.current.owned) cancelTouch(event)
      isolate(event)
      if (event.touches.length === 0) finish()
    }}
    onClick={(event) => { onClick?.(event); if (kind === "overlay") event.stopPropagation() }}
    onContextMenu={(event) => { onContextMenu?.(event); if (kind === "overlay") event.stopPropagation() }} />
})

export function useCancelActiveSwipe() {
  const { cancelActiveSwipeRef } = React.useContext(SwipeContext)
  return React.useCallback(() => {
    cancelActiveSwipeRef.current?.()
  }, [cancelActiveSwipeRef])
}

export function usePageSwipeStart() {
  const { enabled, kind, swipeDirection } = React.useContext(SwipeContext)
  const page = enabled && kind === "page"
  const reservesReply = React.useCallback((event: React.PointerEvent<HTMLElement>) => {
    if (!page || !(event.target instanceof Element)) return false
    const root = event.target.closest<HTMLElement>('[data-swipe-viewport="page"]')
    return !!root && (isSystemSwipeStart(root, event.clientX) || canStartSwipe({ target: event.target, root, x: event.clientX, y: event.clientY,
      enabled: true, kind: "page", swipeDirection, pointerType: event.pointerType }))
  }, [page, swipeDirection])
  return { page, reservesReply }
}

export function SwipeViewport({ className, ...props }: Omit<Drawer.Viewport.Props, "render">) {
  return <Drawer.Viewport {...props} className={cn(styles.viewport, className)} render={<SwipeViewportElement />} />
}

function SwipePopupElement({ elementProps, state, render, passthrough }: {
  elementProps: React.ComponentPropsWithRef<"div">
  state: Drawer.Popup.State
  render: Drawer.Popup.Props["render"]
  passthrough: boolean
}) {
  return useRender<Drawer.Popup.State & Record<string, unknown>, HTMLDivElement>({
    render,
    state: { ...state },
    props: {
      ...elementProps,
      hidden: passthrough ? undefined : elementProps.hidden,
      ...(passthrough ? { "data-open": "", "data-closed": undefined } : {}),
      // Avoid toggling `inert` during the exit animation (`transitionStatus === "ending"`),
      // which triggers a full-subtree Blink style recalc on all popup descendants while
      // they are sliding out to unmount/hide.
      inert: passthrough ? false : ((!state.open && state.transitionStatus !== "ending") || elementProps.inert),
    },
    ref: elementProps.ref,
  })
}

export function SwipePopup({ className, render, finalFocus, ref, ...props }: Drawer.Popup.Props) {
  const { kind, active, passthrough } = React.useContext(SwipeContext)
  const popupRef = React.useRef<HTMLDivElement>(null)
  const mergedRef = useOverlayPopupRef(popupRef, ref)
  const resolvedFinalFocus = useOverlayFinalFocus(finalFocus, popupRef)
  const inertRender = React.useCallback((elementProps: React.ComponentPropsWithRef<"div">, state: Drawer.Popup.State) => (
    <SwipePopupElement elementProps={elementProps} state={state} render={render} passthrough={passthrough} />
  ), [passthrough, render])
  const popupRender = useNativeBackPopupRender<Drawer.Popup.State>(inertRender)
  return <Drawer.Popup {...props} ref={mergedRef} className={cn(styles.popup, className)}
    {...(!active ? { hidden: true } : {})}
    {...(kind === "page"
      ? { role: "presentation", initialFocus: false, finalFocus: false }
      : { finalFocus: resolvedFinalFocus })}
    render={kind === "page" ? inertRender : popupRender} />
}

export function SwipeBackdrop({ className, ...props }: Drawer.Backdrop.Props) {
  const { active } = React.useContext(SwipeContext)
  return <Drawer.Backdrop {...props} {...(!active ? { hidden: true } : {})} className={cn(styles.backdrop, className)} />
}

export function SwipePortal({
  container,
  children,
  onPointerDown, onPointerMove, onPointerUp, onPointerCancel,
  onTouchStart, onTouchMove, onTouchEnd, onTouchCancel,
  onClick, onContextMenu, ...props
}: Drawer.Portal.Props) {
  const { kind } = React.useContext(SwipeContext)
  const resolvedContainer = useBaseUiPortalContainer(container)
  const portalContainerProps = props.inline ? {} : { container: resolvedContainer }
  const portalChildren = !props.inline && kind === "overlay"
    ? <NestedPortalBoundary>{children}</NestedPortalBoundary>
    : children
  if (kind !== "overlay") {
    return <Drawer.Portal {...props} {...portalContainerProps}
      onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={onPointerUp} onPointerCancel={onPointerCancel}
      onTouchStart={onTouchStart} onTouchMove={onTouchMove} onTouchEnd={onTouchEnd} onTouchCancel={onTouchCancel}
      onClick={onClick} onContextMenu={onContextMenu}>{portalChildren}</Drawer.Portal>
  }
  return <Drawer.Portal {...props} {...portalContainerProps}
    onPointerDown={(event) => { onPointerDown?.(event); stopReactPropagation(event) }}
    onPointerMove={(event) => { onPointerMove?.(event); stopReactPropagation(event) }}
    onPointerUp={(event) => { onPointerUp?.(event); stopReactPropagation(event) }}
    onPointerCancel={(event) => { onPointerCancel?.(event); stopReactPropagation(event) }}
    onTouchStart={(event) => { onTouchStart?.(event); stopReactPropagation(event) }}
    onTouchMove={(event) => { onTouchMove?.(event); stopReactPropagation(event) }}
    onTouchEnd={(event) => { onTouchEnd?.(event); stopReactPropagation(event) }}
    onTouchCancel={(event) => { onTouchCancel?.(event); stopReactPropagation(event) }}
    onClick={(event) => { onClick?.(event); event.stopPropagation() }}
    onContextMenu={(event) => { onContextMenu?.(event); event.stopPropagation() }}>{portalChildren}</Drawer.Portal>
}
export const SwipeTitle = Drawer.Title
