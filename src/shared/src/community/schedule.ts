import { z } from "zod"
import { formatCanonicalMessageRef, formatRef, parseRef } from "./cli-contract"

export const SCHEDULE_TITLE_MAX_LENGTH = 160
export const SCHEDULE_DESCRIPTION_MAX_LENGTH = 4000
export const SCHEDULE_ACK_RESULT_MAX_BYTES = 1024
export const SCHEDULE_DEFAULT_DURATION_MINUTES = 30

export function utf8ByteLength(value: string): number {
  return new TextEncoder().encode(value).byteLength
}
export const SCHEDULE_MIN_DURATION_MINUTES = 5
export const SCHEDULE_MAX_DURATION_MINUTES = 1440
export const SCHEDULE_MAX_RANGE_MS = 62 * 24 * 60 * 60 * 1000
export const SCHEDULE_MAX_OCCURRENCES_PER_EVENT = 200
export const SCHEDULE_MAX_EVENTS_PER_OWNER = 200

export const ScheduleRecurrenceFreqSchema = z.enum(["hourly", "daily", "weekly", "monthly"])
export type ScheduleRecurrenceFreq = z.infer<typeof ScheduleRecurrenceFreqSchema>

export const ScheduleRecurrenceSchema = z.strictObject({
  freq: ScheduleRecurrenceFreqSchema,
  interval: z.number().int().min(1).max(365),
  byWeekday: z.array(z.number().int().min(0).max(6)).min(1).max(7).optional(),
  untilAt: z.iso.datetime({ offset: true }).nullable().optional(),
  count: z.number().int().min(1).max(1000).nullable().optional(),
}).superRefine((value, ctx) => {
  if (value.byWeekday !== undefined && value.freq !== "weekly") {
    ctx.addIssue({
      code: "custom",
      path: ["byWeekday"],
      message: "byWeekday is only supported for weekly recurrence",
    })
  }
})
export type ScheduleRecurrence = z.infer<typeof ScheduleRecurrenceSchema>

export const ScheduleRunStatusSchema = z.enum([
  "pending",
  "dispatched",
  "completed",
  "blocked_access",
])
export type ScheduleRunStatus = z.infer<typeof ScheduleRunStatusSchema>

export const ScheduleOccurrenceStatusSchema = z.enum([
  "scheduled",
  "pending",
  "dispatched",
  "completed",
  "blocked_access",
])
export type ScheduleOccurrenceStatus = z.infer<typeof ScheduleOccurrenceStatusSchema>

export const ScheduleSourceMessageStatusSchema = z.enum([
  "accessible",
  "inaccessible",
  "deleted",
])
export type ScheduleSourceMessageStatus = z.infer<typeof ScheduleSourceMessageStatusSchema>

export const ScheduleActorSummarySchema = z.strictObject({
  id: z.string().min(1),
  handle: z.string().min(1),
  name: z.string().min(1),
  avatarVersion: z.number().int().nonnegative(),
  isBot: z.boolean(),
})
export type ScheduleActorSummary = z.infer<typeof ScheduleActorSummarySchema>

export const ScheduleLastExecutionSchema = z.strictObject({
  scheduledAt: z.iso.datetime(),
  status: ScheduleRunStatusSchema,
  lastError: z.string().nullable(),
  ackedAt: z.iso.datetime().nullable(),
  ackResult: z.string().nullable().optional(),
  updatedAt: z.iso.datetime(),
})
export type ScheduleLastExecution = z.infer<typeof ScheduleLastExecutionSchema>

export const ScheduleSourceMessageSchema = z.strictObject({
  id: z.string().min(1),
  accessible: z.boolean(),
  status: ScheduleSourceMessageStatusSchema,
  ref: z.string().nullable(),
  channelRef: z.string().nullable(),
  channelId: z.string().min(1).nullable().optional(),
  serverId: z.string().min(1).nullable().optional(),
  seq: z.number().int().positive().nullable(),
  preview: z.string().nullable(),
})
export type ScheduleSourceMessage = z.infer<typeof ScheduleSourceMessageSchema>

