"use client"

import "./desktop-runtime-boot-screen.css"

import { common_action_try_again } from "#paraglide/messages/common_action_try_again"
import { community_messages_media_loading_short } from "#paraglide/messages/community_messages_media_loading_short"
import { community_shell_setup_progress_aria } from "#paraglide/messages/community_shell_setup_progress_aria"
import { AlookLoading } from "@/components/brand/alook-loading/alook-loading"
import { RefreshCw } from "@/components/icons/lucide"
import { Button } from "@/components/ui/button"
import {
  formatBootByteProgress,
  resolveBootCopy,
  resolveBootProgressScale,
  shouldShowBootProgressShimmer,
  type DesktopRuntimeBootPhase,
  type DesktopRuntimeStartingStage,
} from "@/lib/community/desktop-runtime-boot"
import { cn } from "@/lib/utils"

export interface DesktopRuntimeBootScreenProps {
  phase: DesktopRuntimeBootPhase
  downloadedBytes?: number
  totalBytes?: number | null
  offline?: boolean
  errorMessage?: string | null
  checkingRevealed?: boolean
  startingStage?: DesktopRuntimeStartingStage | null
  startingElapsedMs?: number
  onRetry?: () => void
  /** Test / brand-visual preview override to freeze the Logo frame cleanly. */
  paused?: boolean
}

export function DesktopRuntimeBootScreen({
  phase,
  downloadedBytes = 0,
  totalBytes = null,
  offline = false,
  errorMessage = null,
  checkingRevealed = false,
  startingStage = null,
  startingElapsedMs = 0,
  onRetry,
  paused,
}: DesktopRuntimeBootScreenProps) {
  const { title, detail } = resolveBootCopy({
    phase,
    offline,
    errorMessage,
    checkingRevealed,
    startingStage,
    startingElapsedMs,
  })
  const showProgressBar =
    phase === "downloading" || phase === "verifying" || phase === "starting"
  const progressScale = resolveBootProgressScale(
    phase,
    downloadedBytes,
    totalBytes,
    startingElapsedMs,
  )
  const progressPercent = Math.round(progressScale * 100)
  const showProgressShimmer = shouldShowBootProgressShimmer({
    phase,
    totalBytes,
    paused,
  })
  const byteReadout =
    phase === "downloading" ? formatBootByteProgress(downloadedBytes, totalBytes) : ""
  const isError = phase === "error"
  const logoPaused = paused ?? isError

  return (
    <div
      data-testid="desktop-runtime-boot"
      data-boot-phase={phase}
      className="relative grid h-full min-h-0 w-full flex-1 place-items-center overflow-hidden bg-(--community-pending-background,var(--app-startup-background,var(--app-bg)))"
    >
      <div className="relative z-20 flex w-full max-w-sm flex-col items-center px-4 text-center text-foreground">
        <div
          data-slot="desktop-runtime-boot-logo"
          aria-hidden="true"
          className="flex h-36 w-44 shrink-0 items-center justify-center sm:h-40 sm:w-48"
        >
          <AlookLoading
            size={192}
            paused={logoPaused}
            label={title ?? community_messages_media_loading_short()}
            className="scale-90 sm:scale-100"
          />
        </div>

        {/* Fixed-geometry tray stacked cleanly in one centered unit so optical vertical center stays balanced and Logo Y never shifts (CLS = 0.00). */}
        <div
          data-slot="desktop-runtime-boot-tray"
          className="mt-3 flex h-36 w-80 max-w-full shrink-0 flex-col items-center gap-2 text-center sm:w-full"
        >
          <p
            role={isError ? "alert" : "status"}
            aria-live="polite"
            data-slot="desktop-runtime-boot-title"
            className={cn(
              "h-6 shrink-0 text-sm font-medium tracking-tight text-foreground transition-opacity duration-200 ease-out motion-reduce:transition-none",
              title ? "opacity-100" : "opacity-0",
            )}
          >
            {title ?? "\u00a0"}
          </p>

          <div
            role="progressbar"
            aria-label={community_shell_setup_progress_aria()}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={showProgressBar ? progressPercent : 0}
            aria-hidden={!showProgressBar || undefined}
            data-slot="desktop-runtime-boot-progress"
            className={cn(
              "h-2 w-full max-w-60 shrink-0 overflow-hidden rounded-full border border-border/60 transition-opacity duration-200 ease-out motion-reduce:transition-none",
              showProgressBar ? "opacity-100" : "opacity-0",
            )}
            style={{
              background: "var(--surface-recessed)",
              boxShadow: "var(--surface-recessed-shadow)",
            }}
          >
            <div
              data-slot="desktop-runtime-boot-progress-fill"
              className="relative h-full w-full origin-left overflow-hidden rounded-full bg-primary will-change-transform transition-transform duration-300 ease-out motion-reduce:transition-none"
              style={{ transform: `scaleX(${progressScale})` }}
            >
              {showProgressShimmer ? (
                <span
                  aria-hidden="true"
                  data-slot="desktop-runtime-boot-progress-shimmer"
                  className="alook-boot-progress-shimmer pointer-events-none absolute inset-y-0 left-0 w-1/2 rounded-full will-change-transform motion-reduce:animate-none"
                />
              ) : null}
            </div>
          </div>

          <p
            data-slot="desktop-runtime-boot-meta"
            className={cn(
              "h-10 max-w-[34ch] shrink-0 text-xs leading-relaxed text-muted-foreground transition-opacity duration-200 ease-out motion-reduce:transition-none",
              byteReadout
                ? "font-mono tabular-nums opacity-100"
                : detail
                  ? cn("text-balance opacity-100", !showProgressBar && "-translate-y-2")
                  : "opacity-0",
            )}
          >
            {byteReadout || detail || "\u00a0"}
          </p>

          <div
            aria-hidden={!isError || undefined}
            data-slot="desktop-runtime-boot-actions"
            className={cn(
              "flex h-12 w-full shrink-0 items-center justify-center transition-opacity duration-200 ease-out motion-reduce:transition-none",
              isError ? "opacity-100" : "pointer-events-none opacity-0",
            )}
          >
            {isError ? (
              <Button
                type="button"
                size="lg"
                className="h-11 min-w-36 whitespace-nowrap px-5 sm:h-10"
                onClick={onRetry}
              >
                <RefreshCw className="size-4" aria-hidden="true" />
                {common_action_try_again()}
              </Button>
            ) : null}
          </div>
        </div>
      </div>
    </div>
  )
}
