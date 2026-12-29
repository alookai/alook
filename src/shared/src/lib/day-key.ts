/**
 * The single source of truth for the calendar-day key used by the bot activity
 * heatmap. Both rollup upserts (handled and sent, written from different code
 * paths) MUST derive "today" through this one helper: if they diverged on the
 * day boundary (e.g. UTC vs local time), the same calendar day's handled and
 * sent counts would land in different `(botId, day)` rows and the two series
 * would misalign, mis-coloring the single-cell total the UI renders.
 *
 * UTC `YYYY-MM-DD`. Accepts a `Date` or an ISO string (or ms epoch) so callers
 * can pass whatever "now" they already hold.
 */
const DAY_KEY_RE = /^(\d{4})-(\d{2})-(\d{2})$/
const ETERNAL_FIXED_OFFSET_MS_BY_TZ = new Map<string, number>([
  ["UTC", 0],
  ["Etc/UTC", 0],
  ["Etc/GMT", 0],
  ["Etc/GMT+12", -12 * 3_600_000],
  ["Etc/GMT-14", 14 * 3_600_000],
])
// Pacific/Kiritimati shifted to fixed UTC+14 on 1995-01-01, and all IANA
// timezone offsets since 1995 fall on whole-minute boundaries (excluding
// historical sub-minute offsets such as Africa/Monrovia in 1970-1972).
const MODERN_TZ_FAST_PATH_MIN_MS = Date.UTC(1995, 0, 1)

export function utcDayKey(now: Date | string | number): string {
  const d = now instanceof Date ? now : new Date(now)
  return d.toISOString().slice(0, 10)
}

export function utcDayKeyDaysAgo(now: Date | string | number, days: number): string {
  const d = now instanceof Date ? new Date(now.getTime()) : new Date(now)
  d.setUTCDate(d.getUTCDate() - days)
  return d.toISOString().slice(0, 10)
}

export function calendarDayKeyDaysAgo(day: string, days: number): string {
  const match = DAY_KEY_RE.exec(day)
  if (!match) throw new RangeError("invalid calendar day key")
  const year = Number(match[1])
  const month = Number(match[2])
  const date = Number(match[3])
  const parsed = new Date(Date.UTC(year, month - 1, date))
  if (
    parsed.getUTCFullYear() !== year
    || parsed.getUTCMonth() !== month - 1
    || parsed.getUTCDate() !== date
  ) {
    throw new RangeError("invalid calendar day key")
  }
  parsed.setUTCDate(parsed.getUTCDate() - days)
  return parsed.toISOString().slice(0, 10)
}

const MAX_CACHED_DAY_KEY_FORMATTERS = 64

interface CachedDayKeyFormatter {
  formatter: Intl.DateTimeFormat
  lastMinuteBucket: number
  lastDayKey: string
}

const dayKeyFormatters = new Map<string, CachedDayKeyFormatter>()

function getDayKeyFormatterEntry(timeZone: string): CachedDayKeyFormatter {
  const cached = dayKeyFormatters.get(timeZone)
  if (cached) {
    dayKeyFormatters.delete(timeZone)
    dayKeyFormatters.set(timeZone, cached)
    return cached
  }
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  })
  if (dayKeyFormatters.size >= MAX_CACHED_DAY_KEY_FORMATTERS) {
    const oldest = dayKeyFormatters.keys().next().value
    if (oldest !== undefined) dayKeyFormatters.delete(oldest)
  }
  const entry: CachedDayKeyFormatter = {
    formatter,
    lastMinuteBucket: Number.NaN,
    lastDayKey: "",
  }
  dayKeyFormatters.set(timeZone, entry)
  return entry
}

export function dayKeyInTimeZone(now: Date | string | number, timeZone: string): string {
  const date = now instanceof Date ? now : new Date(now)
  const ms = date.getTime()
  if (Number.isFinite(ms)) {
    const eternalOffsetMs = ETERNAL_FIXED_OFFSET_MS_BY_TZ.get(timeZone)
    if (eternalOffsetMs !== undefined) {
      return new Date(ms + eternalOffsetMs).toISOString().slice(0, 10)
    }
    if (timeZone === "Pacific/Kiritimati" && ms >= MODERN_TZ_FAST_PATH_MIN_MS) {
      return new Date(ms + 14 * 3_600_000).toISOString().slice(0, 10)
    }
  }
  const entry = getDayKeyFormatterEntry(timeZone)
  const minuteBucket = Number.isFinite(ms) && ms >= MODERN_TZ_FAST_PATH_MIN_MS
    ? Math.floor(ms / 60_000)
    : Number.NaN
  if (minuteBucket === entry.lastMinuteBucket) {
    return entry.lastDayKey
  }
  const formatted = formatDayKeyWithFormatter(entry.formatter, date)
  if (!Number.isNaN(minuteBucket)) {
    entry.lastMinuteBucket = minuteBucket
    entry.lastDayKey = formatted
  }
  return formatted
}

function formatDayKeyWithFormatter(formatter: Intl.DateTimeFormat, date: Date): string {
  const parts = formatter.formatToParts(date)
  let year = ""
  let month = ""
  let day = ""
  for (const part of parts) {
    if (part.type === "year") year = part.value
    else if (part.type === "month") month = part.value
    else if (part.type === "day") day = part.value
  }
  if (!year || !month || !day) throw new RangeError("unable to format calendar day key")
  return `${year}-${month}-${day}`
}
