import type { QuotaLimit } from "@alook/shared"
import { runtimeLabel } from "@/lib/community/bots/runtime-label"

const RESET_FMT = new Intl.DateTimeFormat(undefined, {
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
})

export function resetLabel(limit: Pick<QuotaLimit, "resetsAt">, nowMs = Date.now()): string {
  if (!limit.resetsAt) return "Reset unavailable"
  const parsed = new Date(limit.resetsAt)
  const resetMs = parsed.getTime()
  if (Number.isNaN(resetMs)) return "Reset unavailable"
  const diffMs = resetMs - nowMs
  if (diffMs <= 0) return `Resets ${RESET_FMT.format(parsed)}`
  const totalMinutes = Math.floor(diffMs / 60_000)
  if (totalMinutes < 1) return "Resets in <1m"
  const days = Math.floor(totalMinutes / 1440)
  const hours = Math.floor((totalMinutes % 1440) / 60)
  const minutes = totalMinutes % 60
  if (days > 0) return hours > 0 ? `Resets in ${days}d ${hours}h` : `Resets in ${days}d`
  if (hours > 0) return minutes > 0 ? `Resets in ${hours}h ${minutes}m` : `Resets in ${hours}h`
  return `Resets in ${minutes}m`
}

export function productIdentity(limit: QuotaLimit): string {
  return limit.bucket.product.kind === "reported"
    ? `reported:${limit.bucket.product.id}`
    : "unknown"
}

export function modelIdentity(limit: QuotaLimit): string {
  const model = limit.bucket.model
  return model.kind === "reported" ? `reported:${model.id}` : model.kind
}

function windowIdentity(limit: QuotaLimit): string {
  const window = limit.bucket.window
  if (window.kind === "rolling") return `rolling:${window.durationSeconds}`
  if (window.kind === "calendar") return `calendar:${window.period}`
  return `provider_defined:${window.id}:${window.durationSeconds === undefined ? "absent" : window.durationSeconds}`
}

export function quotaBucketIdentity(limit: QuotaLimit): string {
  return [
    productIdentity(limit),
    modelIdentity(limit),
    windowIdentity(limit),
    limit.bucket.limitId,
  ].join("\u0000")
}

export function remainingPercent(limit: QuotaLimit): number {
  const rounded = Math.round(1000 - limit.usedPercent * 10) / 10
  return Object.is(rounded, -0) ? 0 : rounded
}

function resetTimestamp(limit: QuotaLimit): number {
  if (!limit.resetsAt) return Number.POSITIVE_INFINITY
  const parsed = Date.parse(limit.resetsAt)
  return Number.isNaN(parsed) ? Number.POSITIVE_INFINITY : parsed
}

export function selectMostConstrainedLimit(limits: QuotaLimit[]): QuotaLimit | null {
  return limits.toSorted((a, b) => {
    const remaining = remainingPercent(a) - remainingPercent(b)
    if (remaining !== 0) return remaining
    const resetA = resetTimestamp(a)
    const resetB = resetTimestamp(b)
    if (resetA !== resetB) return resetA < resetB ? -1 : 1
    return quotaBucketIdentity(a).localeCompare(quotaBucketIdentity(b))
  })[0] ?? null
}

export function isPrimaryPoolLimit(limit: QuotaLimit): boolean {
  const productId = limit.bucket.product.kind === "reported"
    ? limit.bucket.product.id.toLowerCase()
    : ""
  const limitId = limit.bucket.limitId.toLowerCase()

  if (productId === "antigravity") {
    return limitId === "gemini-weekly" || limitId === "gemini-5h"
      || (limitId.startsWith("gemini-") && !limitId.includes("argon"))
  }
  if (productId === "claude") {
    return limit.bucket.model.kind === "not_applicable"
  }
  if (productId === "codex" || productId === "codex-spark") {
    return productId === "codex" && limit.bucket.model.kind === "not_applicable"
  }
  if (productId === "cursor") {
    return limitId === "included" || limitId === "cursor-models"
  }
  return true
}

export function selectPrimaryPoolLimits(limits: readonly QuotaLimit[]): QuotaLimit[] {
  const primary = limits.filter(isPrimaryPoolLimit)
  return primary.length > 0 ? primary : [...limits]
}

function isCodexBackend(backendId: string): boolean {
  return backendId === "codex" || backendId === "codex-app" || backendId === "codex-cli"
}

export function backendLabel(backendId: string): string {
  if (isCodexBackend(backendId)) return runtimeLabel(backendId)
  return backendId
    .split(/[-_]/)
    .filter(Boolean)
    .map((part) => part[0]?.toUpperCase() + part.slice(1))
    .join(" ")
}
