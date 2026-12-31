"use client"

import { common_window_maximize } from "#paraglide/messages/common_window_maximize"
import { common_window_minimize } from "#paraglide/messages/common_window_minimize"
import { common_window_restore } from "#paraglide/messages/common_window_restore"
import { community_bots_tasks_close_tooltip } from "#paraglide/messages/community_bots_tasks_close_tooltip"
import { useRef } from "react"
import { Copy, MinusIcon, Square, X } from "@/components/icons/lucide"
import { IconButton } from "@/components/ui/icon-button"
import { useDesktopMaximizeRectSync } from "@/hooks/use-desktop-maximize-rect-sync"
import type {
  DesktopMaximizeButtonState,
  DesktopWindowActions,
} from "@/lib/desktop-chrome/types"
import { cn } from "@/lib/utils"

export type DesktopWindowControlsProps = {
  isMaximized: boolean
  supportsSnapHover: boolean
  maximizeButtonState: DesktopMaximizeButtonState
  windowActions: DesktopWindowActions
  className?: string
}

export function DesktopWindowControls({
  isMaximized,
  supportsSnapHover,
  maximizeButtonState,
  windowActions,
  className,
}: DesktopWindowControlsProps) {
  const maximizeRef = useRef<HTMLButtonElement | null>(null)

  useDesktopMaximizeRectSync({
    enabled: supportsSnapHover,
    buttonRef: maximizeRef,
    reportRect: windowActions.reportMaximizeButtonRect,
  })

  return (
    <div
      data-slot="desktop-window-controls"
      className={cn("flex h-full shrink-0 items-stretch", className)}
    >
      <IconButton
        type="button"
        variant="ghost"
        tooltip={common_window_minimize()}
        tooltipSide="bottom"
        data-testid="desktop-window-minimize"
        data-desktop-window-control="minimize"
        onClick={() => { void windowActions.minimize() }}
        className="h-full w-11.5 rounded-none text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
      >
        <MinusIcon className="size-3.5" aria-hidden="true" />
      </IconButton>
      <IconButton
        ref={maximizeRef}
        type="button"
        variant="ghost"
        tooltip={isMaximized ? common_window_restore() : common_window_maximize()}
        tooltipSide="bottom"
        data-testid="desktop-window-maximize"
        data-desktop-window-control="maximize"
        data-native-state={supportsSnapHover ? maximizeButtonState : "idle"}
        onClick={() => { void windowActions.toggleMaximize() }}
        className="h-full w-11.5 rounded-none text-muted-foreground hover:bg-accent hover:text-foreground data-[native-state=hover]:bg-accent data-[native-state=hover]:text-foreground data-[native-state=pressed]:bg-accent/80 data-[native-state=pressed]:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
      >
        {isMaximized ? (
          <Copy className="size-3" aria-hidden="true" />
        ) : (
          <Square className="size-3" aria-hidden="true" />
        )}
      </IconButton>
      <IconButton
        type="button"
        variant="ghost"
        tooltip={community_bots_tasks_close_tooltip()}
        tooltipSide="bottom"
        data-testid="desktop-window-close"
        data-desktop-window-control="close"
        onClick={() => { void windowActions.close() }}
        style={{ borderTopRightRadius: "inherit" }}
        className="h-full w-11.5 rounded-none text-muted-foreground hover:bg-destructive hover:text-primary-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
      >
        <X className="size-3.5" aria-hidden="true" />
      </IconButton>
    </div>
  )
}