export const ScheduleEventSchema = z.strictObject({
  id: z.string().min(1),
  title: z.string().min(1),
  description: z.string(),
  createdBy: ScheduleActorSummarySchema,
  startAt: z.iso.datetime(),
  durationMinutes: z.number().int().min(SCHEDULE_MIN_DURATION_MINUTES).max(SCHEDULE_MAX_DURATION_MINUTES),
  timeZone: z.string().min(1),
  recurrence: ScheduleRecurrenceSchema.nullable(),
  nextRunAt: z.iso.datetime().nullable(),
  sourceMessage: ScheduleSourceMessageSchema,
  lastExecution: ScheduleLastExecutionSchema.nullable(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
})
export type ScheduleEvent = z.infer<typeof ScheduleEventSchema>

export const ScheduleOccurrenceSchema = z.strictObject({
  eventId: z.string().min(1),
  occurrenceKey: z.string().min(1),
  startAt: z.iso.datetime(),
  endAt: z.iso.datetime(),
  runStatus: ScheduleOccurrenceStatusSchema,
  ackedAt: z.iso.datetime().nullable().optional(),
  ackResult: z.string().nullable().optional(),
})
export type ScheduleOccurrence = z.infer<typeof ScheduleOccurrenceSchema>

export const ScheduleListResponseSchema = z.strictObject({
  events: z.array(ScheduleEventSchema),
  occurrences: z.array(ScheduleOccurrenceSchema),
  creators: z.array(ScheduleActorSummarySchema),
})
export type ScheduleListResponse = z.infer<typeof ScheduleListResponseSchema>

export const ScheduleCreateRequestSchema = z.strictObject({
  title: z.string().trim().min(1).max(SCHEDULE_TITLE_MAX_LENGTH),
  description: z.string().max(SCHEDULE_DESCRIPTION_MAX_LENGTH).optional(),
  startAt: z.iso.datetime({ offset: true }),
  durationMinutes: z.number().int().min(SCHEDULE_MIN_DURATION_MINUTES).max(SCHEDULE_MAX_DURATION_MINUTES).optional(),
  timeZone: z.string().trim().min(1).max(128),
  recurrence: ScheduleRecurrenceSchema.nullable().optional(),
  sourceMessageRef: z.string().trim().min(1).max(512),
})
export type ScheduleCreateRequest = z.infer<typeof ScheduleCreateRequestSchema>

export const ScheduleAckResultSchema = z
  .string()
  .trim()
  .min(1, "ackResult must not be empty")
  .refine(
    (value) => utf8ByteLength(value) <= SCHEDULE_ACK_RESULT_MAX_BYTES,
    `ackResult must be at most ${SCHEDULE_ACK_RESULT_MAX_BYTES} UTF-8 bytes`,
  )

export const ScheduleUpdateRequestSchema = z.strictObject({
  title: z.string().trim().min(1).max(SCHEDULE_TITLE_MAX_LENGTH).optional(),
  description: z.string().max(SCHEDULE_DESCRIPTION_MAX_LENGTH).optional(),
  startAt: z.iso.datetime({ offset: true }).optional(),
  durationMinutes: z.number().int().min(SCHEDULE_MIN_DURATION_MINUTES).max(SCHEDULE_MAX_DURATION_MINUTES).optional(),
  timeZone: z.string().trim().min(1).max(128).optional(),
  recurrence: ScheduleRecurrenceSchema.nullable().optional(),
  sourceMessageRef: z.string().trim().min(1).max(512).optional(),
  ack: z.literal(true).optional(),
  ackResult: ScheduleAckResultSchema.optional(),
}).superRefine((value, ctx) => {
  if (value.ackResult !== undefined && value.ack !== true) {
    ctx.addIssue({
      code: "custom",
      path: ["ackResult"],
      message: "ackResult requires ack: true",
    })
  }
})
export type ScheduleUpdateRequest = z.infer<typeof ScheduleUpdateRequestSchema>

export function normalizeRecurrence(recurrence: ScheduleRecurrence | null | undefined): ScheduleRecurrence | null {
  if (!recurrence) return null
  const byWeekday = recurrence.freq === "weekly" && recurrence.byWeekday
    ? [...new Set(recurrence.byWeekday)].sort((a, b) => a - b)
    : undefined
  const untilAt = recurrence.untilAt ? new Date(recurrence.untilAt).toISOString() : null
  const count = recurrence.count ?? null
  return {
    freq: recurrence.freq,
    interval: recurrence.interval,
    ...(byWeekday ? { byWeekday } : {}),
    ...(untilAt !== null ? { untilAt } : {}),
    ...(count !== null ? { count } : {}),
  }
}

export function isValidIanaTimeZone(timeZone: string): boolean {
  if (!timeZone || typeof timeZone !== "string") return false
  try {
    new Intl.DateTimeFormat("en-US", { timeZone }).format(0)
    return true
  } catch {
    return false
  }
}

const WEEKDAY_MAP: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
}

const formatterCache = new Map<string, Intl.DateTimeFormat>()

const TZ_OFFSET_BUCKET_MS = 7 * 86_400_000
const TZ_OFFSET_DAY_MS = 86_400_000
const TZ_OFFSET_BUCKET_MARGIN_MS = 4 * 3_600_000
const tzBucketOffsetCache = new Map<string, Map<number, number>>()
const tzDayOffsetCache = new Map<string, Map<number, number>>()

function isUtcTimeZone(timeZone: string): boolean {
  return timeZone === "UTC" || timeZone === "Etc/UTC" || timeZone === "GMT" || timeZone === "Etc/GMT"
}

