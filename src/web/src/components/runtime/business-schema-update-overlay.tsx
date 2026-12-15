"use client"

import type { RefObject } from "react"
import { AlookLoading } from "@/components/brand/alook-loading/alook-loading"
import { Button } from "@/components/ui/button"
import { useBusinessSchemaUpdateProgress } from "@/hooks/use-business-schema-update-progress"
import { tid } from "@/lib/community/testids"
import { cn } from "@/lib/utils"

export type BusinessSchemaUpdateOverlayProps = {
  phase: "updating" | "failed"
  onRetry: () => void
  onReload?: () => void
  overlayRef?: RefObject<HTMLDivElement | null>
  paused?: boolean
  ready?: boolean
  initialElapsedMs?: number
}

function BusinessSchemaUpdateProgress({
  ready,
  paused,
  initialElapsedMs,
  onReload,
}: {
  ready: boolean
  paused: boolean
  initialElapsedMs: number
  onReload?: () => void
}) {
  const { progress, showRolloutHint } = useBusinessSchemaUpdateProgress({
    ready,
    paused,
    initialElapsedMs,
  })
  const rounded = Math.round(progress)

  return (
    <div className="flex w-full max-w-72 flex-col items-center gap-2 text-center">
      <p className="text-sm font-medium tracking-tight text-foreground">Updating…</p>
      <div
        role="progressbar"
        aria-label="Update progress"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={rounded}
        className="h-1.5 w-48 max-w-full overflow-hidden rounded-full bg-muted ring-1 ring-border/50 ring-inset"
      >
        <div
          className={cn(
            "h-full w-full origin-left rounded-full bg-primary transition-transform ease-out motion-reduce:transition-none",
            ready ? "duration-200" : "duration-300",
          )}
          style={{ transform: `scaleX(${progress / 100})` }}
        />
      </div>
      <div className="flex min-h-10 w-full flex-col items-center justify-start gap-3">
        {showRolloutHint ? (
          <>
            <p className="animate-in fade-in text-xs leading-5 text-muted-foreground duration-200 ease-out motion-reduce:animate-none">
              Still rolling out a new version — this page will refresh automatically.
            </p>
            {onReload ? (
              <Button variant="outline" size="sm" onClick={onReload}>Reload now</Button>
            ) : null}
          </>
        ) : null}
      </div>
    </div>
  )
}

export function BusinessSchemaUpdateOverlayContent({
  phase,
  onRetry,
  onReload,
  paused = phase === "failed",
  ready = false,
  initialElapsedMs = 0,
}: Omit<BusinessSchemaUpdateOverlayProps, "overlayRef">) {
  return (
    <>
      <div aria-hidden="true" className="flex h-36 w-44 items-center justify-center sm:h-40 sm:w-48">
        <AlookLoading size={192} paused={paused} className="scale-90 sm:scale-100" />
      </div>
      {phase === "updating" ? (
        <BusinessSchemaUpdateProgress
          ready={ready}
          paused={paused}
          initialElapsedMs={initialElapsedMs}
          onReload={onReload}
        />
      ) : (
        <div className="flex w-full max-w-72 flex-col items-center gap-4 text-center">
          <div className="flex flex-col items-center gap-2">
            <p className="text-sm font-medium tracking-tight text-foreground">Couldn&apos;t update this page.</p>
            <p className="text-xs leading-5 text-muted-foreground">
              Checking for the new version in the background.
            </p>
          </div>
          <Button variant="outline" onClick={onRetry}>Retry</Button>
        </div>
      )}
    </>
  )
}

export function BusinessSchemaUpdateOverlay({
  phase,
  onRetry,
  onReload,
  overlayRef,
  paused = phase === "failed",
  ready = false,
  initialElapsedMs = 0,
}: BusinessSchemaUpdateOverlayProps) {
  return (
    <div
      ref={overlayRef}
      className="fixed inset-0 z-100 flex flex-col items-center justify-center gap-4 bg-background p-8 text-foreground"
      data-testid={tid.businessSchemaUpdate}
      role={phase === "failed" ? "alert" : "status"}
      aria-busy={phase === "updating"}
    >
      <BusinessSchemaUpdateOverlayContent
        phase={phase}
        onRetry={onRetry}
        onReload={onReload}
        paused={paused}
        ready={ready}
        initialElapsedMs={initialElapsedMs}
      />
    </div>
  )
}
