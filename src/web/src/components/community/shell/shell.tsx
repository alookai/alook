"use client"

import type React from "react"
import { AppBackground } from "@/components/ui/app-surface"
import { useEdgeFadeColor } from "@/hooks/use-edge-fade-color"
import { cn } from "@/lib/utils"

type ShellProps = React.ComponentProps<"div"> & {
  edgePaint?: boolean
  fullViewport?: boolean
  frameScopeProps?: React.ComponentProps<"div">
}

export function Shell({
  children,
  className,
  edgePaint = true,
  fullViewport = false,
  frameScopeProps,
  ...props
}: ShellProps) {
  const edgeColor = useEdgeFadeColor()
  const edgeStyle = edgeColor ? ({ "--app-edge-fade-color": edgeColor } as React.CSSProperties) : undefined
  return (
    <div
      {...props}
      className={cn(!fullViewport && "app-safe-viewport", "fixed inset-0 flex overflow-hidden font-sans text-sm text-foreground", className)}
    >
      {edgePaint && <div aria-hidden data-slot="community-safe-edge-paint" style={edgeStyle} className="pointer-events-none fixed inset-0 -z-20 bg-(--app-edge-fade-color,var(--app-bg))" />}
      <AppBackground
        data-slot="community-frame-paint"
        {...frameScopeProps}
        className={cn(fullViewport ? undefined : "app-safe-viewport", frameScopeProps?.className)}
      />
      {children}
    </div>
  )
}