function getTimeZoneFormatter(timeZone: string): Intl.DateTimeFormat {
  let formatter = formatterCache.get(timeZone)
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
      weekday: "short",
    })
    if (formatterCache.size > 64) {
      formatterCache.clear()
      tzBucketOffsetCache.clear()
      tzDayOffsetCache.clear()
    }
    formatterCache.set(timeZone, formatter)
  }
  return formatter
}

export interface ZonedDateTimeParts {
  year: number
  month: number
  day: number
  hour: number
  minute: number
  second: number
  weekday: number
}

function utcDateParts(ms: number): ZonedDateTimeParts {
  const date = new Date(ms)
  return {
    year: date.getUTCFullYear(),
    month: date.getUTCMonth() + 1,
    day: date.getUTCDate(),
    hour: date.getUTCHours(),
    minute: date.getUTCMinutes(),
    second: date.getUTCSeconds(),
    weekday: date.getUTCDay(),
  }
}

function getZonedPartsUncached(utcMs: number, timeZone: string): ZonedDateTimeParts {
  const parts = getTimeZoneFormatter(timeZone).formatToParts(new Date(utcMs))
  let year = 1970
  let month = 1
  let day = 1
  let hour = 0
  let minute = 0
  let second = 0
  let weekday = 0
  for (const part of parts) {
    switch (part.type) {
      case "year": year = Number(part.value); break
      case "month": month = Number(part.value); break
      case "day": day = Number(part.value); break
      case "hour": hour = Number(part.value) % 24; break
      case "minute": minute = Number(part.value); break
      case "second": second = Number(part.value); break
      case "weekday": weekday = WEEKDAY_MAP[part.value] ?? 0; break
    }
  }
  return { year, month, day, hour, minute, second, weekday }
}

function getCachedOffsetMs(
  cache: Map<string, Map<number, number>>,
  timeZone: string,
  bucket: number,
  bucketMs: number,
): number {
  let zoneMap = cache.get(timeZone)
  if (!zoneMap) {
    if (cache.size > 64) cache.clear()
    zoneMap = new Map()
    cache.set(timeZone, zoneMap)
  }
  let offset = zoneMap.get(bucket)
  if (offset === undefined) {
    if (zoneMap.size > 256) zoneMap.clear()
    const boundaryUtcMs = bucket * bucketMs
    offset = partsToUtcWallMs(getZonedPartsUncached(boundaryUtcMs, timeZone)) - boundaryUtcMs
    zoneMap.set(bucket, offset)
  }
  return offset
}

function getStableBucketOffsetMs(
  cache: Map<string, Map<number, number>>,
  timeZone: string,
  utcMs: number,
  bucketMs: number,
  marginMs = 0,
): number | null {
  const bucket = Math.floor(utcMs / bucketMs)
  const offset = getCachedOffsetMs(cache, timeZone, bucket, bucketMs)
  if (offset !== getCachedOffsetMs(cache, timeZone, bucket + 1, bucketMs)) return null
  if (marginMs > 0) {
    const start = bucket * bucketMs
    if (utcMs < start + marginMs && getCachedOffsetMs(cache, timeZone, bucket - 1, bucketMs) !== offset) return null
    if (utcMs > start + bucketMs - marginMs && getCachedOffsetMs(cache, timeZone, bucket + 2, bucketMs) !== offset) return null
  }
  return offset
}

export function getZonedParts(utcMs: number, timeZone: string): ZonedDateTimeParts {
  if (isUtcTimeZone(timeZone)) return utcDateParts(utcMs)
  const offset = getStableBucketOffsetMs(tzBucketOffsetCache, timeZone, utcMs, TZ_OFFSET_BUCKET_MS)
    ?? getStableBucketOffsetMs(tzDayOffsetCache, timeZone, utcMs, TZ_OFFSET_DAY_MS)
  return offset !== null ? utcDateParts(utcMs + offset) : getZonedPartsUncached(utcMs, timeZone)
}

function zonedWallMsToUtcMsFast(desiredWallMs: number, timeZone: string): number {
  if (isUtcTimeZone(timeZone)) return desiredWallMs
  const baseOffset = getCachedOffsetMs(
    tzBucketOffsetCache,
    timeZone,
    Math.floor(desiredWallMs / TZ_OFFSET_BUCKET_MS),
    TZ_OFFSET_BUCKET_MS,
  )
  const approxUtcMs = desiredWallMs - baseOffset
  const stable = getStableBucketOffsetMs(tzBucketOffsetCache, timeZone, approxUtcMs, TZ_OFFSET_BUCKET_MS, TZ_OFFSET_BUCKET_MARGIN_MS)
    ?? getStableBucketOffsetMs(tzDayOffsetCache, timeZone, approxUtcMs, TZ_OFFSET_DAY_MS, TZ_OFFSET_BUCKET_MARGIN_MS)
  return stable !== null ? desiredWallMs - stable : zonedWallMsToUtcMsExact(desiredWallMs, timeZone, baseOffset)
}

