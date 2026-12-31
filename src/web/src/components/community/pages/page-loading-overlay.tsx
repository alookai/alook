"use client"

import { common_action_retry } from "#paraglide/messages/common_action_retry"
import { community_pages_artifact_opening_default } from "#paraglide/messages/community_pages_artifact_opening_default"
import {
  community_messages_block_expand_fullscreen,
} from "#paraglide/messages/community_messages_block_expand_fullscreen"
import { common_fullscreen_exit } from "#paraglide/messages/common_fullscreen_exit"
import { community_bots_tasks_close_tooltip } from "#paraglide/messages/community_bots_tasks_close_tooltip"
import { community_pages_conflict_overwrite_mine } from "#paraglide/messages/community_pages_conflict_overwrite_mine"
import { community_pages_conflict_reload_latest } from "#paraglide/messages/community_pages_conflict_reload_latest"
import { useDesktopPaneItem } from "@/contexts/community/desktop-pane-context"
import { AlookLoading } from "@/components/brand/alook-loading/alook-loading"
import { AlertCircle, Lock, Maximize, Minimize, RefreshCw, XIcon } from "@/components/icons/lucide"
import { Button } from "@/components/ui/button"
import { IconButton } from "@/components/ui/icon-button"
import type { PageViewerErrorKind } from "@/lib/community/media/open-artifact"
import {
  trackEmptyStateCtaClick,
  useTrackEmptyStateShown,
} from "@/hooks/community/use-empty-state-telemetry"
import { tid } from "@/lib/community/testids"
import { cn } from "@/lib/utils"

export function PageLoadingOverlay({
  title, label, compact = false, testId, className,
}: { title?: string; label?: string; compact?: boolean; testId?: string; className?: string }) {
  const resolvedLabel = label ?? community_pages_artifact_opening_default()
  return (
    <div role="status" aria-live="polite" aria-atomic="true" data-testid={testId} className={cn("flex flex-1 flex-col items-center justify-center bg-background px-6 text-center select-none", compact ? "gap-2 py-8" : "gap-3 py-12", className)}>
      <div aria-hidden="true" className={cn("flex items-center justify-center", compact ? "h-28 w-32" : "h-32 w-40 sm:h-36 sm:w-44")}>
        <AlookLoading
          size={compact ? 128 : 168}
          label={resolvedLabel}
          className={compact ? undefined : "scale-90 sm:scale-100"}
        />
      </div>
      <div className="flex max-w-xs flex-col items-center gap-1">
        {title && <p className="w-full truncate text-sm font-medium tracking-tight text-foreground">{title}</p>}
        <p className="text-xs text-muted-foreground">{resolvedLabel}</p>
      </div>
    </div>
  )
}

const TOOLBAR_GHOST_TONE = cn(
  "rounded-full text-foreground/85 hover:bg-control-ghost-hover hover:text-foreground",
  "aria-expanded:bg-accent aria-expanded:text-foreground",
  "aria-pressed:bg-accent aria-pressed:text-foreground",
)

export const ARTIFACT_TOOLBAR_ICON_BTN_CLASS = cn("size-8", TOOLBAR_GHOST_TONE)

export const ARTIFACT_TOOLBAR_BTN_CLASS = cn(
  "h-8 gap-1.5 px-2.5 text-xs font-medium",
  TOOLBAR_GHOST_TONE,
)

export const ARTIFACT_TOOLBAR_ICON_OR_LABEL_BTN_CLASS = cn(
  "size-8 gap-1.5 px-0 text-xs font-medium sm:w-auto sm:px-2.5",
  TOOLBAR_GHOST_TONE,
)

export const ARTIFACT_TOOLBAR_PRIMARY_BTN_CLASS = "h-8 rounded-full px-3 text-xs font-medium"

export function ArtifactActionBar({
  className,
  testId,
  children,
}: {
  className?: string
  testId?: string
  children: React.ReactNode
}) {
  return (
    <div
      data-slot="artifact-action-bar"
      data-testid={testId}
      className={cn(
        "inline-flex shrink-0 items-center gap-0.5 rounded-full bg-popover p-1",
        "text-popover-foreground shadow-(--e1) ring-1 ring-inset ring-border/80 dark:ring-white/15",
        className,
      )}
    >
      {children}
    </div>
  )
}

