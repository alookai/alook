"use client"

import { useCallback, type ReactNode } from "react"
import { UnsavedChangesDialog } from "@/components/ui/confirm-dialog"
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from "@/components/ui/dialog"
import { useUnsavedCloseGuard } from "@/hooks/use-unsaved-close-guard"
import { cn } from "@/lib/utils"

export function CreateDialogShell({
  open = true,
  preview = false,
  dirty = false,
  onClose,
  title,
  mutedTitle = true,
  footer,
  footerClassName,
  children,
}: {
  open?: boolean

  preview?: boolean
  dirty?: boolean
  onClose: () => void
  title: ReactNode
  mutedTitle?: boolean

  footer?: ReactNode | ((requestClose: () => void) => ReactNode)
  footerClassName?: string
  children: ReactNode
}) {
  const closeGuard = useUnsavedCloseGuard({
    open,
    dirty,
    disabled: preview,
    onClose,
  })
  const requestClose = useCallback(() => closeGuard.requestClose(), [closeGuard])
  const footerContent = typeof footer === "function" ? footer(requestClose) : footer
  const content = <>
    <DialogHeader className="px-5 pt-5 pb-0">
      {preview ? <div className={mutedTitle ? "text-xs font-normal text-muted-foreground" : "font-semibold"}>{title}</div> :
        <DialogTitle className={mutedTitle ? "text-xs font-normal text-muted-foreground" : undefined}>{title}</DialogTitle>}
    </DialogHeader>
    {children}
    {footerContent !== undefined && <DialogFooter className={cn("mx-0 mb-0 flex-row items-center gap-2 px-5 pb-5", footerClassName ?? "justify-end")}>{footerContent}</DialogFooter>}
  </>
  if (preview) return <div inert data-slot="dialog-content" data-own-padding="" className="absolute left-1/2 top-1/2 z-20 grid w-(--motion-sheet-width,420px) -translate-x-1/2 -translate-y-1/2 gap-4 rounded-xl bg-popover p-0 text-sm text-popover-foreground ring-1 ring-foreground/10">{content}</div>
  return <>
    <Dialog open={open} onOpenChange={closeGuard.onOpenChange}>
      <DialogContent data-own-padding="" className="w-105 max-w-[calc(var(--app-safe-width)-2rem)] p-0">{content}</DialogContent>
    </Dialog>
    {dirty || closeGuard.confirmOpen ? (
      <UnsavedChangesDialog
        open={closeGuard.confirmOpen}
        onKeepEditing={closeGuard.cancelDiscard}
        onDiscard={closeGuard.confirmDiscard}
      />
    ) : null}
  </>
}