function zonedWallMsToUtcMsExact(desiredWallMs: number, timeZone: string, initialOffsetMs = 0): number {
  let guess = desiredWallMs - initialOffsetMs
  let matched = false
  for (let i = 0; i < 4; i++) {
    const diff = desiredWallMs - partsToUtcWallMs(getZonedParts(guess, timeZone))
    if (diff === 0) { matched = true; break }
    guess += diff
  }
  if (!matched && partsToUtcWallMs(getZonedParts(guess, timeZone)) !== desiredWallMs) {
    const earlier = guess - 3_600_000
    const earlierOffset = partsToUtcWallMs(getZonedParts(earlier, timeZone)) - earlier
    return desiredWallMs - earlierOffset
  }
  for (const shiftMs of [3_600_000, 1_800_000]) {
    const earlier = guess - shiftMs
    if (partsToUtcWallMs(getZonedParts(earlier, timeZone)) === desiredWallMs) return earlier
  }
  return guess
}

function partsToUtcWallMs(parts: Pick<ZonedDateTimeParts, "year" | "month" | "day" | "hour" | "minute" | "second">): number {
  return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second, 0)
}

export function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate()
}

export function addUtcDays(year: number, month: number, day: number, deltaDays: number): { year: number; month: number; day: number } {
  const date = new Date(Date.UTC(year, month - 1, day + deltaDays))
  return {
    year: date.getUTCFullYear(),
    month: date.getUTCMonth() + 1,
    day: date.getUTCDate(),
  }
}

export function utcDaySerial(year: number, month: number, day: number): number {
  return Math.floor(Date.UTC(year, month - 1, day) / 86_400_000)
}

export function zonedDateTimeToUtcMs(
  wall: Pick<ZonedDateTimeParts, "year" | "month" | "day" | "hour" | "minute" | "second">,
  timeZone: string,
): number {
  return zonedWallMsToUtcMsFast(partsToUtcWallMs(wall), timeZone)
}

export interface ScheduleSpec {
  startAtMs: number
  timeZone: string
  recurrence: ScheduleRecurrence | null
}

function effectiveWeekdays(recurrence: ScheduleRecurrence, anchorWeekday: number): number[] {
  if (recurrence.byWeekday && recurrence.byWeekday.length > 0) {
    return [...new Set(recurrence.byWeekday)].sort((a, b) => a - b)
  }
  return [anchorWeekday]
}

function untilLimitMs(recurrence: ScheduleRecurrence | null): number | null {
  if (!recurrence?.untilAt) return null
  const ms = Date.parse(recurrence.untilAt)
  return Number.isFinite(ms) ? ms : null
}

export function computeFirstOccurrenceMs(spec: ScheduleSpec): number | null {
  const recurrence = normalizeRecurrence(spec.recurrence)
  if (!recurrence) return spec.startAtMs

  const untilMs = untilLimitMs(recurrence)
  if (recurrence.freq !== "weekly" || !recurrence.byWeekday || recurrence.byWeekday.length === 0) {
    if (untilMs !== null && spec.startAtMs > untilMs) return null
    return spec.startAtMs
  }

  const anchor = getZonedParts(spec.startAtMs, spec.timeZone)
  const weekdays = effectiveWeekdays(recurrence, anchor.weekday)
  const sameWeekDay = weekdays.find((d) => d >= anchor.weekday)
  let candidateMs: number

  if (sameWeekDay !== undefined) {
    const delta = sameWeekDay - anchor.weekday
    const targetDate = addUtcDays(anchor.year, anchor.month, anchor.day, delta)
    candidateMs = delta === 0
      ? spec.startAtMs
      : zonedDateTimeToUtcMs({ ...targetDate, hour: anchor.hour, minute: anchor.minute, second: anchor.second }, spec.timeZone)
  } else {
    const delta = -anchor.weekday + recurrence.interval * 7 + weekdays[0]!
    const targetDate = addUtcDays(anchor.year, anchor.month, anchor.day, delta)
    candidateMs = zonedDateTimeToUtcMs({ ...targetDate, hour: anchor.hour, minute: anchor.minute, second: anchor.second }, spec.timeZone)
  }

  if (untilMs !== null && candidateMs > untilMs) return null
  return candidateMs
}

