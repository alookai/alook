"use client"

import { createContext, memo, useContext } from "react"
import { Tabs as TabsPrimitive } from "@base-ui/react/tabs"
import { cva, type VariantProps } from "class-variance-authority"

import { cn } from "@/lib/utils"

const TabsOrientationContext = createContext<"horizontal" | "vertical">("horizontal")

function Tabs({
  className,
  orientation = "horizontal",
  ...props
}: TabsPrimitive.Root.Props) {
  return (
    <TabsOrientationContext.Provider value={orientation}>
      <TabsPrimitive.Root
        data-slot="tabs"
        data-orientation={orientation}
        className={cn(
          "group/tabs flex min-w-0 gap-2 data-horizontal:flex-col",
          className
        )}
        {...props}
      />
    </TabsOrientationContext.Provider>
  )
}

const tabsListVariants = cva(
  "group/tabs-list inline-flex w-fit max-w-full overflow-visible items-center justify-start gap-0.5 rounded-lg bg-muted p-0.5 text-muted-foreground data-[orientation=vertical]:h-fit data-[orientation=vertical]:flex-col data-[orientation=vertical]:rounded-none data-[orientation=vertical]:bg-transparent data-[orientation=vertical]:p-0",
  {
    variants: {
      size: {
        default: "group-data-horizontal/tabs:h-8",
        sm: "group-data-horizontal/tabs:h-7",
      },
    },
    defaultVariants: {
      size: "default",
    },
  }
)

const MemoizedTabsIndicator = memo(function MemoizedTabsIndicator() {
  return <TabsPrimitive.Indicator data-slot="tabs-indicator" className="pointer-events-none z-0 hidden" />
})

function revealActiveTab(node: HTMLDivElement | null) {
  const listEl = node?.firstElementChild
  if (!node || !listEl || typeof ResizeObserver === "undefined") return
  let nodeWidth = 0
  let listWidth = 0
  const ro = new ResizeObserver((entries) => {
    for (const entry of entries) {
      const inlineSize = entry.borderBoxSize?.[0]?.inlineSize ?? entry.contentRect.width
      if (entry.target === node) nodeWidth = inlineSize
      else if (entry.target === listEl) listWidth = inlineSize
    }
    if (nodeWidth > 0 && listWidth > 0 && listWidth <= nodeWidth + 1) return
    const maxScroll = node.scrollWidth - node.clientWidth
    if (maxScroll <= 0) return
    const active = listEl.querySelector<HTMLElement>("[data-active]")
    if (!active) return
    const n = node.getBoundingClientRect()
    const a = active.getBoundingClientRect()
    const delta = a.right > n.right - 24
      ? a.right - n.right + 24
      : a.left < n.left + 24
        ? a.left - n.left - 24
        : 0
    if (delta) node.scrollLeft = Math.min(maxScroll, Math.max(0, node.scrollLeft + delta))
  })
  ro.observe(node)
  ro.observe(listEl)
  return () => ro.disconnect()
}

function TabsList({
  className,
  size = "default",
  deferIndicator = false,
  scrollable = false,
  scrollClassName,
  children,
  ...props
}: TabsPrimitive.List.Props &
  VariantProps<typeof tabsListVariants> & {
    deferIndicator?: boolean
    scrollable?: boolean
    scrollClassName?: string
  }) {
  const orientation = useContext(TabsOrientationContext)
  const isScrollable = scrollable && orientation === "horizontal"
  const list = (
    <TabsPrimitive.List
      data-slot="tabs-list"
      data-orientation={orientation}
      data-size={size}
      className={cn(
        tabsListVariants({ size }),
        isScrollable && "w-max max-w-none flex-nowrap",
        className,
      )}
      {...props}
    >
      {/* Render the sliding indicator before tab triggers so natural paint order
          always keeps the indicator beneath tab labels across compositors. */}
      {!deferIndicator && <MemoizedTabsIndicator />}
      {children}
    </TabsPrimitive.List>
  )
  if (!isScrollable) return list
  return (
    <div
      ref={revealActiveTab}
      data-slot="tabs-list-scroll"
      className={cn(
        "max-w-full overflow-x-auto overscroll-x-contain scroll-fade-x scroll-fade-4 scrollbar-none py-2 -my-2",
        scrollClassName,
      )}
    >
      {list}
    </div>
  )
}

function TabsTrigger({ className, ...props }: TabsPrimitive.Tab.Props) {
  const orientation = useContext(TabsOrientationContext)
  return (
    <TabsPrimitive.Tab
      data-slot="tabs-trigger"
      data-orientation={orientation}
      className={cn(
        "alook-tab-touch relative z-1 inline-flex shrink-0 items-center justify-center gap-1.5 rounded-md border border-transparent px-2.5 py-0.5 text-sm font-medium whitespace-nowrap text-foreground/60 transition-colors outline-none data-[orientation=horizontal]:h-full data-[orientation=vertical]:min-h-11 data-[orientation=vertical]:w-full data-[orientation=vertical]:justify-start data-[orientation=vertical]:px-2 data-[orientation=vertical]:py-1.5 sm:data-[orientation=vertical]:min-h-8 group-data-[size=sm]/tabs-list:gap-1 group-data-[size=sm]/tabs-list:px-2 group-data-[size=sm]/tabs-list:text-xs hover:text-foreground focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 disabled:pointer-events-none disabled:opacity-50 has-data-[icon=inline-end]:pr-1 has-data-[icon=inline-start]:pl-1 aria-disabled:pointer-events-none aria-disabled:opacity-50 dark:text-muted-foreground dark:hover:text-foreground data-active:bg-background data-active:text-foreground data-active:shadow-sm dark:data-active:border-input dark:data-active:bg-input/30 dark:data-active:text-foreground [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4 group-data-[size=sm]/tabs-list:[&_svg:not([class*='size-'])]:size-3.5",
        className
      )}
      {...props}
    />
  )
}

function TabsCount({ className, ...props }: React.ComponentProps<"span">) {
  return (
    <span
      data-slot="tabs-count"
      className={cn(
        "grid h-4 min-w-4 place-items-center rounded-full bg-primary px-1 text-xs font-semibold leading-none tabular-nums text-primary-foreground",
        className
      )}
      {...props}
    />
  )
}

function TabsContent({ className, ...props }: TabsPrimitive.Panel.Props) {
  return (
    <TabsPrimitive.Panel
      data-slot="tabs-content"
      className={cn("flex-1 text-sm outline-none", className)}
      {...props}
    />
  )
}

export { Tabs, TabsList, TabsTrigger, TabsCount, TabsContent, tabsListVariants }
