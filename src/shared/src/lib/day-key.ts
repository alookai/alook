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
const FIXED_OFFSET_MS_BY_TZ: Readonly<Record<string, number>> = {
  UTC: 0,
  "Etc/UTC": 0,
  "Etc/GMT": 0,
  "Etc/GMT+12": -12 * 3_600_000,
  "Pacific/Kiritimati": 14 * 3_600_000,
}

export function utcDayKey(now: Date | string | number): string {
  const d = now instanceof Date ? now : new Date(now)
  return d.toISOString().slice(0, 10)
}

export function utcDayKeyDaysAgo(now: Date | string | number, days: number): string {
  const ms = now instanceof Date ? now.getTime() : new Date(now).getTime()
  const d = new Date(ms)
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
  const fixedOffsetMs = FIXED_OFFSET_MS_BY_TZ[timeZone]
  if (fixedOffsetMs !== undefined && Number.isFinite(ms)) {
    return new Date(ms + fixedOffsetMs).toISOString().slice(0, 10)
  }
  const entry = getDayKeyFormatterEntry(timeZone)
  // Modern IANA timezone offsets (since 1970) change only on minute boundaries.
  const minuteBucket = Number.isFinite(ms) && ms >= 0 ? Math.floor(ms / 60_000) : Number.NaN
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