export function computeNextOccurrenceAfter(
  spec: ScheduleSpec,
  currentOccurrenceMs: number,
  occurrenceCountAfterCurrent: number,
): number | null {
  const recurrence = normalizeRecurrence(spec.recurrence)
  if (!recurrence) return null
  if (recurrence.count != null && occurrenceCountAfterCurrent >= recurrence.count) return null

  const untilMs = untilLimitMs(recurrence)
  let nextMs: number

  if (recurrence.freq === "hourly") {
    nextMs = currentOccurrenceMs + recurrence.interval * 3_600_000
  } else if (recurrence.freq === "daily") {
    const anchor = getZonedParts(spec.startAtMs, spec.timeZone)
    const current = getZonedParts(currentOccurrenceMs, spec.timeZone)
    const targetDate = addUtcDays(current.year, current.month, current.day, recurrence.interval)
    nextMs = zonedDateTimeToUtcMs(
      { ...targetDate, hour: anchor.hour, minute: anchor.minute, second: anchor.second },
      spec.timeZone,
    )
    if (nextMs <= currentOccurrenceMs) {
      const fallback = addUtcDays(targetDate.year, targetDate.month, targetDate.day, recurrence.interval)
      nextMs = zonedDateTimeToUtcMs(
        { ...fallback, hour: anchor.hour, minute: anchor.minute, second: anchor.second },
        spec.timeZone,
      )
    }
  } else if (recurrence.freq === "weekly") {
    const anchor = getZonedParts(spec.startAtMs, spec.timeZone)
    const current = getZonedParts(currentOccurrenceMs, spec.timeZone)
    const weekdays = effectiveWeekdays(recurrence, anchor.weekday)
    const laterInWeek = weekdays.find((d) => d > current.weekday)
    const deltaDays = laterInWeek !== undefined
      ? laterInWeek - current.weekday
      : -current.weekday + recurrence.interval * 7 + weekdays[0]!
    const targetDate = addUtcDays(current.year, current.month, current.day, deltaDays)
    nextMs = zonedDateTimeToUtcMs(
      { ...targetDate, hour: anchor.hour, minute: anchor.minute, second: anchor.second },
      spec.timeZone,
    )
  } else {
    const anchor = getZonedParts(spec.startAtMs, spec.timeZone)
    const current = getZonedParts(currentOccurrenceMs, spec.timeZone)
    const anchorMonths = anchor.year * 12 + (anchor.month - 1)
    const currentMonths = current.year * 12 + (current.month - 1)
    const stepsCompleted = Math.max(0, Math.floor((currentMonths - anchorMonths) / recurrence.interval))
    const nextTotalMonths = anchorMonths + (stepsCompleted + 1) * recurrence.interval
    const targetYear = Math.floor(nextTotalMonths / 12)
    const targetMonth = (nextTotalMonths % 12) + 1
    const targetDay = Math.min(anchor.day, daysInMonth(targetYear, targetMonth))
    nextMs = zonedDateTimeToUtcMs(
      { year: targetYear, month: targetMonth, day: targetDay, hour: anchor.hour, minute: anchor.minute, second: anchor.second },
      spec.timeZone,
    )
  }

  if (untilMs !== null && nextMs > untilMs) return null
  return nextMs
}

export function advanceNextRunAfterFire(
  spec: ScheduleSpec,
  firedAtMs: number,
  occurrenceCountAfterFire: number,
  nowMs: number,
): { nextRunAtMs: number | null; occurrenceCount: number } {
  const recurrence = normalizeRecurrence(spec.recurrence)
  if (!recurrence) {
    return { nextRunAtMs: null, occurrenceCount: occurrenceCountAfterFire }
  }

  let count = occurrenceCountAfterFire
  let next = computeNextOccurrenceAfter(spec, firedAtMs, count)
  if (next === null) return { nextRunAtMs: null, occurrenceCount: count }

  if (next <= nowMs) {
    const fast = fastForwardToOrAfter(spec, next, count, nowMs + 1)
    next = fast.occurrenceMs
    count = fast.priorCount
  }

  return { nextRunAtMs: next, occurrenceCount: count }
}

