import type { QuotaLimit } from "@alook/shared"
import * as m from "#paraglide/messages"
import { getLocale } from "#paraglide/runtime"
import { runtimeLabel } from "@/lib/community/bots/runtime-label"

const resetFormatters = new Map<string, Intl.DateTimeFormat>()

function getResetFormatter(): Intl.DateTimeFormat {
  const locale = getLocale()
  let formatter = resetFormatters.get(locale)
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(locale, {
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
    })
    resetFormatters.set(locale, formatter)
  }
  return formatter
}

export type QuotaResetState =
  | { kind: "unavailable" }
  | { kind: "at"; date: Date }
  | { kind: "lt_min" }
  | { kind: "days_hours"; days: number; hours: number }
  | { kind: "days"; days: number }
  | { kind: "hours_mins"; hours: number; mins: number }
  | { kind: "hours"; hours: number }
  | { kind: "mins"; mins: number }

export function resolveQuotaResetState(
  limit: Pick<QuotaLimit, "resetsAt">,
  nowMs = Date.now(),
): QuotaResetState {
  if (!limit.resetsAt) return { kind: "unavailable" }
  const parsed = new Date(limit.resetsAt)
  const resetMs = parsed.getTime()
  if (Number.isNaN(resetMs)) return { kind: "unavailable" }
  const diffMs = resetMs - nowMs
  if (diffMs <= 0) return { kind: "at", date: parsed }
  const totalMinutes = Math.floor(diffMs / 60_000)
  if (totalMinutes < 1) return { kind: "lt_min" }
  const days = Math.floor(totalMinutes / 1440)
  const hours = Math.floor((totalMinutes % 1440) / 60)
  const mins = totalMinutes % 60
  if (days > 0) return hours > 0 ? { kind: "days_hours", days, hours } : { kind: "days", days }
  if (hours > 0) return mins > 0 ? { kind: "hours_mins", hours, mins } : { kind: "hours", hours }
  return { kind: "mins", mins }
}

export function resetLabel(limit: Pick<QuotaLimit, "resetsAt">, nowMs = Date.now()): string {
  const state = resolveQuotaResetState(limit, nowMs)
  switch (state.kind) {
    case "unavailable":
      return m.community_bots_quota_reset_unavailable()
    case "at":
      return m.community_bots_quota_resets_at({ when: getResetFormatter().format(state.date) })
    case "lt_min":
      return m.community_bots_quota_resets_lt_min()
    case "days_hours":
      return m.community_bots_quota_resets_days_hours({ days: state.days, hours: state.hours })
    case "days":
      return m.community_bots_quota_resets_days({ days: state.days })
    case "hours_mins":
      return m.community_bots_quota_resets_hours_mins({ hours: state.hours, mins: state.mins })
    case "hours":
      return m.community_bots_quota_resets_hours({ hours: state.hours })
    case "mins":
      return m.community_bots_quota_resets_mins({ mins: state.mins })
  }
}

export function formatQuotaResetInline(
  limit: Pick<QuotaLimit, "resetsAt">,
  nowMs = Date.now(),
): string | null {
  const state = resolveQuotaResetState(limit, nowMs)
  switch (state.kind) {
    case "unavailable":
      return null
    case "at":
      return m.community_bots_quota_resets_inline_at({
        when: getResetFormatter().format(state.date),
      })
    case "lt_min":
      return m.community_bots_quota_resets_inline_lt_min()
    case "days_hours":
      return m.community_bots_quota_resets_inline_days_hours({
        days: state.days,
        hours: state.hours,
      })
    case "days":
      return m.community_bots_quota_resets_inline_days({ days: state.days })
    case "hours_mins":
      return m.community_bots_quota_resets_inline_hours_mins({
        hours: state.hours,
        mins: state.mins,
      })
    case "hours":
      return m.community_bots_quota_resets_inline_hours({ hours: state.hours })
    case "mins":
      return m.community_bots_quota_resets_inline_mins({ mins: state.mins })
  }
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

export function backendLabel(backendId: string): string {
  const mapped = runtimeLabel(backendId)
  if (mapped !== backendId) return mapped
  return backendId
    .split(/[-_]/)
    .filter(Boolean)
    .map((part) => part[0]?.toUpperCase() + part.slice(1))
    .join(" ")
}
