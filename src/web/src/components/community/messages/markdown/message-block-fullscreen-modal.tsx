"use client"

import { community_bots_tasks_close_tooltip } from "#paraglide/messages/community_bots_tasks_close_tooltip"
import { community_messages_block_controls_aria } from "#paraglide/messages/community_messages_block_controls_aria"
import "./streamdown-message.css"
import { useState, type CSSProperties, type MouseEvent, type ReactNode } from "react"
import { XIcon } from "@/components/icons/lucide"
import { IconButton } from "@/components/ui/icon-button"
import { Dialog, DialogContent } from "@/components/ui/dialog"
import { useEdgeFadeColor } from "@/hooks/use-edge-fade-color"
import { cn } from "@/lib/utils"

type MessageBlockKind = "html" | "table" | "code" | "mermaid"
type MessageBlockFullscreenBackdrop = "opaque" | "translucent"

export function MessageBlockFullscreenModal({
  open,
  onOpenChange,
  title,
  blockKind,
  backdrop = "opaque",
  toolbarLabel,
  toolbarControls,
  closeLabel = community_bots_tasks_close_tooltip(),
  "data-streamdown": dataStreamdown,
  contentClassName,
  children,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  title: string
  blockKind: MessageBlockKind
  backdrop?: MessageBlockFullscreenBackdrop
  toolbarLabel?: string
  toolbarControls?: ReactNode
  closeLabel?: string
  "data-streamdown"?: string
  contentClassName?: string
  children: ReactNode
}) {
  const [mounted, setMounted] = useState(open)
  if (open && !mounted) {
    setMounted(true)
  }
  const closing = !open && mounted
  const isOpaque = backdrop === "opaque"
  const edgeFadeColor = useEdgeFadeColor()
  const edgeStyle = isOpaque && edgeFadeColor
    ? ({ "--app-edge-fade-color": edgeFadeColor } as CSSProperties)
    : undefined

  const handleBackdropClick = (event: MouseEvent<HTMLDivElement>) => {
    if (event.target === event.currentTarget) {
      onOpenChange(false)
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => onOpenChange(nextOpen)}
      onOpenChangeComplete={(nextOpen) => {
        if (!nextOpen) setMounted(false)
      }}
    >
      {mounted && (
        <DialogContent
          disableContentAnimation
          overlayStyle={edgeStyle}
          overlayClassName={cn(
            closing ? "alook-lightbox-overlay-closing" : "alook-lightbox-overlay",
            isOpaque && "bg-(--app-edge-fade-color,var(--app-bg)) supports-backdrop-filter:backdrop-blur-none",
          )}
          aria-label={title}
          data-message-block-fullscreen={blockKind}
          data-message-block-backdrop={backdrop}
          data-streamdown={dataStreamdown}
          className={cn(
            "inset-0 flex size-full max-h-none max-w-none translate-x-0 translate-y-0 flex-col gap-0 overflow-hidden rounded-none border-0 bg-transparent p-0 text-foreground shadow-none ring-0 sm:max-w-none",
            contentClassName,
          )}
          showCloseButton={false}
        >
          <div
            data-message-block-fullscreen-canvas
            style={edgeStyle}
            className={cn(
              "relative flex size-full min-h-0 flex-col overflow-hidden",
              isOpaque ? "bg-(--app-edge-fade-color,var(--app-bg))" : "bg-transparent",
            )}
            onClick={handleBackdropClick}
          >
            <div
              role="toolbar"
              aria-label={toolbarLabel ?? community_messages_block_controls_aria({ title })}
              data-closing={closing ? "true" : undefined}
              className="alook-lightbox-chrome absolute top-3 right-3 z-30 flex items-center gap-1 rounded-lg border border-border bg-background/90 p-1 text-foreground shadow-sm backdrop-blur-xs"
            >
              {toolbarControls}
              <IconButton
                variant="ghost"
                size="icon"
                className="size-10 sm:size-8"
                tooltip={closeLabel}
                onClick={() => onOpenChange(false)}
              >
                <XIcon />
              </IconButton>
            </div>
            {children}
          </div>
        </DialogContent>
      )}
    </Dialog>
  )
}
