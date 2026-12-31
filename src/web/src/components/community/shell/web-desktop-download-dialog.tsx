"use client"

import { useCallback, useState } from "react"
import { auth_mobile_continue_browser } from "#paraglide/messages/auth_mobile_continue_browser"
import { auth_welcome_aria } from "#paraglide/messages/auth_welcome_aria"
import { community_shell_download_all_platforms } from "#paraglide/messages/community_shell_download_all_platforms"
import {
  community_shell_download_choice_bots_desc,
} from "#paraglide/messages/community_shell_download_choice_bots_desc"
import {
  community_shell_download_choice_bots_title,
} from "#paraglide/messages/community_shell_download_choice_bots_title"
import {
  community_shell_download_choice_chat_desc,
} from "#paraglide/messages/community_shell_download_choice_chat_desc"
import {
  community_shell_download_choice_chat_title,
} from "#paraglide/messages/community_shell_download_choice_chat_title"
import { community_shell_download_smoother_desc } from "#paraglide/messages/community_shell_download_smoother_desc"
import { community_shell_download_smoother_title } from "#paraglide/messages/community_shell_download_smoother_title"
import { community_shell_download_start_question } from "#paraglide/messages/community_shell_download_start_question"
import {
  community_shell_download_desktop_app,
} from "#paraglide/messages/community_shell_download_desktop_app"
import { community_shell_download_for_macos } from "#paraglide/messages/community_shell_download_for_macos"
import {
  community_shell_download_terminal_command,
} from "#paraglide/messages/community_shell_download_terminal_command"
import { download_for_linux } from "#paraglide/messages/download_for_linux"
import { download_for_windows } from "#paraglide/messages/download_for_windows"
import { overlayLoad } from "@/lib/overlay-load"
import { createPreloadableLazy } from "@/lib/preloadable-lazy"
import { isTauri } from "@alook/shared/mode"
import type { DesktopDownloadDelivery } from "@/lib/product-analytics-contract"
import {
  DesktopPlatformIcon,
  ESTIMATED_DESKTOP_INSTALLER_SIZE,
  formatInstallerSizeLabel,
  InstallerSizeBadge,
} from "@/components/home/hero-download-cta"
import {
  ArrowUpRight,
  Bot,
  ChevronRight,
  MessageSquare,
  Monitor,
  Terminal,
} from "@/components/icons/lucide"
import { AlookLogoMark } from "@/components/brand/alook-logo-mark"
import { handleMessageExternalLinkClick } from "@/components/community/messages/markdown/message-external-link"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import {
  useWebDesktopDownloadPrompt,
  WEB_DESKTOP_DIALOG_MARKER,
  WEB_MOBILE_DIALOG_MARKER,
} from "@/hooks/community/use-web-desktop-download-prompt"
import { useHydratedClient } from "@/hooks/use-hydrated-client"
import type { Breakpoint } from "@/hooks/use-mobile"
import { useOptionalCommunityDbRegistry } from "@/lib/community-db/projections"
import { tid } from "@/lib/community/testids"
import {
  currentDownloadTargets,
  LINUX_ARM64_TARGET_IDS,
  type DownloadEnvironment,
  type DownloadInstaller,
} from "@/lib/download-platforms"
import {
  isWebDesktopDownloadPromptDismissed,
  useWebDesktopDownloadPromptDismissed,
} from "@/lib/community/web-desktop-download-prompt"
import { useCommunityPreviewNavigation } from "./community-preview-navigation"

const LazyPairMachineSheet = createPreloadableLazy(
  () => import("../machines/pair-machine-sheet").then((m) => m.PairMachineSheet),
).Component

export type WebDesktopDownloadAction = {
  href: string
  openInNewTab: boolean
  primaryLabel: string
  specLabel: string
  platformIcon: "apple" | "windows" | "linux" | "monitor"
  showAllPlatforms: boolean
}