function fastForwardToOrAfter(
  spec: ScheduleSpec,
  firstCandidateMs: number,
  priorCountAtFirst: number,
  targetMs: number,
): { occurrenceMs: number | null; priorCount: number } {
  const recurrence = normalizeRecurrence(spec.recurrence)
  if (!recurrence) return { occurrenceMs: firstCandidateMs >= targetMs ? firstCandidateMs : null, priorCount: priorCountAtFirst }

  let current = firstCandidateMs
  let priorCount = priorCountAtFirst

  if (current < targetMs) {
    const anchor = getZonedParts(spec.startAtMs, spec.timeZone)
    if (recurrence.freq === "hourly") {
      const stepMs = recurrence.interval * 3_600_000
      const skip = Math.max(0, Math.floor((targetMs - current) / stepMs))
      if (skip > 0) {
        if (recurrence.count != null && priorCount + skip >= recurrence.count) {
          return { occurrenceMs: null, priorCount: recurrence.count }
        }
        current += skip * stepMs
        priorCount += skip
      }
    } else if (recurrence.freq === "daily") {
      const curParts = getZonedParts(current, spec.timeZone)
      const targetParts = getZonedParts(targetMs, spec.timeZone)
      const dayDelta = utcDaySerial(targetParts.year, targetParts.month, targetParts.day)
        - utcDaySerial(curParts.year, curParts.month, curParts.day)
      const skip = Math.max(0, Math.floor(dayDelta / recurrence.interval) - 1)
      if (skip > 0) {
        if (recurrence.count != null && priorCount + skip >= recurrence.count) {
          return { occurrenceMs: null, priorCount: recurrence.count }
        }
        const jumpedDate = addUtcDays(curParts.year, curParts.month, curParts.day, skip * recurrence.interval)
        current = zonedDateTimeToUtcMs(
          { ...jumpedDate, hour: anchor.hour, minute: anchor.minute, second: anchor.second },
          spec.timeZone,
        )
        priorCount += skip
      }
    } else if (recurrence.freq === "weekly") {
      const curParts = getZonedParts(current, spec.timeZone)
      const targetParts = getZonedParts(targetMs, spec.timeZone)
      const weekdays = effectiveWeekdays(recurrence, anchor.weekday)
      const curWeekStartSerial = utcDaySerial(curParts.year, curParts.month, curParts.day) - curParts.weekday
      const targetWeekStartSerial = utcDaySerial(targetParts.year, targetParts.month, targetParts.day) - targetParts.weekday
      const weekStepDays = recurrence.interval * 7
      const fullBlocks = Math.max(0, Math.floor((targetWeekStartSerial - curWeekStartSerial) / weekStepDays) - 1)
      if (fullBlocks > 0) {
        const skippedOccurrences = fullBlocks * weekdays.length
        if (recurrence.count != null && priorCount + skippedOccurrences >= recurrence.count) {
          return { occurrenceMs: null, priorCount: recurrence.count }
        }
        const jumpedDate = addUtcDays(curParts.year, curParts.month, curParts.day, fullBlocks * weekStepDays)
        current = zonedDateTimeToUtcMs(
          { ...jumpedDate, hour: anchor.hour, minute: anchor.minute, second: anchor.second },
          spec.timeZone,
        )
        priorCount += skippedOccurrences
      }
    } else if (recurrence.freq === "monthly") {
      const curParts = getZonedParts(current, spec.timeZone)
      const targetParts = getZonedParts(targetMs, spec.timeZone)
      const curMonths = curParts.year * 12 + (curParts.month - 1)
      const targetMonths = targetParts.year * 12 + (targetParts.month - 1)
      const skip = Math.max(0, Math.floor((targetMonths - curMonths) / recurrence.interval) - 1)
      if (skip > 0) {
        if (recurrence.count != null && priorCount + skip >= recurrence.count) {
          return { occurrenceMs: null, priorCount: recurrence.count }
        }
        const jumpedTotalMonths = curMonths + skip * recurrence.interval
        const jumpedYear = Math.floor(jumpedTotalMonths / 12)
        const jumpedMonth = (jumpedTotalMonths % 12) + 1
        const jumpedDay = Math.min(anchor.day, daysInMonth(jumpedYear, jumpedMonth))
        current = zonedDateTimeToUtcMs(
          { year: jumpedYear, month: jumpedMonth, day: jumpedDay, hour: anchor.hour, minute: anchor.minute, second: anchor.second },
          spec.timeZone,
        )
        priorCount += skip
      }
    }
  }

  const untilMs = untilLimitMs(recurrence)
  if (untilMs !== null && current > untilMs) {
    return { occurrenceMs: null, priorCount }
  }

  let guard = 0
  while (current < targetMs && guard < 10_000) {
    guard += 1
    priorCount += 1
    const next = computeNextOccurrenceAfter(spec, current, priorCount)
    if (next === null) return { occurrenceMs: null, priorCount }
    current = next
  }

  if (current < targetMs) return { occurrenceMs: null, priorCount }
  return { occurrenceMs: current, priorCount }
}

export function computeInitialNextRun(
  spec: ScheduleSpec,
  nowMs: number,
): { nextRunAtMs: number | null; occurrenceCount: number } {
  const first = computeFirstOccurrenceMs(spec)
  if (first === null) return { nextRunAtMs: null, occurrenceCount: 0 }
  if (!spec.recurrence || first >= nowMs - 60_000) {
    return { nextRunAtMs: first, occurrenceCount: 0 }
  }
  return advanceNextRunAfterFire(spec, first, 1, nowMs)
}

export interface ExpandScheduleEventInput {
  id: string
  startAtMs: number
  durationMinutes: number
  timeZone: string
  recurrence: ScheduleRecurrence | null
}

export type ScheduleOccurrenceRunMeta =
  | ScheduleRunStatus
  | {
      status: ScheduleRunStatus
      ackedAtMs?: number | null
      ackResult?: string | null
    }

