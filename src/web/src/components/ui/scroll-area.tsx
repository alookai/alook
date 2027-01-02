"use client"

import * as React from "react"
import { useRender } from "@base-ui/react/use-render"
import {
  ScrollAreaContext,
  useMergedRef,
  useScrollAreaContext,
  useScrollAreaController,
  useScrollAreaElementObserver,
} from "@/hooks/use-scroll-area"
import { cn } from "@/lib/utils"

type ScrollAreaRootProps = useRender.ComponentProps<"div"> & {
  ref?: React.Ref<HTMLDivElement>
}

function ScrollAreaRoot({
  className,
  onPointerEnter,
  onPointerLeave,
  render,
  ref,
  children,
  ...props
}: ScrollAreaRootProps) {
  const ctx = useScrollAreaController()
  const mergedRef = useMergedRef(ctx.bindRootRef, ref)

  const element = useRender({
    defaultTagName: "div",
    render,
    ref: mergedRef,
    props: {
      "data-slot": "scroll-area",
      ...props,
      "data-hovering": ctx.hovering ? "" : undefined,
      className: cn("relative alook-rounded-inherit", className),
      onPointerEnter: (event: React.PointerEvent<HTMLDivElement>) => {
        if (event.pointerType !== "touch") {
          ctx.setHovering(true)
        }
        onPointerEnter?.(event)
      },
      onPointerLeave: (event: React.PointerEvent<HTMLDivElement>) => {
        ctx.setHovering(false)
        onPointerLeave?.(event)
      },
      children,
    },
  })

  return <ScrollAreaContext value={ctx}>{element}</ScrollAreaContext>
}

type ScrollAreaViewportProps = useRender.ComponentProps<"div"> & {
  ref?: React.Ref<HTMLDivElement>
}

function ScrollAreaViewport({
  className,
  style,
  ref,
  render,
  onScroll,
  tabIndex,
  ...props
}: ScrollAreaViewportProps) {
  const ctx = useScrollAreaContext()
  const fallbackRef = React.useRef<HTMLDivElement | null>(null)
  const targetRef = ctx?.viewportRef ?? fallbackRef
  const mergedRef = useMergedRef(ctx ? ctx.bindViewportRef : fallbackRef, ref)

  useScrollAreaElementObserver(targetRef, ctx?.onViewportResize, true)

  const hidden = ctx?.hiddenState
  const resolvedTabIndex = tabIndex !== undefined
    ? tabIndex
    : hidden && hidden.x && hidden.y
      ? -1
      : 0

  return useRender({
    defaultTagName: "div",
    render,
    ref: mergedRef,
    props: {
      "data-slot": "scroll-area-viewport",
      ...props,
      tabIndex: resolvedTabIndex,
      className: cn(
        "base-ui-disable-scrollbar h-full w-full rounded-[inherit] scrollbar-none outline-none",
        "focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
        className,
      ),
      style,
      onScroll: (event: React.UIEvent<HTMLDivElement>) => {
        ctx?.onViewportScroll(event)
        onScroll?.(event)
      },
    },
  })
}

type ScrollAreaContentProps = useRender.ComponentProps<"div"> & {
  ref?: React.Ref<HTMLDivElement>
}

function ScrollAreaContent({
  className,
  style,
  ref,
  render,
  ...props
}: ScrollAreaContentProps) {
  const ctx = useScrollAreaContext()
  const contentRef = React.useRef<HTMLDivElement | null>(null)
  const mergedRef = useMergedRef(contentRef, ref)

  useScrollAreaElementObserver(contentRef, ctx?.onContentResize, false)

  return useRender({
    defaultTagName: "div",
    render,
    ref: mergedRef,
    props: {
      "data-slot": "scroll-area-content",
      ...props,
      className: cn("min-w-0", className),
      style,
    },
  })
}

type ScrollBarProps = React.ComponentPropsWithoutRef<"div"> & {
  thumbClassName?: string
  orientation?: "vertical" | "horizontal"
  keepMounted?: boolean
  ref?: React.Ref<HTMLDivElement>
}

