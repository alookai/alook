"use client"

import { createContext, useContext, type ComponentProps, type ReactNode } from "react"
import * as Original from "@/components/ui/sheet"
import { SheetResizeHandle as ResizeHandle } from "@/components/ui/sheet-resize-handle"
import { cn } from "@/lib/utils"
import { useDesktopPaneItem } from "@/contexts/community/desktop-pane-context"

export { SheetBody, SheetFooter, SheetHeader } from "@/components/ui/sheet"
export { useSheetResize } from "@/components/ui/sheet-resize-handle"

const Embedded = createContext(false)
export const useDesktopPaneSheetEmbedded = () => useContext(Embedded)

export function Sheet({ embedded, ...props }: ComponentProps<typeof Original.Sheet> & { embedded?: boolean }) {
  const paneItem = useDesktopPaneItem()
  return embedded === false || !paneItem ? <Original.Sheet {...props} /> : <Embedded value>{props.open && typeof props.children !== "function" ? props.children : null}</Embedded>
}

export function SheetContent({ ref, ...props }: ComponentProps<typeof Original.SheetContent> & { "data-testid"?: string; "data-fullscreen"?: string; "data-message-block-fullscreen"?: string; "data-streamdown"?: string }) {
  if (!useContext(Embedded)) return <Original.SheetContent ref={ref} {...props} />
  const fullscreen = props["data-fullscreen"] === "true"
  return <div ref={ref} data-testid={props["data-testid"]} data-fullscreen={props["data-fullscreen"]} data-message-block-fullscreen={props["data-message-block-fullscreen"]}
    data-streamdown={props["data-streamdown"]} className={cn(
      "flex flex-col overflow-hidden bg-background text-foreground",
      fullscreen
        ? "fixed inset-2 top-[calc(var(--app-shell-top,0px)+0.5rem)] z-50 rounded-xl border border-border shadow-lg"
        : "relative size-full min-h-0 min-w-0",
    )}>{props.children}</div>
}

export const SheetResizeHandle = (props: ComponentProps<typeof ResizeHandle>) => useContext(Embedded) ? null : <ResizeHandle {...props} />
export const SheetTitle = (props: { children: ReactNode; className?: string }) =>
  useContext(Embedded) ? <h2 className={cn("font-heading text-lg leading-tight font-semibold", props.className)}>{props.children}</h2> : <Original.SheetTitle {...props} />
export const SheetDescription = (props: { children: ReactNode; className?: string }) =>
  useContext(Embedded) ? <p className={cn("text-sm text-muted-foreground", props.className)}>{props.children}</p> : <Original.SheetDescription {...props} />
