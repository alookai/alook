import * as m from "#paraglide/messages"
import { getLocale } from "#paraglide/runtime"
import type { ScheduleEventItem, ScheduleOccurrenceItem } from "./schedule-types"

const dtfCache = new Map<string, Intl.DateTimeFormat>()

function getDtf(key: string, options: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  const locale = getLocale()
  const cacheKey = `${locale}:${key}`
  let fmt = dtfCache.get(cacheKey)
  if (!fmt) {
    fmt = new Intl.DateTimeFormat(locale, options)
    dtfCache.set(cacheKey, fmt)
  }
  return fmt
}

const DEFAULT_WEEK_STARTS_ON = 1
const ROLLING_WEEK_LEAD_DAYS = 2
const ROLLING_WEEK_LENGTH_DAYS = 7
const AGENDA_LEAD_DAYS = 2
const DEFAULT_BLOCK_MINUTES = 60
const MIN_BLOCK_MINUTES = 28
const STAGGER_MIN_GAP_MINUTES = 26
const MAX_VISIBLE_OVERLAP_COLUMNS = 2
export const CASCADE_STEP_PX = 12
export const MAX_CASCADE_DEPTH = 3
export const WEEK_HOUR_HEIGHT_PX = 60
export const WEEK_HOURS = Array.from({ length: 24 }, (_, hour) => hour)

export function startOfLocalDay(date: Date): Date {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate())
}

export function addLocalDays(date: Date, days: number): Date {
  const next = new Date(date.getFullYear(), date.getMonth(), date.getDate())
  next.setDate(next.getDate() + days)
  return next
}

export function startOfWeek(date: Date, weekStartsOn: 0 | 1 = DEFAULT_WEEK_STARTS_ON): Date {
  const dayStart = startOfLocalDay(date)
  const diff = (dayStart.getDay() - weekStartsOn + 7) % 7
  return addLocalDays(dayStart, -diff)
}

export function getWeekDays(anchorDate: Date): Date[] {
  const weekStart = addLocalDays(startOfLocalDay(anchorDate), -ROLLING_WEEK_LEAD_DAYS)
  return Array.from({ length: ROLLING_WEEK_LENGTH_DAYS }, (_, i) => addLocalDays(weekStart, i))
}

export function getWeekQueryRange(anchorDate: Date): {
  from: string
  to: string
} {
  const from = addLocalDays(startOfLocalDay(anchorDate), -ROLLING_WEEK_LEAD_DAYS)
  const to = addLocalDays(from, ROLLING_WEEK_LENGTH_DAYS)
  return {
    from: from.toISOString(),
    to: to.toISOString(),
  }
}

export function getAgendaRangeBounds(anchorDate: Date, horizonDays = 30): [Date, Date] {
  const anchor = startOfLocalDay(anchorDate)
  return [
    addLocalDays(anchor, -AGENDA_LEAD_DAYS),
    addLocalDays(anchor, Math.max(0, horizonDays - 1)),
  ]
}

export function getAgendaQueryRange(anchorDate: Date, horizonDays = 30): {
  from: string
  to: string
} {
  const anchor = startOfLocalDay(anchorDate)
  const from = addLocalDays(anchor, -AGENDA_LEAD_DAYS)
  const to = addLocalDays(anchor, horizonDays)
  return {
    from: from.toISOString(),
    to: to.toISOString(),
  }
}

export type ScheduleRangeJumpTarget = {
  kind: "next" | "last"
  iso: string
  targetDate: Date
  event: ScheduleEventItem
}

export function findOutsideRangeScheduleJump(
  events: readonly ScheduleEventItem[],
  now = new Date(),
): ScheduleRangeJumpTarget | null {
  if (events.length === 0) return null
  const nowMs = now.getTime()

  let earliestFuture: { ms: number; iso: string; event: ScheduleEventItem } | null = null
  let earliestNext: { ms: number; iso: string; event: ScheduleEventItem } | null = null
  for (const event of events) {
    const iso = event.recurrence.nextRunAt
    if (!iso) continue
    const ms = Date.parse(iso)
    if (!Number.isFinite(ms)) continue
    if (!earliestNext || ms < earliestNext.ms) {
      earliestNext = { ms, iso, event }
    }
    if (ms >= nowMs && (!earliestFuture || ms < earliestFuture.ms)) {
      earliestFuture = { ms, iso, event }
    }
  }
  const chosenNext = earliestFuture ?? earliestNext
  if (chosenNext) {
    return {
      kind: "next",
      iso: chosenNext.iso,
      targetDate: startOfLocalDay(new Date(chosenNext.ms)),
      event: chosenNext.event,
    }
  }

  let latestPast: { ms: number; iso: string; event: ScheduleEventItem } | null = null
  for (const event of events) {
    const iso = event.lastExecution?.scheduledAt ?? event.startAt
    if (!iso) continue
    const ms = Date.parse(iso)
    if (!Number.isFinite(ms)) continue
    if (!latestPast || ms > latestPast.ms) {
      latestPast = { ms, iso, event }
    }
  }
  if (!latestPast) return null
  return {
    kind: "last",
    iso: latestPast.iso,
    targetDate: startOfLocalDay(new Date(latestPast.ms)),
    event: latestPast.event,
  }
}