export function expandScheduleOccurrences(
  event: ExpandScheduleEventInput,
  rangeStartMs: number,
  rangeEndMs: number,
  runByScheduledMs: ReadonlyMap<number, ScheduleOccurrenceRunMeta> = new Map(),
): ScheduleOccurrence[] {
  const entries: Array<{ startMs: number; item: ScheduleOccurrence }> = []
  const seenMs = new Set<number>()
  const durationMs = event.durationMinutes * 60_000

  const addOccurrence = (startMs: number, meta?: ScheduleOccurrenceRunMeta) => {
    if (seenMs.has(startMs)) return
    seenMs.add(startMs)
    const startAt = new Date(startMs).toISOString()
    const status: ScheduleOccurrenceStatus = typeof meta === "string"
      ? meta
      : meta
        ? meta.status
        : "scheduled"
    const ackedAt = typeof meta === "object" && meta !== null && meta.ackedAtMs != null
      ? new Date(meta.ackedAtMs).toISOString()
      : undefined
    const ackResult = typeof meta === "object" && meta !== null && meta.ackResult
      ? meta.ackResult
      : undefined
    entries.push({
      startMs,
      item: {
        eventId: event.id,
        occurrenceKey: `${event.id}:${startAt}`,
        startAt,
        endAt: new Date(startMs + durationMs).toISOString(),
        runStatus: status,
        ...(ackedAt !== undefined ? { ackedAt } : {}),
        ...(ackResult !== undefined ? { ackResult } : {}),
      },
    })
  }

  for (const [scheduledMs, meta] of runByScheduledMs.entries()) {
    if (scheduledMs + durationMs > rangeStartMs && scheduledMs < rangeEndMs) {
      addOccurrence(scheduledMs, meta)
    }
  }

  const recurrence = normalizeRecurrence(event.recurrence)
  const first = computeFirstOccurrenceMs(event)
  if (first !== null) {
    const lookbackStart = rangeStartMs - durationMs
    const start = fastForwardToOrAfter(event, first, 0, lookbackStart)
    const current = start.occurrenceMs
    let priorCount = start.priorCount
    let generated = 0

    if (!recurrence) {
      if (current !== null && current < rangeEndMs && current + durationMs > rangeStartMs) {
        addOccurrence(current, runByScheduledMs.get(current))
      }
    } else if (current !== null && current < rangeEndMs) {
      let cur: number = current
      const untilMs = untilLimitMs(recurrence)
      const maxCount = recurrence.count ?? Infinity
      const timeZone = event.timeZone

      if (recurrence.freq === "hourly") {
        const stepMs = recurrence.interval * 3_600_000
        while (cur < rangeEndMs && generated < SCHEDULE_MAX_OCCURRENCES_PER_EVENT) {
          if (cur + durationMs > rangeStartMs) {
            addOccurrence(cur, runByScheduledMs.get(cur))
            generated += 1
          }
          priorCount += 1
          if (priorCount >= maxCount) break
          const next = cur + stepMs
          if (untilMs !== null && next > untilMs) break
          cur = next
        }
      } else {
        const anchor = getZonedParts(event.startAtMs, timeZone)
        const anchorTimeOfDayMs = ((anchor.hour * 60 + anchor.minute) * 60 + anchor.second) * 1000
        const currentParts = getZonedParts(cur, timeZone)
        let { year: curYear, month: curMonth, day: curDay, weekday: curWeekday } = currentParts
        const weekdays = recurrence.freq === "weekly" ? effectiveWeekdays(recurrence, anchor.weekday) : null
        const anchorMonths = anchor.year * 12 + (anchor.month - 1)
        let monthStep = recurrence.freq === "monthly"
          ? Math.max(0, Math.floor(((curYear * 12 + (curMonth - 1)) - anchorMonths) / recurrence.interval))
          : 0

        const stepByDays = (deltaDays: number, allowAdvanceIfNotAfter: boolean): number => {
          let dayUtc = Date.UTC(curYear, curMonth - 1, curDay + deltaDays)
          let nextMs = zonedWallMsToUtcMsFast(dayUtc + anchorTimeOfDayMs, timeZone)
          if (allowAdvanceIfNotAfter && nextMs <= cur) {
            dayUtc += deltaDays * 86_400_000
            nextMs = zonedWallMsToUtcMsFast(dayUtc + anchorTimeOfDayMs, timeZone)
          }
          const nextDate = new Date(dayUtc)
          curYear = nextDate.getUTCFullYear()
          curMonth = nextDate.getUTCMonth() + 1
          curDay = nextDate.getUTCDate()
          return nextMs
        }

        while (cur < rangeEndMs && generated < SCHEDULE_MAX_OCCURRENCES_PER_EVENT) {
          if (cur + durationMs > rangeStartMs) {
            addOccurrence(cur, runByScheduledMs.get(cur))
            generated += 1
          }
          priorCount += 1
          if (priorCount >= maxCount) break

          let nextMs: number
          if (recurrence.freq === "daily") {
            nextMs = stepByDays(recurrence.interval, true)
          } else if (recurrence.freq === "weekly") {
            const laterInWeek = weekdays!.find((d) => d > curWeekday)
            const deltaDays = laterInWeek !== undefined
              ? laterInWeek - curWeekday
              : -curWeekday + recurrence.interval * 7 + weekdays![0]!
            nextMs = stepByDays(deltaDays, false)
            curWeekday = (curWeekday + deltaDays) % 7
          } else {
            monthStep += 1
            const nextTotalMonths = anchorMonths + monthStep * recurrence.interval
            curYear = Math.floor(nextTotalMonths / 12)
            curMonth = (nextTotalMonths % 12) + 1
            curDay = Math.min(anchor.day, daysInMonth(curYear, curMonth))
            nextMs = zonedWallMsToUtcMsFast(Date.UTC(curYear, curMonth - 1, curDay) + anchorTimeOfDayMs, timeZone)
          }
          if (untilMs !== null && nextMs > untilMs) break
          cur = nextMs
        }
      }
    }
  }

  entries.sort((a, b) => a.startMs - b.startMs)
  return entries.map((entry) => entry.item)
}

