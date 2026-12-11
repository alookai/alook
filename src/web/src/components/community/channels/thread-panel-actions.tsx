import type { ReactNode } from "react"
import { Maximize2, X } from "@/components/icons/lucide";
import { IconButton } from "@/components/ui/icon-button"
import { tid } from "@/lib/community/testids"

export function ThreadPanelActionsFrame({ children }: { children: ReactNode }) {
  return <div data-thread-panel-actions className="flex shrink-0 items-center gap-0.5 border-l border-border/60 pl-1">{children}</div>
}

export function ThreadPanelActions({
  onFullscreen,
  onClose,
}: {
  onFullscreen: () => void
  onClose: () => void
}) {
  return (
    <ThreadPanelActionsFrame>
      <IconButton
        type="button"
        variant="ghost"
        size="icon-sm"
        data-testid={tid.threadSplitFullscreen}
        onClick={onFullscreen}
        className="text-muted-foreground hover:text-foreground"
        aria-label="Open thread full screen"
        tooltip="Open full screen"
      >
        <Maximize2 className="size-4" />
      </IconButton>
      <IconButton
        type="button"
        variant="ghost"
        size="icon-sm"
        data-testid={tid.threadSplitClose}
        onClick={(event) => {
          event.currentTarget.blur()
          onClose()
        }}
        className="text-muted-foreground hover:text-foreground"
        tooltip="Close thread"
      >
        <X className="size-4" />
      </IconButton>
    </ThreadPanelActionsFrame>
  )
}