export function resolveWebDesktopDownloadAction(
  environment: DownloadEnvironment,
  installers: readonly DownloadInstaller[],
): WebDesktopDownloadAction {
  const targets = currentDownloadTargets(environment)
  const available = targets.flatMap((id) => installers.find((installer) => installer.id === id) ?? [])
  const chooseChip = (environment.platform === "macos" || environment.platform === "linux")
    && environment.architecture === "unknown"
  const directInstaller = !chooseChip ? (available[0] ?? null) : null

  if (environment.platform === "macos") {
    const chipLabel = directInstaller?.id === "mac-arm"
      ? "Apple Silicon"
      : directInstaller?.id === "mac-intel"
        ? "Intel"
        : null
    const specParts = ["macOS", chipLabel, directInstaller ? `v${directInstaller.version}` : null].filter(Boolean)
    return {
      href: directInstaller ? directInstaller.url : "/download#macos",
      openInNewTab: !directInstaller,
      primaryLabel: community_shell_download_for_macos(),
      specLabel: specParts.join(" · "),
      platformIcon: "apple",
      showAllPlatforms: true,
    }
  }

  if (environment.platform === "windows") {
    return {
      href: directInstaller ? directInstaller.url : "/download#windows",
      openInNewTab: !directInstaller,
      primaryLabel: download_for_windows(),
      specLabel: directInstaller ? `Windows · x64 · v${directInstaller.version}` : "Windows",
      platformIcon: "windows",
      showAllPlatforms: true,
    }
  }

  if (environment.platform === "linux") {
    const archLabel = directInstaller
      ? (LINUX_ARM64_TARGET_IDS.has(directInstaller.id) ? "ARM64" : "x64")
      : null
    const specParts = ["Linux", archLabel, directInstaller ? `v${directInstaller.version}` : null].filter(Boolean)
    return {
      href: directInstaller ? directInstaller.url : "/download#linux",
      openInNewTab: !directInstaller,
      primaryLabel: download_for_linux(),
      specLabel: specParts.join(" · "),
      platformIcon: "linux",
      showAllPlatforms: true,
    }
  }

  return {
    href: "/download",
    openInNewTab: true,
    primaryLabel: community_shell_download_desktop_app(),
    specLabel: "macOS · Windows · Linux",
    platformIcon: "monitor",
    showAllPlatforms: false,
  }
}

function PlatformBadgeIcon({ kind }: { kind: WebDesktopDownloadAction["platformIcon"] }) {
  if (kind === "apple") return <DesktopPlatformIcon platform="macos" className="size-3" />
  if (kind === "linux") return <DesktopPlatformIcon platform="linux" className="size-3" />
  if (kind === "windows") return <DesktopPlatformIcon platform="windows" className="size-3" />
  return <Monitor className="size-3 shrink-0" aria-hidden="true" />
}

function resolveDialogButtonPlatform(kind: WebDesktopDownloadAction["platformIcon"]) {
  if (kind === "apple") return "macos" as const
  if (kind === "windows") return "windows" as const
  if (kind === "linux") return "linux" as const
  return "unknown" as const
}

