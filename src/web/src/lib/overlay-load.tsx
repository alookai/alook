"use client"

import type { ReactNode } from "react"
import type { LoadControl } from "./lazy-feedback"
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog"

export function LoadingOverlay({ dismiss, children }: { dismiss: () => void; children: ReactNode }) {
  return (
    <Dialog open onOpenChange={open => { if (!open) dismiss() }}>
      <DialogContent showCloseButton={false} className="p-1">
        <DialogTitle className="sr-only">Opening</DialogTitle>
        {children}
      </DialogContent>
    </Dialog>
  )
}

export function overlayLoad(dismiss: () => void, active = true): LoadControl {
  return {
    active,
    dismiss,
    wrapStatus: (status, failed) => (failed ? <LoadingOverlay dismiss={dismiss}>{status}</LoadingOverlay> : null),
  }
}
