"use client"

import type { WorkSessionUsage, WorkThreadStatus } from "@alook/shared"
import type { WorkLiveTurnPhase } from "@/stores/community/work-stream"
import { cn } from "@/lib/utils"

export function WorkRunningBars({
  className,
  size = "sm",
  tone = "status",
  align = "end",
}: {
  className?: string
  size?: "sm" | "md"
  tone?: "status" | "muted"
  align?: "end" | "center"
}) {
  return (
    <span
      data-slot="work-running-bars"
      aria-hidden="true"
      className={cn(
        "inline-flex shrink-0 gap-0.5",
        align === "center" ? "items-center" : "items-end",
        tone === "muted" ? "text-muted-foreground" : "text-(--status-online)",
        size === "sm" ? "h-3" : "h-3.5",
        className,
      )}
    >
      <span className={cn("w-0.5 animate-pulse rounded-full bg-current", align === "center" ? "h-[50%]" : "h-[45%]")} />
      <span className={cn("w-0.5 animate-pulse rounded-full bg-current delay-150", align === "center" ? "h-[90%]" : "h-[85%]")} />
      <span className={cn("w-0.5 animate-pulse rounded-full bg-current delay-300", align === "center" ? "h-[65%]" : "h-[60%]")} />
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

export function formatWorkSessionPhase(
  phase?: WorkLiveTurnPhase,
  status?: WorkThreadStatus,
): string {
  if (status === "waiting_input" || phase === "waiting_input") return "Waiting for input"
  if (phase === "reading") return "Reading"
  if (phase === "starting") return "Starting…"
  if (phase === "compacting") return "Summarizing context…"
  return "Working"
}

function clampContextPercent(value: number): number {
  return Math.min(100, Math.max(0, value))
}

function sanitizeTokenCount(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return 0
  return value
}

function formatWorkTokenCount(count: number): string {
  const safe = sanitizeTokenCount(count)
  if (safe >= 1_000_000) return `${(safe / 1_000_000).toFixed(1)}M`
  if (safe >= 100_000) return `${Math.round(safe / 1_000)}k`
  if (safe >= 1_000) return `${(safe / 1_000).toFixed(1)}k`
  return String(Math.round(safe))
}

export function formatWorkUsageSummary(usage: WorkSessionUsage): {
  compact: string
  contextPercent: number | null
  highContext: boolean
  detailLines: string[]
} {
  const validContextWindow =
    typeof usage.contextWindow === "number"
    && Number.isFinite(usage.contextWindow)
    && usage.contextWindow > 0
  const validContextTokens =
    typeof usage.contextTokens === "number"
    && Number.isFinite(usage.contextTokens)
    && usage.contextTokens >= 0
  const rawPercent =
    typeof usage.contextPercent === "number" && Number.isFinite(usage.contextPercent)
      ? usage.contextPercent
      : validContextTokens && validContextWindow
        ? (usage.contextTokens! / usage.contextWindow!) * 100
        : null
  const derivedPercent = rawPercent !== null && Number.isFinite(rawPercent)
    ? clampContextPercent(rawPercent)
    : null
  const inputTokens = sanitizeTokenCount(usage.inputTokens)
  const outputTokens = sanitizeTokenCount(usage.outputTokens)
  const totalTokens = inputTokens + outputTokens
  const compact = derivedPercent !== null
    ? `${Math.round(derivedPercent)}% context`
    : `${formatWorkTokenCount(totalTokens)} tokens`
  const detailLines = [
    `Input ${formatWorkTokenCount(inputTokens)} · Output ${formatWorkTokenCount(outputTokens)}`,
  ]
  if (typeof usage.cacheReadTokens === "number" && Number.isFinite(usage.cacheReadTokens) && usage.cacheReadTokens > 0) {
    detailLines.push(`Cache read ${formatWorkTokenCount(usage.cacheReadTokens)}`)
  }
  if (typeof usage.cacheWriteTokens === "number" && Number.isFinite(usage.cacheWriteTokens) && usage.cacheWriteTokens > 0) {
    detailLines.push(`Cache write ${formatWorkTokenCount(usage.cacheWriteTokens)}`)
  }
  if (validContextTokens && validContextWindow) {
    detailLines.push(
      `Context ${formatWorkTokenCount(usage.contextTokens!)} / ${formatWorkTokenCount(usage.contextWindow!)} (${Math.round(derivedPercent ?? 0)}%)`,
    )
  }
  return {
    compact,
    contextPercent: derivedPercent,
    highContext: derivedPercent !== null && derivedPercent >= 80,
    detailLines,
  }
}

export function WorkMachineLabel({
  online,
  label,
  dotOnly = false,
  className,
}: {
  online: boolean
  label: string
  dotOnly?: boolean
  className?: string
}) {
  return (
    <span
      data-slot="work-machine-label"
      data-online={online || undefined}
      title={dotOnly ? `${label} (${online ? "online" : "offline"})` : label}
      className={cn("inline-flex min-w-0 items-center gap-1.5 font-mono text-xs text-muted-foreground", className)}
    >
      <span
        aria-hidden="true"
        className={cn("inline-block size-1.5 shrink-0 rounded-full", online ? "bg-status-online" : "bg-status-offline")}
      />
      {dotOnly ? <span className="sr-only">{label}</span> : <span className="min-w-0 truncate">{label}</span>}
    </span>
  )
}
