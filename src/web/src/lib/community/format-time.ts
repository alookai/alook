

const TIME_FMT = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" })
const DATE_FMT = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", year: "numeric" })
const FULL_FMT = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" })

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
  if (isToday(d)) return TIME_FMT.format(d)
  if (isYesterday(d)) return `Yesterday ${TIME_FMT.format(d)}`
  return FULL_FMT.format(d)
}

export function formatDateLabel(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  if (isToday(d)) return "Today"
  if (isYesterday(d)) return "Yesterday"
  return DATE_FMT.format(d)
}

export function formatRelativeTime(iso: string, nowMs = Date.now()): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  const diffMs = nowMs - d.getTime()
  const mins = Math.floor(diffMs / 60_000)
  if (mins < 1) return "now"
  if (mins < 60) return `${mins}m\u00A0ago`
  const hours = Math.floor(mins / 60)
  if (hours < 24) return `${hours}h\u00A0ago`
  const days = Math.floor(hours / 24)
  if (days < 7) return `${days}d\u00A0ago`
  return DATE_FMT.format(d)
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
  if (diffMs <= 0) return "expired"
  const mins = Math.ceil(diffMs / 60_000)
  if (mins < 60) return mins <= 1 ? "in\u00A0<1m" : `in\u00A0${mins}m`
  const hours = Math.round(diffMs / 3_600_000)
  if (hours < 24) return `in\u00A0${hours}h`
  const days = Math.round(diffMs / 86_400_000)
  if (days <= 30) return `in\u00A0${days}d`
  return `on ${DATE_FMT.format(d)}`
}

export function formatInviteExpiry(
  expiresAt: string | null | undefined,
  nowMs?: number,
): string {
  if (!expiresAt) return "never expires"
  const label = formatExpiryTime(expiresAt, nowMs)
  return label === "expired" ? "expired" : `expires ${label}`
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
  if (mins < 1) return "Awake\u00A0<1m"
  if (mins < 60) return `Awake\u00A0${mins}m`
  const hours = Math.floor(mins / 60)
  if (hours < 24) return `Awake\u00A0${hours}h`
  const days = Math.floor(hours / 24)
  return `Awake\u00A0${days}d`
}

export function dateKey(iso: string | undefined): string {
  if (!iso) return ""
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ""
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`
}
