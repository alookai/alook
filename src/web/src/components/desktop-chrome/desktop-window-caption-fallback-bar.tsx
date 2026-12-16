"use client"

import technostalgia from "@/components/brand/technostalgia"
import { useDesktopCaptionFallback } from "@/hooks/use-desktop-caption-fallback"
import { cn } from "@/lib/utils"
import { DesktopWindowControls } from "./desktop-window-controls"

export function DesktopWindowCaptionFallbackBar() {
  const { active, chrome, windowActions } = useDesktopCaptionFallback()
  if (!active) return null

  return (
    <div
      data-slot="desktop-caption-fallback"
      data-testid="desktop-caption-fallback"
      className={cn(
        technostalgia.theme,
        "fixed inset-x-0 top-0 z-40 flex items-center select-none bg-(--app-frame)",
      )}
      style={{ height: `${chrome.insets.height}px` }}
    >
      <div
        data-tauri-drag-region=""
        aria-hidden="true"
        className="h-full min-w-6 flex-1"
      />
      <DesktopWindowControls
        isMaximized={chrome.isMaximized}
        supportsSnapHover={chrome.supportsSnapHover}
        maximizeButtonState={chrome.maximizeButtonState}
        windowActions={windowActions}
      />
    </div>
  )
}
