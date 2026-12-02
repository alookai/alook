"use client"

import * as React from "react"
import { Tabs as TabsPrimitive } from "@base-ui/react/tabs"
import { cva, type VariantProps } from "class-variance-authority"

import { cn } from "@/lib/utils"

function Tabs({
  className,
  orientation = "horizontal",
  onValueChange,
  ...props
}: TabsPrimitive.Root.Props) {
  const rootRef = React.useRef<HTMLDivElement>(null)
  const [direction, setDirection] = React.useState<"forward" | "backward" | null>(null)
  const prevIndexRef = React.useRef<number | null>(null)

  const handleValueChange: TabsPrimitive.Root.Props["onValueChange"] = (nextValue, eventDetails) => {
    const root = rootRef.current
    if (root) {
      const triggers = Array.from(root.querySelectorAll<HTMLElement>('[data-slot="tabs-trigger"]'))
      const activeIndex = triggers.findIndex((el) => el.hasAttribute("data-active") || el.getAttribute("aria-selected") === "true")
      const clickedTarget = eventDetails?.event?.target instanceof Element
        ? eventDetails.event.target.closest<HTMLElement>('[data-slot="tabs-trigger"]')
        : null
      const nextIndex = clickedTarget ? triggers.indexOf(clickedTarget) : -1
      const fromIndex = activeIndex >= 0 ? activeIndex : prevIndexRef.current
      if (fromIndex !== null && nextIndex >= 0 && nextIndex !== fromIndex) {
        setDirection(nextIndex > fromIndex ? "forward" : "backward")
        prevIndexRef.current = nextIndex
      } else if (nextIndex >= 0) {
        prevIndexRef.current = nextIndex
      }
    }
    onValueChange?.(nextValue, eventDetails)
  }

  return (
    <TabsPrimitive.Root
      ref={rootRef}
      data-slot="tabs"
      data-orientation={orientation}
      data-tab-direction={direction ?? undefined}
      onValueChange={handleValueChange}
      className={cn(
        "group/tabs flex min-w-0 gap-2 data-horizontal:flex-col",
        className
      )}
      {...props}
    />
  )
}

const tabsListVariants = cva(
  "group/tabs-list inline-flex max-w-full overflow-x-auto overflow-y-hidden items-center justify-start rounded-lg p-0.75 text-muted-foreground group-data-horizontal/tabs:h-8 group-data-vertical/tabs:h-fit group-data-vertical/tabs:flex-col data-[variant=line]:rounded-none",
  {
    variants: {
      variant: {
        default: "bg-muted",
        line: "gap-1 bg-transparent p-0",
      },
    },
    defaultVariants: {
      variant: "default",
    },
  }
)

function TabsList({
  className,
  variant = "default",
  children,
  ...props
}: TabsPrimitive.List.Props & VariantProps<typeof tabsListVariants>) {
  return (
    <TabsPrimitive.List
      data-slot="tabs-list"
      data-variant={variant}
      className={cn(tabsListVariants({ variant }), className)}
      {...props}
    >
      {children}
      {/* Sliding selection. Hidden by default; a theme can show it so the
          selection travels between tabs instead of jumping. */}
      <TabsPrimitive.Indicator data-slot="tabs-indicator" className="pointer-events-none hidden" />
    </TabsPrimitive.List>
  )
}

function TabsTrigger({ className, ...props }: TabsPrimitive.Tab.Props) {
  return (
    <TabsPrimitive.Tab
      data-slot="tabs-trigger"
      className={cn(
        "relative inline-flex h-[calc(100%-1px)] shrink-0 items-center justify-center gap-2 rounded-md border border-transparent px-2 py-1 text-sm font-medium whitespace-nowrap text-foreground/60 transition-all group-data-vertical/tabs:w-full group-data-vertical/tabs:justify-start hover:text-foreground focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-1 focus-visible:outline-ring disabled:pointer-events-none disabled:opacity-50 has-data-[icon=inline-end]:pr-1 has-data-[icon=inline-start]:pl-1 aria-disabled:pointer-events-none aria-disabled:opacity-50 dark:text-muted-foreground dark:hover:text-foreground group-data-[variant=default]/tabs-list:data-active:shadow-sm group-data-[variant=line]/tabs-list:data-active:shadow-none [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
        "group-data-[variant=line]/tabs-list:bg-transparent group-data-[variant=line]/tabs-list:data-active:bg-transparent dark:group-data-[variant=line]/tabs-list:data-active:border-transparent dark:group-data-[variant=line]/tabs-list:data-active:bg-transparent",
        "data-active:bg-background data-active:text-foreground dark:data-active:border-input dark:data-active:bg-input/30 dark:data-active:text-foreground",
        "after:absolute after:bg-foreground after:opacity-0 after:transition-opacity group-data-horizontal/tabs:after:inset-x-0 group-data-horizontal/tabs:after:bottom-0 group-data-horizontal/tabs:after:h-0.5 group-data-vertical/tabs:after:inset-y-0 group-data-vertical/tabs:after:right-0 group-data-vertical/tabs:after:w-0.5 group-data-[variant=line]/tabs-list:data-active:after:opacity-100",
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
        "grid h-4 min-w-4 place-items-center rounded-full bg-primary px-1 text-xs font-semibold leading-none text-primary-foreground",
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