const PROMPT_WEEKDAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const

function describeRecurrenceForPrompt(recurrence: ScheduleRecurrence): string {
  const interval = Math.max(1, recurrence.interval)
  let base: string
  switch (recurrence.freq) {
    case "hourly":
      base = interval === 1 ? "hourly" : `every ${interval} hours`
      break
    case "daily":
      base = interval === 1 ? "daily" : `every ${interval} days`
      break
    case "weekly": {
      const prefix = interval === 1 ? "weekly" : `every ${interval} weeks`
      const days = (recurrence.byWeekday ?? [])
        .filter((d) => d >= 0 && d <= 6)
        .map((d) => PROMPT_WEEKDAY_NAMES[d])
      base = days.length > 0 ? `${prefix} on ${days.join(", ")}` : prefix
      break
    }
    case "monthly":
      base = interval === 1 ? "monthly" : `every ${interval} months`
      break
  }
  return base
}

function recurringLookbackWindowMs(recurrence: ScheduleRecurrence): number {
  const dayMs = 86_400_000
  const days = recurrence.freq === "hourly"
    ? 2
    : recurrence.freq === "daily"
      ? 14
      : recurrence.freq === "weekly"
        ? 35
        : 60
  return Math.min(days * dayMs, SCHEDULE_MAX_RANGE_MS - dayMs)
}

export function buildScheduleEventPrompt(input: {
  eventId: string
  title: string
  description: string
  scheduledAtMs: number
  channelRef: string
  seq: number
  channelType: string | null
  recurrence?: ScheduleRecurrence | null
  botHandle?: string | null
}): string {
  const isForumOpener = input.channelType === "forum"
  const replyTarget = isForumOpener
    ? formatRef({ ...parseRef(input.channelRef), threadRootSeq: input.seq })
    : input.channelRef
  const boundMessageRef = formatCanonicalMessageRef(input.channelRef, input.seq)
  const replyCommand = isForumOpener
    ? `$ALOOK_CLI message send --target "${replyTarget}" --stdin`
    : `$ALOOK_CLI message send --target "${input.channelRef}" --reply "#${input.seq}" --stdin`
  const historyCommand = isForumOpener
    ? `$ALOOK_CLI channel history --channel "${replyTarget}" --limit 10`
    : `$ALOOK_CLI channel history --channel "${input.channelRef}" --around ${input.seq} --limit 5`

  const recurrence = normalizeRecurrence(input.recurrence ?? null)
  const scheduleKindLine = recurrence
    ? `Schedule: Recurring (${describeRecurrenceForPrompt(recurrence)})`
    : "Schedule: One-time"

  const lines = [
    "[Scheduled Task — Execute Now]",
    `Task: ${input.title} (${input.eventId})`,
    scheduleKindLine,
    `Scheduled time (UTC): ${new Date(input.scheduledAtMs).toISOString()}`,
    `Bound message: ${boundMessageRef}`,
  ]
  if (input.description.trim().length > 0) {
    lines.push("Instructions:", input.description.trim())
  }
  lines.push(
    "Execute this scheduled task now. Do not merely check whether the schedule exists.",
    `Inspect context if needed: ${historyCommand}`,
  )
  if (recurrence) {
    const lookbackFromIso = new Date(input.scheduledAtMs - recurringLookbackWindowMs(recurrence)).toISOString()
    const lookbackToIso = new Date(input.scheduledAtMs).toISOString()
    const creatorFlag = input.botHandle ? ` --creator "${input.botHandle}"` : ""
    lines.push(
      `This is a recurring task. Before acting, review recent completed ackResult entries for continuity: $ALOOK_CLI schedule list --from "${lookbackFromIso}" --to "${lookbackToIso}"${creatorFlag}`,
    )
  }
  lines.push(
    `Reply to the bound conversation with: ${replyCommand}`,
    `After finishing this scheduled task, mark it done with a concise result summary (<= 1 KiB): $ALOOK_CLI schedule update ${input.eventId} --ack "<short result>"`,
  )
  return lines.join("\n")
}