export function formatScheduleJumpTime(iso: string, now = new Date()): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ""
  const time = getDtf("time", { hour: "2-digit", minute: "2-digit", hour12: false }).format(date)
  const diffDays = Math.round(
    (startOfLocalDay(date).getTime() - startOfLocalDay(now).getTime()) / 86_400_000,
  )
  if (diffDays === 0) return m.community_schedule_date_today_time({ time })
  if (diffDays === 1) return m.community_schedule_date_tomorrow_time({ time })
  if (diffDays === -1) return m.community_schedule_date_yesterday_time({ time })
  const sameYear = date.getFullYear() === now.getFullYear()
  const dayLabel = (
    sameYear
      ? getDtf("md", { month: "short", day: "numeric" })
      : getDtf("mdy", { month: "short", day: "numeric", year: "numeric" })
  ).format(date)
  return `${dayLabel}, ${time}`
}

export function localDayKey(date: Date): string {
  const year = date.getFullYear()
  const month = String(date.getMonth() + 1).padStart(2, "0")
  const day = String(date.getDate()).padStart(2, "0")
  return `${year}-${month}-${day}`
}

export function isSameLocalDay(a: Date, b: Date): boolean {
  return (
    a.getFullYear() === b.getFullYear()
    && a.getMonth() === b.getMonth()
    && a.getDate() === b.getDate()
  )
}

export function formatWeekRangeLabel(days: readonly Date[]): string {
  if (days.length === 0) return ""
  const first = days[0]!
  const last = days[days.length - 1]!
  const sameYear = first.getFullYear() === last.getFullYear()
  const sameMonth = sameYear && first.getMonth() === last.getMonth()

  if (sameMonth) {
    const month = getDtf("mShort", { month: "short" }).format(first)
    return `${month} ${first.getDate()} – ${last.getDate()}, ${last.getFullYear()}`
  }
  if (sameYear) {
    const mdFmt = getDtf("md", { month: "short", day: "numeric" })
    return `${mdFmt.format(first)} – ${mdFmt.format(last)}, ${last.getFullYear()}`
  }
  const full = getDtf("mdy", { month: "short", day: "numeric", year: "numeric" })
  return `${full.format(first)} – ${full.format(last)}`
}

export function formatMonthHeadingParts(days: readonly Date[], anchorDate: Date): {
  month: string
  monthShort: string
  year: string
  rangeShort: string
} {
  const first = days[0] ?? anchorDate
  const last = days[days.length - 1] ?? anchorDate
  const sameYear = first.getFullYear() === last.getFullYear()
  const sameMonth = sameYear && first.getMonth() === last.getMonth()
  const month = getDtf("mLong", { month: "long" }).format(anchorDate)
  const monthShort = getDtf("mShort", { month: "short" }).format(anchorDate)
  const year = String(anchorDate.getFullYear())
  const mdFmt = getDtf("md", { month: "short", day: "numeric" })
  const rangeShort = sameMonth
    ? `${getDtf("mShort", { month: "short" }).format(first)} ${first.getDate()} – ${last.getDate()}`
    : `${mdFmt.format(first)} – ${mdFmt.format(last)}`
  return { month, monthShort, year, rangeShort }
}

export function formatWeekdayShort(date: Date): string {
  return getDtf("wdShort", { weekday: "short" }).format(date)
}

export function formatLocalTimeZoneShort(date = new Date()): string {
  try {
    const parts = new Intl.DateTimeFormat("en-US", { timeZoneName: "shortOffset" }).formatToParts(date)
    const offset = parts.find((part) => part.type === "timeZoneName")?.value
    if (offset) return offset.replace("GMT", "UTC")
  } catch {
    // Fall back to Local below.
  }
  return m.community_onboarding_machine_local_title()
}