export function WebDesktopDownloadDialog({
  open,
  onDismiss,
  onDownload,
  onUseTerminal,
  onOpenChangeComplete,
  environment,
  installers,
}: {
  open: boolean
  onDismiss: () => void
  onDownload?: (delivery: DesktopDownloadDelivery) => void
  onUseTerminal?: () => void
  onOpenChangeComplete?: (open: boolean) => void
  environment: DownloadEnvironment
  installers: readonly DownloadInstaller[]
}) {
  const action = resolveWebDesktopDownloadAction(environment, installers)
  const primaryDelivery: DesktopDownloadDelivery = action.href.startsWith("/download") ? "download_page" : "direct_installer"

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onDismiss()
      }}
      onOpenChangeComplete={onOpenChangeComplete}
    >
      <DialogContent
        data-alook={WEB_DESKTOP_DIALOG_MARKER}
        data-testid={tid.webDesktopDownloadDialog}
        className="sm:max-w-105"
      >
        <div className="mt-1 flex min-w-0 flex-col items-center gap-4">
          <div
            data-slot="web-desktop-download-emblem"
            className="grid size-18 place-items-center rounded-2xl p-2"
            style={{
              background: "var(--surface-recessed)",
              boxShadow: "var(--surface-recessed-shadow)",
            }}
          >
            <AlookLogoMark className="size-14" />
          </div>

          <div className="inline-flex max-w-full items-center gap-1.5 rounded-full border border-border bg-muted/70 px-3 py-1 text-xs font-medium tabular-nums text-muted-foreground">
            <PlatformBadgeIcon kind={action.platformIcon} />
            <span className="truncate leading-snug">{action.specLabel}</span>
          </div>

          <DialogHeader className="min-w-0 max-w-full items-center gap-2 text-center">
            <DialogTitle>{community_shell_download_smoother_title()}</DialogTitle>
            <DialogDescription className="max-w-[34ch] text-balance leading-relaxed">
              {community_shell_download_smoother_desc()}
            </DialogDescription>
          </DialogHeader>
        </div>

        <div className="flex min-w-0 flex-col items-center gap-3">
          <Button
            size="lg"
            className="h-10 w-full px-3"
            nativeButton={false}
            data-testid={tid.webDesktopDownloadPrimary}
            render={
              <a
                href={action.href}
                target={action.openInNewTab ? "_blank" : undefined}
                rel={action.openInNewTab ? "noopener noreferrer" : undefined}
                onClick={(event) => {
                  if (onDownload) onDownload(primaryDelivery)
                  else onDismiss()
                  if (action.openInNewTab) {
                    void handleMessageExternalLinkClick(event, event.currentTarget.href)
                  }
                }}
              />
            }
          >
            <DesktopPlatformIcon platform={resolveDialogButtonPlatform(action.platformIcon)} className="size-4" />
            <span>{action.primaryLabel}</span>
            <InstallerSizeBadge
              sizeLabel={
                formatInstallerSizeLabel(
                  installers.find((item) => item.url === action.href)?.bytes,
                )
                ?? (action.platformIcon === "apple"
                  ? ESTIMATED_DESKTOP_INSTALLER_SIZE.macos
                  : action.platformIcon === "windows"
                    ? ESTIMATED_DESKTOP_INSTALLER_SIZE.windows
                    : undefined)
              }
              testId="web-desktop-download-size"
            />
          </Button>
          <Button
            variant="outline"
            size="lg"
            className="h-10 w-full"
            data-testid={tid.webDesktopDownloadContinue}
            onClick={onDismiss}
          >
            {auth_mobile_continue_browser()}
          </Button>
          <div className="mt-1 flex flex-wrap items-center justify-center gap-x-3 gap-y-1 text-xs font-medium text-muted-foreground">
            {onUseTerminal ? (
              <button
                type="button"
                data-testid={tid.webDesktopDownloadUseTerminal}
                onClick={onUseTerminal}
                className="max-w-full cursor-pointer rounded-sm px-2 py-1 text-center leading-snug transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <Terminal className="mr-1.5 inline size-3.5 align-[-0.18em]" aria-hidden="true" />
                {community_shell_download_terminal_command()}
              </button>
            ) : null}
            {action.showAllPlatforms ? (
              <a
                href="/download"
                target="_blank"
                rel="noopener noreferrer"
                data-testid={tid.webDesktopDownloadAllPlatforms}
                onClick={(event) => {
                  if (onDownload) onDownload("download_page")
                  else onDismiss()
                  void handleMessageExternalLinkClick(event, event.currentTarget.href)
                }}
                className="inline-flex items-center gap-1 rounded-sm px-2 py-1 transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                {community_shell_download_all_platforms()}
                <ArrowUpRight className="size-3.5" aria-hidden="true" />
              </a>
            ) : null}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  )
}