export function ArtifactWindowButtons({
  fullscreen, onToggleFullscreen, onClose, closeTooltip,
}: { fullscreen: boolean; onToggleFullscreen: () => void; onClose: () => void; closeTooltip: string }) {
  const embedded = Boolean(useDesktopPaneItem())
  return (
    <>
      <IconButton
        type="button"
        variant="ghost"
        size="icon"
        data-testid={tid.openArtifactFullscreen}
        tooltip={fullscreen ? common_fullscreen_exit() : community_messages_block_expand_fullscreen()}
        aria-pressed={fullscreen}
        onClick={onToggleFullscreen}
        className={cn("hidden sm:inline-flex", ARTIFACT_TOOLBAR_ICON_BTN_CLASS)}
      >
        {fullscreen ? <Minimize className="size-4" /> : <Maximize className="size-4" />}
      </IconButton>
      {!embedded && (
        <IconButton
          type="button"
          variant="ghost"
          size="icon"
          tooltip={closeTooltip}
          onClick={onClose}
          className={ARTIFACT_TOOLBAR_ICON_BTN_CLASS}
        >
          <XIcon className="size-4" />
        </IconButton>
      )}
    </>
  )
}

export function ArtifactCornerActions({
  fullscreen, onToggleFullscreen, onClose, closeTooltip, leading,
}: { fullscreen: boolean; onToggleFullscreen: () => void; onClose: () => void; closeTooltip: string; leading?: React.ReactNode }) {
  return (
    <ArtifactActionBar
      testId={tid.sheetCornerActions}
      className="absolute top-3 right-3 z-30 shadow-(--e2) ring-foreground/12 dark:ring-white/20"
    >
      {leading}
      <ArtifactWindowButtons fullscreen={fullscreen} onToggleFullscreen={onToggleFullscreen} onClose={onClose} closeTooltip={closeTooltip} />
    </ArtifactActionBar>
  )
}

export function ArtifactErrorState({
  error,
  onRetry,
  onClose,
}: {
  error: { kind: PageViewerErrorKind; title: string; description: string; retryable: boolean }
  onRetry: () => void
  onClose?: () => void
}) {
  const telemetryVariant = error.kind === "revoked" ? "artifact_revoked" : "artifact_error"
  useTrackEmptyStateShown("pages", telemetryVariant, true)
  return (
    <div role="alert" data-testid={error.kind === "revoked" ? tid.openArtifactRevoked : tid.openArtifactStatus} className="flex flex-1 flex-col items-center justify-center gap-4 px-6 py-12 text-center">
      <div className="flex flex-col items-center gap-3">
        <div data-slot="empty-state-icon" className="grid size-14 place-items-center rounded-full bg-muted text-muted-foreground">
          {error.kind === "revoked" || error.kind === "unauthenticated" ? <Lock className="size-7" aria-hidden="true" /> : <AlertCircle className="size-7" aria-hidden="true" />}
        </div>
        <p className="max-w-65 text-sm font-medium text-foreground">{error.title}</p>
        <p className="-mt-1.5 max-w-xs text-xs leading-relaxed text-muted-foreground">{error.description}</p>
      </div>
      <div className="flex items-center gap-2">
        {error.retryable && (
          <Button
            type="button"
            variant="outline"
            data-testid={tid.openArtifactRetry}
            onClick={() => {
              trackEmptyStateCtaClick("pages", telemetryVariant, "retry")
              onRetry()
            }}
            className="gap-1.5"
          >
            <RefreshCw className="size-3.5" aria-hidden="true" />
            <span>{common_action_retry()}</span>
          </Button>
        )}
        {onClose ? (
          <Button
            type="button"
            variant="outline"
            onClick={() => {
              trackEmptyStateCtaClick("pages", telemetryVariant, "close")
              onClose()
            }}
          >
            {community_bots_tasks_close_tooltip()}
          </Button>
        ) : null}
      </div>
    </div>
  )
}

export function ArtifactConflictBanner({
  message, saving, onReload, onOverwrite,
}: { message: string; saving: boolean; onReload: () => void; onOverwrite: () => void }) {
  return (
    <div
      role="alert"
      data-testid={tid.docConflictBanner}
      className="flex flex-wrap items-center justify-between gap-2 bg-muted/70 px-4 py-2 text-xs"
    >
      <p className="text-foreground">{message}</p>
      <div className="flex items-center gap-2">
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={saving}
          onClick={onReload}
          className="h-7 px-2.5 text-xs"
        >
          {community_pages_conflict_reload_latest()}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="default"
          disabled={saving}
          onClick={onOverwrite}
          className="h-7 px-2.5 text-xs"
        >
          {community_pages_conflict_overwrite_mine()}
        </Button>
      </div>
    </div>
  )
}
