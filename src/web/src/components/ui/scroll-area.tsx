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

  const element = useRender({
    defaultTagName: "div",
    render,
    ref,
    props: {
      "data-slot": "scroll-area",
      ...props,
      "data-hovering": ctx.hovering ? "" : undefined,
      "data-scrolling": ctx.scrolling ? "" : undefined,
      "data-overflow-x-start": ctx.overflowEdges.xStart ? "" : undefined,
      "data-overflow-x-end": ctx.overflowEdges.xEnd ? "" : undefined,
      "data-overflow-y-start": ctx.overflowEdges.yStart ? "" : undefined,
      "data-overflow-y-end": ctx.overflowEdges.yEnd ? "" : undefined,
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
  const mergedRef = useMergedRef(targetRef, ref)

  useScrollAreaElementObserver(targetRef, ctx?.computeThumbPosition, true)

  const hidden = ctx?.hiddenState
  const edges = ctx?.overflowEdges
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
      "data-overflow-x-start": edges?.xStart ? "" : undefined,
      "data-overflow-x-end": edges?.xEnd ? "" : undefined,
      "data-overflow-y-start": edges?.yStart ? "" : undefined,
      "data-overflow-y-end": edges?.yEnd ? "" : undefined,
      tabIndex: resolvedTabIndex,
      className: cn(
        "base-ui-disable-scrollbar size-full rounded-[inherit] scrollbar-none outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
        className,
      ),
      style,
      onScroll: (event: React.UIEvent<HTMLDivElement>) => {
        ctx?.onViewportScroll()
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

  useScrollAreaElementObserver(contentRef, ctx?.computeThumbPosition, false)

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
  const observedBarRef = scrollbarTargetRef ?? fallbackBarRef
  const thumbTargetRef = orientation === "vertical" ? ctx?.thumbYRef : ctx?.thumbXRef
  const mergedBarRef = useMergedRef(observedBarRef, ref)

  useScrollAreaElementObserver(observedBarRef, ctx?.computeThumbPosition, true, mounted)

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
      data-scrolling={ctx?.scrolling ? "" : undefined}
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
    <ScrollAreaRoot className={className} {...props}>
      <ScrollAreaViewport
        ref={viewportRef}
        className={cn(axisClass, viewportClassName)}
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
