"use client"

import type { RefObject } from "react"
import { AlookLoading } from "@/components/brand/alook-loading/alook-loading"
import { Button } from "@/components/ui/button"
import { tid } from "@/lib/community/testids"

export type BusinessSchemaUpdateOverlayProps = {
  phase: "updating" | "failed"
  onRetry: () => void
  overlayRef?: RefObject<HTMLDivElement | null>
  paused?: boolean
}

export function BusinessSchemaUpdateOverlayContent({
  phase,
  onRetry,
  paused = phase === "failed",
}: Omit<BusinessSchemaUpdateOverlayProps, "overlayRef">) {
  return <>
    <div aria-hidden="true" className="flex h-36 w-44 items-center justify-center sm:h-40 sm:w-48">
      <AlookLoading size={192} paused={paused} className="scale-90 sm:scale-100" />
    </div>
    {phase === "updating" && <p className="text-sm font-medium text-muted-foreground">Updating…</p>}
    {phase === "failed" && <><p>Couldn&apos;t update this page.</p><Button variant="outline" onClick={onRetry}>Retry</Button></>}
  </>
}

export function BusinessSchemaUpdateOverlay({
  phase,
  onRetry,
  overlayRef,
  paused = phase === "failed",
}: BusinessSchemaUpdateOverlayProps) {
  return <div ref={overlayRef} className="fixed inset-0 z-100 flex flex-col items-center justify-center gap-4 bg-background p-8 text-foreground" data-testid={tid.businessSchemaUpdate} role={phase === "failed" ? "alert" : "status"} aria-busy={phase === "updating"}>
    <BusinessSchemaUpdateOverlayContent phase={phase} onRetry={onRetry} paused={paused} />
  </div>
}
