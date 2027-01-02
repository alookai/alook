"use client"

import { useCallback, useState } from "react"
import { isTauri } from "@alook/shared/mode"
import { useWebDesktopDownloadPrompt } from "@/hooks/community/use-web-desktop-download-prompt"
import { useHydratedClient } from "@/hooks/use-hydrated-client"
import type { Breakpoint } from "@/hooks/use-mobile"
import { useOptionalCommunityDbRegistry } from "@/lib/community-db/projections"
import {
  isWebDesktopDownloadPromptDismissed,
  useWebDesktopDownloadPromptDismissed,
} from "@/lib/community/web-desktop-download-prompt"
import { overlayLoad } from "@/lib/overlay-load"
import { createPreloadableLazy } from "@/lib/preloadable-lazy"
import { useCommunityPreviewNavigation } from "./community-preview-navigation"

const LazyWebDesktopDownloadDialog = createPreloadableLazy(
  () => import("./shell-overlays-bundle").then((m) => m.WebDesktopDownloadDialog),
  undefined,
  { stage: "desktop download", silent: true },
).Component
const LazyWebMobileWelcomeDialog = createPreloadableLazy(
  () => import("./shell-overlays-bundle").then((m) => m.WebMobileWelcomeDialog),
  undefined,
  { stage: "mobile welcome", silent: true },
).Component
const LazyPairMachineSheet = createPreloadableLazy(
  () => import("../machines/pair-machine-sheet").then((m) => m.PairMachineSheet),
).Component

function WebDesktopDownloadPromptLiveGate({
  accountId,
  breakpoint,
  hasActiveShellOverlay,
  onExitComplete,
}: {
  accountId: string
  breakpoint: Breakpoint
  hasActiveShellOverlay: boolean
  onExitComplete?: () => void
}) {
  const {
    open,
    showMobileWelcome,
    environment,
    installers,
    pairMounted,
    pairOpen,
    pendingTokenId,
    setPendingTokenId,
    connectedHostname,
    handleDismiss,
    handleDownload,
    handleWantBots,
    handleUseTerminal,
    handlePairOpenChange,
  } = useWebDesktopDownloadPrompt({ accountId, breakpoint, hasActiveShellOverlay })
  const [dialogActivated, setDialogActivated] = useState(false)
  if (open && !dialogActivated) setDialogActivated(true)

  const handleDialogOpenChangeComplete = useCallback(
    (nextOpen: boolean) => {
      if (!nextOpen && !pairOpen && !pairMounted) {
        onExitComplete?.()
      }
    },
    [onExitComplete, pairMounted, pairOpen],
  )

  return (
    <>
      {dialogActivated ? (
        showMobileWelcome ? (
          <LazyWebMobileWelcomeDialog
            loadControl={{ active: true }}
            open={open}
            onWantBots={handleWantBots}
            onJustChat={handleDismiss}
            onOpenChangeComplete={handleDialogOpenChangeComplete}
          />
        ) : (
          <LazyWebDesktopDownloadDialog
            loadControl={{ active: true }}
            open={open}
            onDismiss={handleDismiss}
            onDownload={handleDownload}
            onUseTerminal={handleUseTerminal}
            onOpenChangeComplete={handleDialogOpenChangeComplete}
            environment={environment}
            installers={installers}
          />
        )
      ) : null}
      {pairMounted ? (
        <LazyPairMachineSheet
          loadControl={overlayLoad(() => handlePairOpenChange(false), pairOpen)}
          open={pairOpen}
          onOpenChange={handlePairOpenChange}
          pendingTokenId={pendingTokenId}
          setPendingTokenId={setPendingTokenId}
          connectedHostname={connectedHostname}
          mode={{ kind: "pair" }}
        />
      ) : null}
    </>
  )
}

function WebDesktopDownloadPromptDismissGate({
  accountId,
  breakpoint,
  hasActiveShellOverlay,
}: {
  accountId: string
  breakpoint: Breakpoint
  hasActiveShellOverlay: boolean
}) {
  const dismissed = useWebDesktopDownloadPromptDismissed(accountId)
  const [keepMounted, setKeepMounted] = useState(() => !dismissed)

  const handleExitComplete = useCallback(() => {
    if (isWebDesktopDownloadPromptDismissed(accountId)) {
      setKeepMounted(false)
    }
  }, [accountId])

  if (dismissed && !keepMounted) return null

  return (
    <WebDesktopDownloadPromptLiveGate
      accountId={accountId}
      breakpoint={breakpoint}
      hasActiveShellOverlay={hasActiveShellOverlay}
      onExitComplete={handleExitComplete}
    />
  )
}

export function WebDesktopDownloadPrompt({
  accountId,
  breakpoint,
  hasActiveShellOverlay = false,
}: {
  accountId: string
  breakpoint: Breakpoint
  hasActiveShellOverlay?: boolean
}) {
  const hydratedClient = useHydratedClient()
  const isPreview = useCommunityPreviewNavigation()
  const registry = useOptionalCommunityDbRegistry()

  if (!hydratedClient || isPreview || !registry || isTauri()) return null

  return (
    <WebDesktopDownloadPromptDismissGate
      key={accountId}
      accountId={accountId}
      breakpoint={breakpoint}
      hasActiveShellOverlay={hasActiveShellOverlay}
    />
  )
}
