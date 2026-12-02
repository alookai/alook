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
          className={cn(
            "inset-0 flex h-dvh max-h-none w-screen max-w-none translate-x-0 translate-y-0 flex-col gap-0 overflow-hidden rounded-none border-0 bg-transparent p-0 text-foreground shadow-none ring-0 sm:max-w-none",
            contentClassName,
          )}
          showCloseButton={false}
        >
          <div
            data-message-block-fullscreen-canvas
            className="relative flex size-full min-h-0 flex-col overflow-hidden"
            onClick={handleBackdropClick}
          >
            <div
              role="toolbar"
              aria-label={toolbarLabel ?? `${title} controls`}
              data-closing={closing ? "true" : undefined}
              className="alook-lightbox-chrome absolute top-3 right-3 z-30 flex items-center gap-1 rounded-lg border border-border bg-background/90 p-1 text-foreground shadow-sm backdrop-blur-xs"
            >
              {toolbarControls}
              <Button
                variant="ghost"
                size="icon"
                className="size-10 sm:size-8"
                aria-label={closeLabel}
                title={closeLabel}
                onClick={() => onOpenChange(false)}
              >
                <XIcon />
              </Button>
            </div>
            {children}
          </div>
        </DialogContent>
      )}
    </Dialog>
  )
}
