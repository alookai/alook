"use client"

import type * as React from "react"
import { cn } from "@/lib/utils"

export function CollapsibleReveal({
  open,
  instant = false,
  animateOnEnter = false,
  className,
  innerClassName,
  children,
  ...props
}: React.ComponentProps<"div"> & {
  open: boolean
  instant?: boolean
  animateOnEnter?: boolean
  innerClassName?: string
}) {
  return (
    <div
      data-slot="collapsible-reveal"
      data-open={open ? "true" : "false"}
      data-instant={instant ? "true" : undefined}
      data-enter={animateOnEnter && open && !instant ? "true" : undefined}
      aria-hidden={!open || undefined}
      inert={!open}
      className={cn("alook-collapsible", className)}
      {...props}
    >
      <div className={cn("alook-collapsible-inner", innerClassName)}>
        {children}
      </div>
    </div>
  )
}