export function formatLocalTimeZoneFull(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || m.community_onboarding_machine_local_title()
}

export function formatMobileDayHeading(date: Date, now: Date): string {
  const heading = formatAgendaDayLabel(date, now)
  return `${heading.primary} · ${heading.secondary}`
}

export function formatHourLabel(hour: number): string {
  return `${String(hour).padStart(2, "0")}:00`
}

function formatTimeShort(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ""
  return getDtf("time", { hour: "2-digit", minute: "2-digit", hour12: false }).format(date)
}

export function resolveOccurrenceAck(occurrence: ScheduleOccurrenceItem): {
  ackResult: string | null
  ackedAt: string | null
  isFromThisOccurrence: boolean
} {
  const { event } = occurrence
  if (occurrence.ackResult || occurrence.ackedAt) {
    return {
      ackResult: occurrence.ackResult ?? null,
      ackedAt: occurrence.ackedAt ?? null,
      isFromThisOccurrence: true,
    }
  }
  const last = event.lastExecution
  const matchesOccurrence = Boolean(
    last
    && (
      (last.scheduledAt && last.scheduledAt === occurrence.startAt)
      || (!event.recurrence.recurring && occurrence.runStatus === "completed")
    ),
  )
  if (matchesOccurrence && last) {
    return {
      ackResult: last.ackResult ?? null,
      ackedAt: last.ackedAt ?? null,
      isFromThisOccurrence: true,
    }
  }
  return { ackResult: null, ackedAt: null, isFromThisOccurrence: false }
}

export function resolveOccurrenceEndAt(occurrence: ScheduleOccurrenceItem): string | null {
  const runStatus = occurrence.runStatus ?? occurrence.event.lastExecution?.status ?? null
  if (runStatus !== "completed") return null
  const ack = resolveOccurrenceAck(occurrence)
  if (!ack.ackedAt) return null
  const startMs = Date.parse(occurrence.startAt)
  const endMs = Date.parse(ack.ackedAt)
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) return null
  return ack.ackedAt
}

