

import { common_time_awake_days } from "#paraglide/messages/common_time_awake_days"
import { common_time_awake_hours } from "#paraglide/messages/common_time_awake_hours"
import { common_time_awake_less_than_min } from "#paraglide/messages/common_time_awake_less_than_min"
import { common_time_awake_minutes } from "#paraglide/messages/common_time_awake_minutes"
import { common_time_days_ago_nbsp } from "#paraglide/messages/common_time_days_ago_nbsp"
import { common_time_expired } from "#paraglide/messages/common_time_expired"
import { common_time_expires_when } from "#paraglide/messages/common_time_expires_when"
import { common_time_hours_ago_nbsp } from "#paraglide/messages/common_time_hours_ago_nbsp"
import { common_time_in_days } from "#paraglide/messages/common_time_in_days"
import { common_time_in_hours } from "#paraglide/messages/common_time_in_hours"
import { common_time_in_less_than_min } from "#paraglide/messages/common_time_in_less_than_min"
import { common_time_in_minutes } from "#paraglide/messages/common_time_in_minutes"
import { common_time_minutes_ago_nbsp } from "#paraglide/messages/common_time_minutes_ago_nbsp"
import { common_time_never_expires } from "#paraglide/messages/common_time_never_expires"
import { common_time_now } from "#paraglide/messages/common_time_now"
import { common_time_on_date } from "#paraglide/messages/common_time_on_date"
import { common_time_yesterday } from "#paraglide/messages/common_time_yesterday"
import { common_time_yesterday_at } from "#paraglide/messages/common_time_yesterday_at"
import { home_demo_today } from "#paraglide/messages/home_demo_today"
import { getLocale } from "#paraglide/runtime"

const TIME_FMT_CACHE = new Map<string, Intl.DateTimeFormat>()
const DATE_FMT_CACHE = new Map<string, Intl.DateTimeFormat>()
const FULL_FMT_CACHE = new Map<string, Intl.DateTimeFormat>()

function getCachedFormatter(
  cache: Map<string, Intl.DateTimeFormat>,
  options: Intl.DateTimeFormatOptions,
): Intl.DateTimeFormat {
  const locale = getLocale()
  let fmt = cache.get(locale)
  if (!fmt) {
    fmt = new Intl.DateTimeFormat(locale, options)
    cache.set(locale, fmt)
  }
  return fmt
}

const getTimeFmt = () => getCachedFormatter(TIME_FMT_CACHE, { hour: "numeric", minute: "2-digit" })
const getDateFmt = () => getCachedFormatter(DATE_FMT_CACHE, { month: "short", day: "numeric", year: "numeric" })
const getFullFmt = () =>
  getCachedFormatter(FULL_FMT_CACHE, {
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
  })

function isToday(d: Date) {
  const now = new Date()
  return d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate()
}

function isYesterday(d: Date) {
  const y = new Date()
  y.setDate(y.getDate() - 1)
  return d.getFullYear() === y.getFullYear() && d.getMonth() === y.getMonth() && d.getDate() === y.getDate()
}

export function formatMessageTime(iso: string | undefined): string {
  if (!iso) return ""
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  if (isToday(d)) return getTimeFmt().format(d)
  if (isYesterday(d)) return common_time_yesterday_at({ time: getTimeFmt().format(d) })
  return getFullFmt().format(d)
}

export function formatDateLabel(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  if (isToday(d)) return home_demo_today()
  if (isYesterday(d)) return common_time_yesterday()
  return getDateFmt().format(d)
}

export function formatRelativeTime(iso: string, nowMs = Date.now()): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  const diffMs = nowMs - d.getTime()
  const mins = Math.floor(diffMs / 60_000)
  if (mins < 1) return common_time_now()
  if (mins < 60) return common_time_minutes_ago_nbsp({ count: String(mins) })
  const hours = Math.floor(mins / 60)
  if (hours < 24) return common_time_hours_ago_nbsp({ count: String(hours) })
  const days = Math.floor(hours / 24)
  if (days < 7) return common_time_days_ago_nbsp({ count: String(days) })
  return getDateFmt().format(d)
}

/**
 * Format a future expiration timestamp (e.g., server invite expiry) as a
 * human-readable remaining duration ("in 30m", "in 7d", "in 30d") or
 * "expired" once past.
 */
export function formatExpiryTime(iso: string, nowMs = Date.now()): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  const diffMs = d.getTime() - nowMs
  if (diffMs <= 0) return common_time_expired()
  const mins = Math.ceil(diffMs / 60_000)
  if (mins < 60) return mins <= 1 ? common_time_in_less_than_min() : common_time_in_minutes({ count: String(mins) })
  const hours = Math.round(diffMs / 3_600_000)
  if (hours < 24) return common_time_in_hours({ count: String(hours) })
  const days = Math.round(diffMs / 86_400_000)
  if (days <= 30) return common_time_in_days({ count: String(days) })
  return common_time_on_date({ date: getDateFmt().format(d) })
}

export function formatInviteExpiry(
  expiresAt: string | null | undefined,
  nowMs?: number,
): string {
  if (!expiresAt) return common_time_never_expires()
  const d = new Date(expiresAt)
  if (!Number.isNaN(d.getTime()) && d.getTime() - (nowMs ?? Date.now()) <= 0) {
    return common_time_expired()
  }
  return common_time_expires_when({ when: formatExpiryTime(expiresAt, nowMs) })
}

// How long the agent has been awake since it last refreshed its context (nap /
// session reset), as a magnitude — "Awake 5m" / "Awake 17h" / "Awake 3d" (Gus
// #672/#674: the awake concept reads clearer than "Refreshed X ago"). Unlike
// formatRelativeTime this has no "ago" and no date fallback — it's an elapsed
// duration, so long-awake agents still read as a running count, not a date.
export function formatAwakeDuration(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ""
  const mins = Math.floor((Date.now() - d.getTime()) / 60_000)
  if (mins < 1) return common_time_awake_less_than_min()
  if (mins < 60) return common_time_awake_minutes({ count: String(mins) })
  const hours = Math.floor(mins / 60)
  if (hours < 24) return common_time_awake_hours({ count: String(hours) })
  const days = Math.floor(hours / 24)
  return common_time_awake_days({ count: String(days) })
}

export function dateKey(iso: string | undefined): string {
  if (!iso) return ""
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ""
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`
}
