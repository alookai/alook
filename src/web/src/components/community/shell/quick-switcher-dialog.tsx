"use client"

import { LoadingOverlay } from "@/lib/overlay-load"
import { useCallback, useRef, useState } from "react"
import { useAnalyticsOpenTimer } from "@/hooks/community/use-analytics-timer"
import { startAnalyticsTimer } from "@/lib/analytics-foundation"
import { useQuickSwitcherShortcut, type QuickSwitcherOpenOptions } from "@/hooks/community/use-quick-switcher-shortcut"
import { createPreloadableLazy } from "@/lib/preloadable-lazy"
import { useCommunityPreviewNavigation } from "./community-preview-navigation"
import type { QuickSwitcherItem } from "./quick-switcher-model"

export type { QuickSwitcherItem }

export type QuickSwitcherDialogProps = {
  open?: boolean
  onOpenChange?: (open: boolean) => void
}

const quickSwitcherContentLazy = createPreloadableLazy(
  () => import("./quick-switcher-dialog-content").then((mod) => mod.QuickSwitcherDialogContent),
)

const LazyQuickSwitcherDialogContent = quickSwitcherContentLazy.Component

function QuickSwitcherDialogLive({
  open: controlledOpen,
  onOpenChange,
}: QuickSwitcherDialogProps) {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false)
  const [openInNewTab, setOpenInNewTab] = useState(false)
  const isControlled = controlledOpen !== undefined
  const open = isControlled ? controlledOpen : uncontrolledOpen
  const [rendered, setRendered] = useState(open)
  if (open && !rendered) {
    setRendered(true)
  } else if (!open && rendered && !quickSwitcherContentLazy.isLoaded()) {
    setRendered(false)
  }

  const returnFocusRef = useRef<HTMLElement | null>(null)
  const captureFocusOrigin = useCallback(() => {
    if (typeof document === "undefined") return
    const active = document.activeElement
    returnFocusRef.current = active instanceof HTMLElement && active !== document.body && active !== document.documentElement
      ? active
      : null
  }, [])

  useAnalyticsOpenTimer("quick_switcher.open", open, {
    surface: openInNewTab ? "new_tab" : "palette",
    target: quickSwitcherContentLazy.isLoaded() ? "warm" : "cold",
  })

  const applyOpenChange = useCallback((nextOpen: boolean, nextOpenInNewTab = false) => {
    if (nextOpen) {
      if (!open) {
        startAnalyticsTimer("quick_switcher.open", "quick_switcher.open", {
          surface: nextOpenInNewTab ? "new_tab" : "palette",
          target: quickSwitcherContentLazy.isLoaded() ? "warm" : "cold",
        })
      }
      captureFocusOrigin()
      setRendered(true)
    } else {
      if (!quickSwitcherContentLazy.isLoaded()) setRendered(false)
      setOpenInNewTab(false)
    }
    if (!isControlled) setUncontrolledOpen(nextOpen)
    onOpenChange?.(nextOpen)
  }, [captureFocusOrigin, isControlled, onOpenChange, open])

  const toggleOpen = useCallback(() => {
    setOpenInNewTab(false)
    applyOpenChange(!open, false)
  }, [applyOpenChange, open])

  const openPalette = useCallback((options?: QuickSwitcherOpenOptions) => {
    const inNewTab = Boolean(options?.openInNewTab)
    setOpenInNewTab(inNewTab)
    applyOpenChange(true, inNewTab)
  }, [applyOpenChange])

  useQuickSwitcherShortcut(true, toggleOpen, openPalette)

  const handleOpenChangeComplete = useCallback((nextOpen: boolean) => {
    if (!nextOpen) setRendered(false)
  }, [])

  const dismissLoading = () => {
    const origin = returnFocusRef.current
    applyOpenChange(false)
    queueMicrotask(() => {
      if (origin?.isConnected && document.activeElement === document.body) origin.focus({ preventScroll: true })
    })
  }

  if (!rendered) {
    return null
  }

  return (
    <LazyQuickSwitcherDialogContent
      loadControl={{
        active: open,
        dismiss: dismissLoading,
        wrapStatus: status => <LoadingOverlay dismiss={dismissLoading}>{status}</LoadingOverlay>,
      }}
      open={open}
      rendered={rendered}
      returnFocusRef={returnFocusRef}
      onOpenChange={applyOpenChange}
      onOpenChangeComplete={handleOpenChangeComplete}
      openInNewTab={openInNewTab}
    />
  )
}

export function QuickSwitcherDialog(props: QuickSwitcherDialogProps = {}) {
  const preview = useCommunityPreviewNavigation()
  if (preview) return null
  return <QuickSwitcherDialogLive {...props} />
}
