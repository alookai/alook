"use client"

import { cn } from "@/lib/utils"

export function WorkRunningBars({ className, size = "sm" }: { className?: string; size?: "sm" | "md" }) {
  return (
    <span aria-hidden="true" className={cn("inline-flex items-end gap-0.5 text-(--status-online)", size === "sm" ? "h-3" : "h-3.5", className)}>
      <span className="h-[45%] w-0.5 animate-pulse rounded-full bg-current" />
      <span className="h-[85%] w-0.5 animate-pulse rounded-full bg-current delay-150" />
      <span className="h-[60%] w-0.5 animate-pulse rounded-full bg-current delay-300" />
    </span>
  )
}

export function formatRelativeWorkTime(iso: string | null | undefined): string {
  if (!iso) return ""
  const ms = Date.parse(iso)
  if (Number.isNaN(ms)) return ""
  const s = Math.max(0, Math.floor((Date.now() - ms) / 1000))
  if (s < 60) return "now"
  if (s < 3600) return `${Math.floor(s / 60)}m`
  if (s < 86_400) return `${Math.floor(s / 3600)}h`
  return `${Math.floor(s / 86_400)}d`
}

export function formatElapsedWorkDuration(startedAtMs: number, nowMs: number): string {
  const s = Math.max(0, Math.floor((nowMs - startedAtMs) / 1000))
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`
}

export function formatDurationMs(ms: number | undefined): string | null {
  if (ms === undefined || ms < 0) return null
  return ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`
}