export function WebMobileWelcomeDialog({
  open,
  onWantBots,
  onJustChat,
  onOpenChangeComplete,
}: {
  open: boolean
  onWantBots: () => void
  onJustChat: () => void
  onOpenChangeComplete?: (open: boolean) => void
}) {
  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onJustChat()
      }}
      onOpenChangeComplete={onOpenChangeComplete}
    >
      <DialogContent
        data-alook={WEB_MOBILE_DIALOG_MARKER}
        data-testid={tid.webMobileWelcomeDialog}
        className="gap-5 p-5 sm:max-w-97.5 sm:p-6"
      >
        <div className="mt-1 flex min-w-0 flex-col items-center gap-4">
          <div
            data-slot="web-mobile-welcome-emblem"
            className="grid size-16 place-items-center rounded-2xl p-2"
            style={{
              background: "var(--surface-recessed)",
              boxShadow: "var(--surface-recessed-shadow)",
            }}
          >
            <AlookLogoMark className="size-12" />
          </div>

          <DialogHeader className="items-center gap-1.5 text-center">
            <DialogTitle>{auth_welcome_aria()}</DialogTitle>
            <DialogDescription className="max-w-[30ch] text-balance leading-relaxed">
              {community_shell_download_start_question()}
            </DialogDescription>
          </DialogHeader>
        </div>

        <div className="flex flex-col gap-2.5">
          <button
            type="button"
            data-testid={tid.webMobileWelcomeBots}
            onClick={onWantBots}
            className="group flex min-h-16 w-full min-w-0 cursor-pointer items-center gap-3.5 rounded-xl border border-border/80 bg-card/90 px-3.5 py-3 text-left transition-colors duration-150 hover:border-foreground/25 hover:bg-accent/65 active:scale-[0.985] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <span
              aria-hidden="true"
              className="grid size-10 shrink-0 place-items-center rounded-lg bg-muted/65 text-foreground ring-1 ring-border/60"
            >
              <Bot className="size-5" />
            </span>
            <span className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span className="truncate text-sm font-medium leading-snug text-foreground">
                {community_shell_download_choice_bots_title()}
              </span>
              <span className="truncate text-xs leading-snug text-muted-foreground">
                {community_shell_download_choice_bots_desc()}
              </span>
            </span>
            <ChevronRight
              aria-hidden="true"
              className="size-4 shrink-0 text-muted-foreground/60 transition-transform duration-150 group-hover:translate-x-0.5 group-hover:text-foreground"
            />
          </button>

          <button
            type="button"
            data-testid={tid.webMobileWelcomeChat}
            onClick={onJustChat}
            className="group flex min-h-16 w-full min-w-0 cursor-pointer items-center gap-3.5 rounded-xl border border-border/80 bg-card/90 px-3.5 py-3 text-left transition-colors duration-150 hover:border-foreground/25 hover:bg-accent/65 active:scale-[0.985] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <span
              aria-hidden="true"
              className="grid size-10 shrink-0 place-items-center rounded-lg bg-muted/65 text-foreground ring-1 ring-border/60"
            >
              <MessageSquare className="size-5" />
            </span>
            <span className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span className="truncate text-sm font-medium leading-snug text-foreground">
                {community_shell_download_choice_chat_title()}
              </span>
              <span className="truncate text-xs leading-snug text-muted-foreground">
                {community_shell_download_choice_chat_desc()}
              </span>
            </span>
            <ChevronRight
              aria-hidden="true"
              className="size-4 shrink-0 text-muted-foreground/60 transition-transform duration-150 group-hover:translate-x-0.5 group-hover:text-foreground"
            />
          </button>
        </div>
      </DialogContent>
    </Dialog>
  )
}

function WebDesktopDownloadPromptLive({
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
      {showMobileWelcome ? (
        <WebMobileWelcomeDialog
          open={open}
          onWantBots={handleWantBots}
          onJustChat={handleDismiss}
          onOpenChangeComplete={handleDialogOpenChangeComplete}
        />
      ) : (
        <WebDesktopDownloadDialog
          open={open}
          onDismiss={handleDismiss}
          onDownload={handleDownload}
          onUseTerminal={handleUseTerminal}
          onOpenChangeComplete={handleDialogOpenChangeComplete}
          environment={environment}
          installers={installers}
        />
      )}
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

function WebDesktopDownloadPromptGate({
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

  if (dismissed && !keepMounted) {
    return null
  }

  return (
    <WebDesktopDownloadPromptLive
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

  if (!hydratedClient || isPreview || !registry || isTauri()) {
    return null
  }

  return (
    <WebDesktopDownloadPromptGate
      key={accountId}
      accountId={accountId}
      breakpoint={breakpoint}
      hasActiveShellOverlay={hasActiveShellOverlay}
    />
  )
}