function ScrollBar({
  className,
  thumbClassName,
  orientation = "vertical",
  keepMounted = false,
  onPointerDown,
  ref,
  ...props
}: ScrollBarProps) {
  const ctx = useScrollAreaContext()
  const hidden = orientation === "vertical"
    ? (ctx?.hiddenState.y ?? true)
    : (ctx?.hiddenState.x ?? true)
  const mounted = keepMounted || !hidden
  const fallbackBarRef = React.useRef<HTMLDivElement | null>(null)
  const scrollbarTargetRef = orientation === "vertical" ? ctx?.scrollbarYRef : ctx?.scrollbarXRef
  const scrollbarBindRef = orientation === "vertical" ? ctx?.bindScrollbarYRef : ctx?.bindScrollbarXRef
  const observedBarRef = scrollbarTargetRef ?? fallbackBarRef
  const thumbTargetRef = orientation === "vertical" ? ctx?.thumbYRef : ctx?.thumbXRef
  const mergedBarRef = useMergedRef(scrollbarBindRef ?? fallbackBarRef, ref)

  const onScrollbarResize = React.useCallback(
    (entries?: readonly ResizeObserverEntry[]) => ctx?.onScrollbarResize(orientation === "vertical" ? "y" : "x", entries),
    [ctx, orientation],
  )
  useScrollAreaElementObserver(observedBarRef, ctx ? onScrollbarResize : undefined, true, mounted)

  if (!mounted) {
    return null
  }

  return (
    <div
      ref={mergedBarRef}
      aria-hidden="true"
      data-slot="scroll-area-scrollbar"
      data-orientation={orientation}
      data-hovering={ctx?.hovering ? "" : undefined}
      className={cn(
        "pointer-events-none absolute z-20 flex touch-none select-none p-0.5 opacity-0 transition-opacity duration-150 ease-out motion-reduce:transition-none data-hovering:pointer-events-auto data-hovering:opacity-100 data-scrolling:pointer-events-auto data-scrolling:opacity-100",
        orientation === "vertical" && "inset-y-0 right-0 w-2.5 flex-col",
        orientation === "horizontal" && "inset-x-0 bottom-0 h-2.5 flex-row",
        className,
      )}
      onPointerDown={(event) => {
        ctx?.onTrackPointerDown(orientation, event)
        onPointerDown?.(event)
      }}
      {...props}
    >
      <div
        ref={thumbTargetRef}
        data-slot="scroll-area-thumb"
        data-orientation={orientation}
        className={cn(
          "shrink-0 rounded-full bg-foreground/20 transition-colors duration-150 ease-out hover:bg-foreground/35 active:bg-foreground/45 motion-reduce:transition-none",
          orientation === "vertical" ? "w-full" : "h-full",
          thumbClassName,
        )}
        onPointerDown={(event) => ctx?.onThumbPointerDown(orientation, event)}
        onPointerMove={(event) => ctx?.onThumbPointerMove(orientation, event)}
        onPointerUp={(event) => ctx?.onThumbPointerUp(event)}
        onPointerCancel={(event) => ctx?.onThumbPointerUp(event)}
        onLostPointerCapture={(event) => ctx?.onThumbLostPointerCapture(event)}
      />
    </div>
  )
}

function ScrollArea({
  className,
  viewportClassName,
  contentClassName,
  viewportRef,
  viewportProps,
  orientation = "vertical",
  children,
  ...props
}: ScrollAreaRootProps & {
  viewportClassName?: string
  contentClassName?: string
  viewportRef?: React.Ref<HTMLDivElement>
  viewportProps?: Omit<ScrollAreaViewportProps, "className" | "children"> & {
    [key: `data-${string}`]: string | number | boolean | undefined
  }
  orientation?: "vertical" | "horizontal" | "both"
}) {
  const axisClass =
    orientation === "vertical"
      ? "overflow-x-clip overflow-y-auto"
      : orientation === "horizontal"
        ? "overflow-x-auto overflow-y-clip"
        : "overflow-auto"

  return (
    <ScrollAreaRoot className={cn("flex min-h-0 flex-col", className)} {...props}>
      <ScrollAreaViewport
        ref={viewportRef}
        className={cn("h-auto min-h-0 min-w-0 flex-auto", axisClass, viewportClassName)}
        {...viewportProps}
      >
        <ScrollAreaContent className={contentClassName}>
          {children}
        </ScrollAreaContent>
      </ScrollAreaViewport>
      {(orientation === "vertical" || orientation === "both") && (
        <ScrollBar orientation="vertical" />
      )}
      {(orientation === "horizontal" || orientation === "both") && (
        <ScrollBar orientation="horizontal" />
      )}
    </ScrollAreaRoot>
  )
}

export { ScrollArea, ScrollAreaContent, ScrollAreaRoot, ScrollAreaViewport, ScrollBar }
