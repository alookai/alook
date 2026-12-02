"use client"

import { useState, type MouseEvent, type ReactNode } from "react"
import { XIcon } from "@/components/icons/lucide"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent } from "@/components/ui/dialog"
import { cn } from "@/lib/utils"

type MessageBlockKind = "html" | "table" | "code" | "mermaid"

export function MessageBlockFullscreenModal({
  open,
  onOpenChange,
  title,
  blockKind,
  toolbarLabel,
  toolbarControls,
  closeLabel = "Close",
  "data-streamdown": dataStreamdown,
  contentClassName,
  children,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  title: string
  blockKind: MessageBlockKind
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
          overlayClassName={closing ? "alook-lightbox-overlay-closing" : "alook-lightbox-overlay"}
          aria-label={title}
          data-message-block-fullscreen={blockKind}
          data-streamdown={dataStreamdown}
          className="top-4 right-4 left-4 flex h-[calc(100%-2rem)] w-auto max-w-none translate-x-0 translate-y-0 flex-col gap-3 overflow-visible border-none bg-transparent p-0 shadow-none ring-0 sm:max-w-none"
          showCloseButton={false}
        >
          <div
            className="relative flex size-full min-h-0 flex-col items-center gap-3"
            onClick={handleBackdropClick}
          >
            <div
              role="toolbar"
              aria-label={toolbarLabel ?? `${title} controls`}
              data-closing={closing ? "true" : undefined}
              className="alook-lightbox-chrome relative z-20 flex shrink-0 items-center gap-1 self-center rounded-lg border border-border bg-background/95 p-1 shadow-sm backdrop-blur-xs"
            >
              {toolbarControls}
              <Button
                variant="ghost"
                size="icon"
                className="size-11 sm:size-9"
                aria-label={closeLabel}
                title={closeLabel}
                onClick={() => onOpenChange(false)}
              >
                <XIcon />
              </Button>
            </div>
            <div
              data-message-block-fullscreen-stage
              className="flex min-h-0 w-full flex-1 items-center justify-center"
              onClick={handleBackdropClick}
            >
              <div
                data-message-block-fullscreen-canvas
                className={cn(
                  "relative flex max-h-full w-full max-w-5xl flex-col overflow-hidden rounded-xl border border-border bg-background text-foreground shadow-2xl",
                  contentClassName,
                )}
              >
                {children}
              </div>
            </div>
          </div>
        </DialogContent>
      )}
    </Dialog>
  )
}
