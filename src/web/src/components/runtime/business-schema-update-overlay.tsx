"use client"

import type { RefObject } from "react"
import { common_action_try_again } from "#paraglide/messages/common_action_try_again"
import {
  community_onboarding_no_agents_refreshing,
} from "#paraglide/messages/community_onboarding_no_agents_refreshing"
import {
  community_shell_daemon_update_status_updating,
} from "#paraglide/messages/community_shell_daemon_update_status_updating"
import { errors_reload_now } from "#paraglide/messages/errors_reload_now"
import { errors_update_failed } from "#paraglide/messages/errors_update_failed"
import { errors_update_paused } from "#paraglide/messages/errors_update_paused"
import { errors_update_progress_aria } from "#paraglide/messages/errors_update_progress_aria"
import {
  errors_update_retries_paused_reload,
} from "#paraglide/messages/errors_update_retries_paused_reload"
import { errors_update_retry_background } from "#paraglide/messages/errors_update_retry_background"
import { errors_update_retry_paused } from "#paraglide/messages/errors_update_retry_paused"
import {
  errors_update_taking_longer_reload,
} from "#paraglide/messages/errors_update_taking_longer_reload"
import { errors_updating } from "#paraglide/messages/errors_updating"
import { AlookLoading } from "@/components/brand/alook-loading/alook-loading"
import { RefreshCwIcon as RefreshCw } from "@/components/icons/animateicons/refresh-cw"
import { Button } from "@/components/ui/button"
import { useBusinessSchemaUpdateProgress } from "@/hooks/use-business-schema-update-progress"
import { publicTid } from "@/lib/public-testids"
import { cn } from "@/lib/utils"

const TITLE_CLASS = "font-brand text-3xl leading-tight font-bold tracking-tight text-primary"
const REASSURANCE_CLASS =
  "flex min-h-11 max-w-[32ch] items-start justify-center pt-1 text-center text-xs leading-relaxed text-muted-foreground text-balance"

export type BusinessSchemaUpdateOverlayProps = {
  phase: "updating" | "failed"
  onRetry: () => void
  onReload?: () => void
  overlayRef?: RefObject<HTMLDivElement | null>
  paused?: boolean
  ready?: boolean
  edgeReady?: boolean
  budgetExhausted?: boolean
  initialElapsedMs?: number
}

function OverlayActionButton({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <Button type="button" size="lg" className="h-11 min-w-40 px-6 sm:h-10" onClick={onClick}>
      <RefreshCw className="size-4" aria-hidden="true" />
      {label}
    </Button>
  )
}

