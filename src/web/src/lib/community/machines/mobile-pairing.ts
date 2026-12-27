import { getClientPlatform, isDesktop, isMobile, isTauri } from "@alook/shared/mode"
import { trackAnalyticsEvent } from "@/lib/analytics-foundation"
import { copyTextToClipboard } from "@/lib/clipboard"
import type { DownloadPlatform } from "@/lib/download-platforms"

const DESKTOP_DOWNLOAD_SHARE_URL = "https://alook.ai/download"

export type DesktopLinkShareOutcome = "shared" | "copied" | "cancelled" | "failed"
export type MobilePairingAnalyticsSurface = "machines_empty" | "pair_sheet"
export type MobilePairingAnalyticsTarget =
  | "desktop_link_share"
  | "desktop_link_copy"
  | "computer_nearby"

export function trackMobilePairingAction(
  surface: MobilePairingAnalyticsSurface,
  target: MobilePairingAnalyticsTarget,
): void {
  trackAnalyticsEvent({
    kind: "interaction",
    name: "machine_pair.mobile",
    surface,
    target,
  })
}

export function isMobileMachinePairingContext({
  hydrated,
  isMobileViewport,
  downloadPlatform,
}: {
  hydrated: boolean
  isMobileViewport: boolean
  downloadPlatform: DownloadPlatform
}): boolean {
  if (!hydrated) return false
  if (isTauri() && isDesktop()) return false
  return (
    isMobileViewport
    || isMobile()
    || getClientPlatform() === "mobile"
    || downloadPlatform === "ios"
    || downloadPlatform === "android"
  )
}

export function canNativeShareDesktopLink(): boolean {
  return typeof navigator !== "undefined" && typeof navigator.share === "function"
}

export async function shareOrCopyDesktopDownloadLink(): Promise<DesktopLinkShareOutcome> {
  if (canNativeShareDesktopLink()) {
    try {
      await navigator.share({
        title: "Alook Desktop",
        text: "Download Alook on your computer to run local coding agents:",
        url: DESKTOP_DOWNLOAD_SHARE_URL,
      })
      return "shared"
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError") {
        return "cancelled"
      }
      // Fall back to clipboard copy on non-abort share failures.
    }
  }
  try {
    await copyTextToClipboard(DESKTOP_DOWNLOAD_SHARE_URL)
    return "copied"
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") {
      return "cancelled"
    }
    return "failed"
  }
}
