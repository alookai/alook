import type { QuotaLimit } from "@alook/shared"
import { runtimeLabel } from "@/lib/community/bots/runtime-label"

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