function BusinessSchemaUpdateProgress({
  ready,
  edgeReady,
  budgetExhausted,
  paused,
  initialElapsedMs,
  onReload,
}: {
  ready: boolean
  edgeReady: boolean
  budgetExhausted: boolean
  paused: boolean
  initialElapsedMs: number
  onReload?: () => void
}) {
  const { progress, showTimeoutFallback } = useBusinessSchemaUpdateProgress({
    ready,
    edgeReady,
    budgetExhausted,
    paused,
    initialElapsedMs,
  })
  const showReloadAction = !ready && (showTimeoutFallback || budgetExhausted) && Boolean(onReload)
  const statusCopy = ready
    ? community_onboarding_no_agents_refreshing()
    : budgetExhausted
      ? errors_update_retries_paused_reload()
      : showTimeoutFallback
        ? errors_update_taking_longer_reload()
        : ""

  return (
    <>
      <p className={TITLE_CLASS}>{errors_updating()}</p>
      <div
        role="progressbar"
        aria-label={errors_update_progress_aria()}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(progress)}
        data-slot="business-schema-update-progress"
        className="mt-1 h-2 w-full max-w-60 overflow-hidden rounded-full border border-border/60"
        style={{
          background: "var(--surface-recessed)",
          boxShadow: "var(--surface-recessed-shadow)",
        }}
      >
        <div
          data-slot="business-schema-update-progress-fill"
          className={cn(
            "h-full w-full origin-left rounded-full bg-primary will-change-transform transition-transform ease-out motion-reduce:transition-none",
            ready ? "duration-300" : "duration-500",
          )}
          style={{ transform: `scaleX(${progress / 100})` }}
        />
      </div>
      <p
        aria-live="polite"
        data-slot="business-schema-update-reassurance"
        className={REASSURANCE_CLASS}
      >
        <span
          className={cn(
            "transition-opacity duration-200 ease-out motion-reduce:transition-none",
            statusCopy ? "opacity-100" : "opacity-0",
          )}
        >
          {statusCopy}
        </span>
      </p>
      <div
        aria-hidden={!showReloadAction || undefined}
        className={cn(
          "flex h-12 w-full items-center justify-center transition-transform duration-300 ease-out motion-reduce:transition-none",
          showReloadAction ? "translate-y-0" : "pointer-events-none translate-y-2",
        )}
      >
        <span
          className={cn(
            "inline-flex transition-opacity duration-300 ease-out motion-reduce:transition-none",
            showReloadAction ? "opacity-100" : "opacity-0",
          )}
        >
          {showReloadAction && onReload ? (
            <OverlayActionButton label={errors_reload_now()} onClick={onReload} />
          ) : null}
        </span>
      </div>
    </>
  )
}

export function BusinessSchemaUpdateOverlayContent({
  phase,
  onRetry,
  onReload,
  paused = phase === "failed",
  ready = false,
  edgeReady = false,
  budgetExhausted = false,
  initialElapsedMs = 0,
}: Omit<BusinessSchemaUpdateOverlayProps, "overlayRef">) {
  return (
    <div className="flex w-full max-w-80 flex-col items-center gap-2 text-center">
      <div
        aria-hidden="true"
        className="flex h-32 w-40 items-center justify-center sm:h-36 sm:w-44"
      >
        <AlookLoading
          size={160}
          paused={paused}
          label={
            phase === "failed"
              ? errors_update_paused()
              : community_shell_daemon_update_status_updating()
          }
          className="scale-90 sm:scale-100"
        />
      </div>
      {phase === "updating" ? (
        <BusinessSchemaUpdateProgress
          ready={ready}
          edgeReady={edgeReady}
          budgetExhausted={budgetExhausted}
          paused={paused}
          initialElapsedMs={initialElapsedMs}
          onReload={onReload}
        />
      ) : (
        <>
          <p className={TITLE_CLASS}>{errors_update_failed()}</p>
          <p className={REASSURANCE_CLASS}>
            {budgetExhausted
              ? errors_update_retry_paused()
              : errors_update_retry_background()}
          </p>
          <div className="flex h-12 w-full items-center justify-center">
            <OverlayActionButton label={common_action_try_again()} onClick={onRetry} />
          </div>
        </>
      )}
    </div>
  )
}

export function BusinessSchemaUpdateOverlay({
  phase,
  onRetry,
  onReload,
  overlayRef,
  paused = phase === "failed",
  ready = false,
  edgeReady = false,
  budgetExhausted = false,
  initialElapsedMs = 0,
}: BusinessSchemaUpdateOverlayProps) {
  return (
    <div
      ref={overlayRef}
      className="fixed inset-0 z-100 flex flex-col items-center justify-center bg-background px-6 py-8 text-foreground"
      data-testid={publicTid.businessSchemaUpdate}
      role={phase === "failed" ? "alert" : "status"}
      aria-busy={phase === "updating"}
    >
      <BusinessSchemaUpdateOverlayContent
        phase={phase}
        onRetry={onRetry}
        onReload={onReload}
        paused={paused}
        ready={ready}
        edgeReady={edgeReady}
        budgetExhausted={budgetExhausted}
        initialElapsedMs={initialElapsedMs}
      />
    </div>
  )
}