function formatDateTimeShort(date: Date): string {
  return getDtf("mdTime", {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(date)
}

function formatTimeRange(startIso: string, endIso?: string | null): string {
  const startDate = new Date(startIso)
  if (Number.isNaN(startDate.getTime())) return ""
  const start = formatTimeShort(startIso)
  if (!start) return ""
  if (!endIso) return start
  const endDate = new Date(endIso)
  if (Number.isNaN(endDate.getTime()) || endDate.getTime() <= startDate.getTime()) return start
  if (!isSameLocalDay(startDate, endDate)) {
    return `${start} – ${formatDateTimeShort(endDate)}`
  }
  const end = formatTimeShort(endIso)
  if (!end || end === start) return start
  return `${start} – ${end}`
}

export function formatOccurrenceTime(occurrence: ScheduleOccurrenceItem): string {
  return formatTimeRange(occurrence.startAt, resolveOccurrenceEndAt(occurrence))
}

export function formatOccurrenceStartTime(occurrence: ScheduleOccurrenceItem): string {
  return formatTimeShort(occurrence.startAt)
}

export function formatAgendaDayLabel(date: Date, now: Date): {
  primary: string
  secondary: string
  isToday: boolean
} {
  const today = startOfLocalDay(now)
  const target = startOfLocalDay(date)
  const diffDays = Math.round((target.getTime() - today.getTime()) / 86_400_000)
  const secondary = getDtf("wdMd", {
    weekday: "short",
    month: "short",
    day: "numeric",
  }).format(target)

  if (diffDays === 0) return { primary: m.home_demo_today(), secondary, isToday: true }
  if (diffDays === 1) return { primary: m.community_schedule_date_tomorrow(), secondary, isToday: false }
  if (diffDays === -1) return { primary: m.common_time_yesterday(), secondary, isToday: false }
  return {
    primary: getDtf("mdy", { month: "short", day: "numeric", year: "numeric" }).format(target),
    secondary: getDtf("wdLong", { weekday: "long" }).format(target),
    isToday: false,
  }
}

function minutesFromDayStart(iso: string, dayDate: Date): number {
  const date = new Date(iso)
  const start = startOfLocalDay(dayDate)
  return (date.getTime() - start.getTime()) / 60_000
}

export type PositionedDayBlock = {
  item: ScheduleOccurrenceItem
  startMinutes: number
  endMinutes: number
  topPx: number
  heightPx: number
  column: number
  columnCount: number
  cascadeDepth: number
  zIndex: number
  hasOverflowRail: boolean
  /** True when a higher-layer cascaded band starts within 44m below this block's top, so row 1 should hold title + start time cleanly inside the exposed strip */
  compactHeader: boolean
}

export type PositionedOverflowGroup = {
  key: string
  startMinutes: number
  endMinutes: number
  topPx: number
  heightPx: number
  cascadeDepth: number
  zIndex: number
  items: ScheduleOccurrenceItem[]
  hiddenCount: number
}

export type DayOccurrenceLayout = {
  blocks: PositionedDayBlock[]
  overflows: PositionedOverflowGroup[]
}

export function layoutDayOccurrences(
  items: readonly ScheduleOccurrenceItem[],
  dayDate: Date,
  hourHeightPx = WEEK_HOUR_HEIGHT_PX,
): DayOccurrenceLayout {
  type Entry = {
    item: ScheduleOccurrenceItem
    startMinutes: number
    actualEndMinutes: number
    preferredEndMinutes: number
    endMinutes: number
  }

  const entries: Entry[] = items
    .map((item) => {
      const rawStart = minutesFromDayStart(item.startAt, dayDate)
      const startMinutes = Math.max(0, Math.min(24 * 60 - MIN_BLOCK_MINUTES, rawStart))
      const completedEndIso = resolveOccurrenceEndAt(item)
      const rawActualEnd = completedEndIso
        ? minutesFromDayStart(completedEndIso, dayDate)
        : startMinutes
      const actualEndMinutes = Math.max(startMinutes, Math.min(24 * 60, rawActualEnd))
      const preferredEndMinutes = Math.max(
        startMinutes + MIN_BLOCK_MINUTES,
        Math.min(24 * 60, Math.max(startMinutes + DEFAULT_BLOCK_MINUTES, actualEndMinutes)),
      )
      return {
        item,
        startMinutes,
        actualEndMinutes,
        preferredEndMinutes,
        endMinutes: preferredEndMinutes,
      }
    })
    .sort((a, b) => (
      a.startMinutes - b.startMinutes
      || (b.actualEndMinutes - b.startMinutes) - (a.actualEndMinutes - a.startMinutes)
      || b.preferredEndMinutes - a.preferredEndMinutes
      || a.item.occurrenceKey.localeCompare(b.item.occurrenceKey)
    ))

  // Smart visual clamping: if an occurrence's visual height was only inflated by
  // DEFAULT_BLOCK_MINUTES (its real duration ends before a later occurrence that starts
  // >= MIN_BLOCK_MINUTES later), cap its visual end at the neighbor's start so consecutive
  // non-overlapping slots (e.g. 09:30 and 10:00) stay full-width instead of squeezing.
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i]!
    if (entry.actualEndMinutes >= entry.preferredEndMinutes) continue
    for (let j = i + 1; j < entries.length; j += 1) {
      const next = entries[j]!
      if (next.startMinutes < entry.startMinutes + MIN_BLOCK_MINUTES) continue
      if (next.startMinutes >= entry.preferredEndMinutes) break
      if (entry.actualEndMinutes <= next.startMinutes) {
        entry.endMinutes = next.startMinutes
      }
      break
    }
  }

  const clusters: Entry[][] = []
  let currentCluster: Entry[] = []
  let clusterEnd = -1

  for (const entry of entries) {
    if (currentCluster.length === 0 || entry.startMinutes < clusterEnd) {
      currentCluster.push(entry)
      clusterEnd = Math.max(clusterEnd, entry.endMinutes)
    } else {
      clusters.push(currentCluster)
      currentCluster = [entry]
      clusterEnd = entry.endMinutes
    }
  }
  if (currentCluster.length > 0) clusters.push(currentCluster)

  const blocks: PositionedDayBlock[] = []
  const overflows: PositionedOverflowGroup[] = []
  const dayKey = localDayKey(dayDate)

  const COMPACT_HEADER_CLEARANCE_MINUTES = 44

  for (const cluster of clusters) {
    // Group events whose start times are within STAGGER_MIN_GAP_MINUTES into the same
    // simultaneous band (side-by-side or primary + overflow), while staggered overlaps
    // (>= STAGGER_MIN_GAP_MINUTES apart) cascade as readable layered cards.
    const bands: Entry[][] = []
    for (const entry of cluster) {
      const lastBand = bands[bands.length - 1]
      if (!lastBand || entry.startMinutes >= lastBand[0]!.startMinutes + STAGGER_MIN_GAP_MINUTES) {
        bands.push([entry])
      } else {
        lastBand.push(entry)
      }
    }

    const layerEnds: number[] = []
    const clusterBlocksStart = blocks.length
    for (let bandIndex = 0; bandIndex < bands.length; bandIndex += 1) {
      const band = bands[bandIndex]!
      const bandStart = band[0]!.startMinutes
      let highestActiveDepth = -1
      for (let d = 0; d < layerEnds.length; d += 1) {
        if ((layerEnds[d] ?? -1) > bandStart) highestActiveDepth = d
      }
      const cascadeDepth = highestActiveDepth + 1
      const zIndex = 20 + Math.min(bandIndex, 9)

      if (band.length > MAX_VISIBLE_OVERLAP_COLUMNS) {
        const primary = band[0]!
        const primaryHeightPx = Math.max(
          MIN_BLOCK_MINUTES,
          ((primary.endMinutes - primary.startMinutes) / 60) * hourHeightPx,
        )
        const overflowEndMinutes = Math.min(
          primary.endMinutes,
          Math.max(bandStart + MIN_BLOCK_MINUTES, bandStart + DEFAULT_BLOCK_MINUTES),
        )
        const overflowHeightPx = Math.max(
          MIN_BLOCK_MINUTES,
          ((overflowEndMinutes - bandStart) / 60) * hourHeightPx,
        )
        layerEnds[cascadeDepth] = Math.max(
          layerEnds[cascadeDepth] ?? -1,
          primary.endMinutes,
          overflowEndMinutes,
        )

        blocks.push({
          item: primary.item,
          startMinutes: primary.startMinutes,
          endMinutes: primary.endMinutes,
          topPx: (primary.startMinutes / 60) * hourHeightPx,
          heightPx: primaryHeightPx,
          column: 0,
          columnCount: 1,
          cascadeDepth,
          zIndex,
          hasOverflowRail: true,
          compactHeader: false,
        })
        overflows.push({
          key: `${dayKey}:${Math.round(bandStart)}:${primary.item.occurrenceKey}`,
          startMinutes: bandStart,
          endMinutes: overflowEndMinutes,
          topPx: (bandStart / 60) * hourHeightPx,
          heightPx: overflowHeightPx,
          cascadeDepth,
          zIndex,
          items: band.map((entry) => entry.item),
          hiddenCount: band.length - 1,
        })
      } else {
        const bandMaxEnd = Math.max(...band.map((entry) => entry.endMinutes))
        layerEnds[cascadeDepth] = Math.max(layerEnds[cascadeDepth] ?? -1, bandMaxEnd)
        const columnCount = band.length
        for (let col = 0; col < band.length; col += 1) {
          const entry = band[col]!
          blocks.push({
            item: entry.item,
            startMinutes: entry.startMinutes,
            endMinutes: entry.endMinutes,
            topPx: (entry.startMinutes / 60) * hourHeightPx,
            heightPx: Math.max(
              MIN_BLOCK_MINUTES,
              ((entry.endMinutes - entry.startMinutes) / 60) * hourHeightPx,
            ),
            column: col,
            columnCount,
            cascadeDepth,
            zIndex,
            hasOverflowRail: false,
            compactHeader: false,
          })
        }
      }
    }

    for (let i = clusterBlocksStart; i < blocks.length; i += 1) {
      const lower = blocks[i]!
      for (let j = i + 1; j < blocks.length; j += 1) {
        const upper = blocks[j]!
        if (upper.cascadeDepth <= lower.cascadeDepth) continue
        if (upper.startMinutes >= lower.endMinutes) continue
        if (upper.startMinutes - lower.startMinutes < COMPACT_HEADER_CLEARANCE_MINUTES) {
          lower.compactHeader = true
          break
        }
      }
    }
  }

  return { blocks, overflows }
}

export function groupOccurrencesByDay(
  items: readonly ScheduleOccurrenceItem[],
): Array<{ dayKey: string; date: Date; items: ScheduleOccurrenceItem[] }> {
  const sorted = [...items].sort(
    (a, b) => new Date(a.startAt).getTime() - new Date(b.startAt).getTime(),
  )
  const map = new Map<string, { dayKey: string; date: Date; items: ScheduleOccurrenceItem[] }>()
  for (const item of sorted) {
    const d = new Date(item.startAt)
    if (Number.isNaN(d.getTime())) continue
    const key = localDayKey(d)
    let group = map.get(key)
    if (!group) {
      group = { dayKey: key, date: startOfLocalDay(d), items: [] }
      map.set(key, group)
    }
    group.items.push(item)
  }
  return Array.from(map.values())
}
