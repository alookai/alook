"use client"

import { useCallback, useEffect, useRef, useState } from "react"
import { useQueryClient } from "@tanstack/react-query"
import { isPresenceOnline } from "@alook/shared"
import { getClientPlatform } from "@alook/shared/mode"
import { useOnboardingAccountEligibility } from "@/hooks/community/use-onboarding-account-eligibility"
import { useDownloadCatalog } from "@/hooks/use-download-catalog"
import { useDownloadEnvironment } from "@/hooks/use-download-environment"
import type { Breakpoint } from "@/hooks/use-mobile"
import { trackDesktopDownloadClicked, trackWebDesktopPromptAction } from "@/lib/analytics"
import { captureAnalyticsOwner } from "@/lib/analytics-owner"
import { useOptionalCommunityDbRegistry } from "@/lib/community-db/projections"
import { hasOtherOpenDialogInDocument } from "@/lib/community/active-dialog"
import {
  dismissWebDesktopDownloadPrompt,
  useWebDesktopDownloadPromptDismissed,
} from "@/lib/community/web-desktop-download-prompt"
import type { DesktopDownloadDelivery } from "@/lib/product-analytics-contract"
import { useAcceptedMachinePairing } from "@/stores/community"
import { getCommunityRuntime } from "@/stores/community/runtime"

export const WEB_DESKTOP_DIALOG_MARKER = "web-desktop-download-dialog"
export const WEB_MOBILE_DIALOG_MARKER = "web-mobile-welcome-dialog"
const WEB_DIALOG_MARKERS = [WEB_DESKTOP_DIALOG_MARKER, WEB_MOBILE_DIALOG_MARKER] as const

export function useWebDesktopDownloadPrompt({
  accountId,
  breakpoint,
  hasActiveShellOverlay,
}: {
  accountId: string
  breakpoint: Breakpoint
  hasActiveShellOverlay: boolean
}) {
  const queryClient = useQueryClient()
  const registry = useOptionalCommunityDbRegistry()
  const dismissed = useWebDesktopDownloadPromptDismissed(accountId)
  const [pairMounted, setPairMounted] = useState(false)
  const [pairOpen, setPairOpen] = useState(false)
  const [pendingTokenId, setPendingTokenId] = useState<string | null>(null)

  const shouldInspectAccount = !dismissed
  const {
    machinesQuery,
    machinesSettledEmpty,
    serversSettledEmpty,
    allSettledEmpty,
    hasExistingAccountActivity,
  } = useOnboardingAccountEligibility({
    shouldInspect: shouldInspectAccount,
    keepMachinesEnabled: pairOpen,
    inspectSecondaryAllowed: shouldInspectAccount && !pairOpen,
  })
  const environment = useDownloadEnvironment(undefined, shouldInspectAccount)
  const acceptedPairing = useAcceptedMachinePairing()

  const isMobileExperience =
    breakpoint === "mobile"
    || environment.platform === "ios"
    || environment.platform === "android"
    || getClientPlatform() !== "desktop"

  useEffect(() => {
    if (!dismissed && !pairOpen && hasExistingAccountActivity) {
      dismissWebDesktopDownloadPrompt(accountId)
    }
  }, [accountId, dismissed, hasExistingAccountActivity, pairOpen])

  const eligible = !dismissed && allSettledEmpty
  const open =
    eligible
    && !pairOpen
    && !hasActiveShellOverlay
    && !hasOtherOpenDialogInDocument(WEB_DIALOG_MARKERS)

  const { catalog } = useDownloadCatalog(
    !isMobileExperience
      && ((shouldInspectAccount && machinesSettledEmpty && serversSettledEmpty) || open),
  )

  const justConnectedMachine =
    pairOpen && pendingTokenId && acceptedPairing?.tokenId === pendingTokenId
      ? machinesQuery.machines.find(
          (machine) =>
            machine.id === acceptedPairing.machineId
            && machine.lastSeenAt
            && isPresenceOnline(machine.status),
        )
      : null
  const connectedHostname = justConnectedMachine ? (justConnectedMachine.hostname || "machine") : null

  const promptVariant = isMobileExperience ? "mobile_welcome" : "desktop_download"
  const analyticsGuard = useCallback(
    () => (registry ? captureAnalyticsOwner(registry.runtime.lifecycle) : undefined),
    [registry],
  )
  const shownKeyRef = useRef<string | null>(null)
  useEffect(() => {
    if (!open) { shownKeyRef.current = null; return }
    const key = `${accountId}:${promptVariant}`
    if (shownKeyRef.current === key) return
    shownKeyRef.current = key
    trackWebDesktopPromptAction({ action: "shown", variant: promptVariant, platform: environment.platform }, analyticsGuard())
  }, [accountId, analyticsGuard, environment.platform, open, promptVariant])

  const handleDismiss = useCallback(() => {
    trackWebDesktopPromptAction({ action: "dismissed", variant: promptVariant, platform: environment.platform }, analyticsGuard())
    dismissWebDesktopDownloadPrompt(accountId)
  }, [accountId, analyticsGuard, environment.platform, promptVariant])

  const handleDownload = useCallback((delivery: DesktopDownloadDelivery) => {
    const assertCurrent = analyticsGuard()
    trackDesktopDownloadClicked({ surface: "web_prompt", platform: environment.platform, delivery }, assertCurrent)
    trackWebDesktopPromptAction({ action: "download_clicked", variant: "desktop_download", platform: environment.platform }, assertCurrent)
    dismissWebDesktopDownloadPrompt(accountId)
  }, [accountId, analyticsGuard, environment.platform])

  const handleWantBots = useCallback(() => {
    trackWebDesktopPromptAction({ action: "switched_to_pair", variant: "mobile_welcome", platform: environment.platform }, analyticsGuard())
    dismissWebDesktopDownloadPrompt(accountId)
    setPendingTokenId(null)
    getCommunityRuntime(queryClient).ui.actions.setAcceptedMachinePairing(null)
    setPairMounted(true)
    setPairOpen(true)
  }, [accountId, analyticsGuard, environment.platform, queryClient])

  const handlePairOpenChange = useCallback((nextOpen: boolean) => {
    setPairOpen(nextOpen)
    if (!nextOpen) {
      setPendingTokenId(null)
      getCommunityRuntime(queryClient).ui.actions.setAcceptedMachinePairing(null)
    }
  }, [queryClient])

  return {
    open,
    isMobileExperience,
    environment,
    installers: catalog.installers,
    pairMounted,
    pairOpen,
    pendingTokenId,
    setPendingTokenId,
    connectedHostname,
    handleDismiss,
    handleDownload,
    handleWantBots,
    handlePairOpenChange,
  }
}
