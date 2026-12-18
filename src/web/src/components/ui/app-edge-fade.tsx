"use client"

import type { CSSProperties } from "react"
import { useEdgeFadeColor } from "@/hooks/use-edge-fade-color"
import { cn } from "@/lib/utils"

export const appBackdropClassName = "isolate bg-black/10 supports-backdrop-filter:backdrop-blur-xs"

export function AppEdgeFade({ className, ...props }: React.ComponentProps<"div">) {
  const edgeColor = useEdgeFadeColor()
  const edgeStyle = edgeColor ? ({ "--app-edge-fade-color": edgeColor } as CSSProperties) : undefined
  return (
    <div
      {...props}
      aria-hidden="true"
      data-slot="app-edge-fade"
      className={cn("pointer-events-none absolute inset-0 z-10", className)}
    >
      <div
        data-app-edge="top"
        style={edgeStyle}
        className="absolute inset-x-0 top-0 h-(--app-edge-fade-size) bg-linear-to-b from-(--app-edge-fade-color,var(--app-bg)) to-transparent"
      />
      <div
        data-app-edge="bottom"
        style={edgeStyle}
        className="absolute inset-x-0 bottom-0 h-(--app-edge-fade-size) bg-linear-to-b from-transparent to-(--app-edge-fade-color,var(--app-bg))"
      />
      <div
        data-app-edge="left"
        style={edgeStyle}
        className="absolute inset-y-0 left-0 w-(--app-edge-fade-size) bg-linear-to-r from-(--app-edge-fade-color,var(--app-bg)) to-transparent"
      />
      <div
        data-app-edge="right"
        style={edgeStyle}
        className="absolute inset-y-0 right-0 w-(--app-edge-fade-size) bg-linear-to-r from-transparent to-(--app-edge-fade-color,var(--app-bg))"
      />
    </div>
  )
}
