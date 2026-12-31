import * as m from "#paraglide/messages"
import { setLocale } from "#paraglide/runtime"
import { afterEach, describe, expect, it, vi } from "vitest"
import {
  findOutsideRangeScheduleJump,
  formatAgendaDayLabel,
  formatLocalTimeZoneFull,
  formatLocalTimeZoneShort,
  formatMobileDayHeading,
  formatOccurrenceTime,
  formatScheduleJumpTime,
  formatWeekRangeLabel,
  getAgendaQueryRange,
  getAgendaRangeBounds,
  getWeekDays,
  getWeekQueryRange,
  groupOccurrencesByDay,
  layoutDayOccurrences,
  localDayKey,
  resolveOccurrenceEndAt,
  startOfWeek,
} from "./schedule-date"
import type { ScheduleEventItem, ScheduleOccurrenceItem, ScheduleOccurrenceRunStatus } from "./schedule-types"

function makeOccurrence(
  id: string,
  startIso: string,
  endIso?: string,
  extra?: {
    runStatus?: ScheduleOccurrenceRunStatus | null
    ackedAt?: string | null
    ackResult?: string | null
  },
): ScheduleOccurrenceItem {
  return {
    occurrenceKey: `${id}:${startIso}`,
    eventId: id,
    startAt: startIso,
    endAt: endIso ?? null,
    runStatus: extra?.runStatus ?? "scheduled",
    ackedAt: extra?.ackedAt ?? null,
    ackResult: extra?.ackResult ?? null,
    event: {
      id,
      title: `Task ${id}`,
      creator: { id: "bot_1", name: "Alli", kind: "bot" },
      startAt: startIso,
      durationMinutes: 30,
      endAt: endIso ?? null,
      timeZone: "UTC",
      recurrence: { recurring: false, label: "One-time" },
      sourceMessage: { messageId: "msg_1", accessible: true },
    },
  }
}

describe("schedule-date", () => {
  afterEach(() => {
    setLocale("en", { reload: false })
  })
  it("computes rolling [anchor - 2, anchor + 4] week days and [-2d, +30d] agenda range across month boundaries", () => {
    const wed = new Date(2026, 10, 25)
    expect(localDayKey(startOfWeek(wed, 1))).toBe("2026-11-23")

    // Rolling week anchored on Wednesday Dec 2 -> Nov 30 .. Dec 6
    const days = getWeekDays(new Date(2026, 11, 2))
    expect(days.map(localDayKey)).toEqual([
      "2026-11-30",
      "2026-12-01",
      "2026-12-02",
      "2026-12-03",
      "2026-12-04",
      "2026-12-05",
      "2026-12-06",
    ])
    expect(formatWeekRangeLabel(days)).toContain("2026")

    // Rolling week anchored on Sunday Dec 27 -> Fri Dec 25 .. Thu Dec 31
    const sunday = new Date(2026, 11, 27)
    const sundayDays = getWeekDays(sunday)
    expect(sundayDays.map(localDayKey)).toEqual([
      "2026-12-25",
      "2026-12-26",
      "2026-12-27",
      "2026-12-28",
      "2026-12-29",
      "2026-12-30",
      "2026-12-31",
    ])
    const weekRange = getWeekQueryRange(sunday)
    expect(localDayKey(new Date(weekRange.from))).toBe("2026-12-25")
    expect(localDayKey(new Date(weekRange.to))).toBe("2027-01-01")

    // Agenda range extends from anchor - 2d through anchor + 30d
    const agendaRange = getAgendaQueryRange(wed, 30)
    expect(localDayKey(new Date(agendaRange.from))).toBe("2026-11-23")
    expect(localDayKey(new Date(agendaRange.to))).toBe("2026-12-25")
    const [agendaStart, agendaEnd] = getAgendaRangeBounds(wed, 30)
    expect(localDayKey(agendaStart)).toBe("2026-11-23")
    expect(localDayKey(agendaEnd)).toBe("2026-12-24")
  })

  it("finds earliest upcoming nextRunAt or latest past event for outside-range jumps", () => {
    const now = new Date(2026, 10, 25, 10, 0)
    const makeEvent = (
      id: string,
      startAt: string,
      nextRunAt?: string | null,
      lastScheduledAt?: string | null,
    ): ScheduleEventItem => ({
      id,
      title: `Task ${id}`,
      creator: { id: "bot_1", name: "Alli", kind: "bot" },
      startAt,
      durationMinutes: 30,
      endAt: null,
      timeZone: "UTC",
      recurrence: { recurring: Boolean(nextRunAt), label: nextRunAt ? "Daily" : "One-time", nextRunAt: nextRunAt ?? null },
      sourceMessage: { messageId: `msg_${id}`, accessible: true },
      ...(lastScheduledAt ? { lastExecution: { status: "completed", scheduledAt: lastScheduledAt } } : {}),
    })

    expect(findOutsideRangeScheduleJump([], now)).toBeNull()

    const dec10 = new Date(2026, 11, 10, 9, 30).toISOString()
    const dec04 = new Date(2026, 11, 4, 8, 15).toISOString()
    const nov10 = new Date(2026, 10, 10, 14, 0).toISOString()
    const nextTarget = findOutsideRangeScheduleJump(
      [makeEvent("e1", nov10, dec10), makeEvent("e2", nov10, dec04), makeEvent("e3", nov10, null, nov10)],
      now,
    )
    expect(nextTarget).toMatchObject({ kind: "next", iso: dec04 })
    expect(localDayKey(nextTarget!.targetDate)).toBe("2026-12-04")
    expect(formatScheduleJumpTime(dec04, now)).toContain("08:15")

    const nov18 = new Date(2026, 10, 18, 16, 45).toISOString()
    const pastTarget = findOutsideRangeScheduleJump(
      [makeEvent("p1", nov10, null, nov10), makeEvent("p2", nov18, null, nov18)],
      now,
    )
    expect(pastTarget).toMatchObject({ kind: "last", iso: nov18 })
    expect(localDayKey(pastTarget!.targetDate)).toBe("2026-11-18")
  })

  it("keeps consecutive non-overlapping 30m tasks full-width, cascades staggered overlaps, and splits or overflows simultaneous tasks", () => {
    const day = new Date(2026, 10, 25)
    // Consecutive 09:30 (short) + 10:00 (short) should clamp 09:30 to 10:00 and stay full-width
    const morning1 = makeOccurrence(
      "m1",
      new Date(2026, 10, 25, 9, 30).toISOString(),
      undefined,
      { runStatus: "completed", ackedAt: new Date(2026, 10, 25, 9, 34).toISOString() },
    )
    const morning2 = makeOccurrence(
      "m2",
      new Date(2026, 10, 25, 10, 0).toISOString(),
      undefined,
      { runStatus: "scheduled" },
    )
    const consecutive = layoutDayOccurrences([morning2, morning1], day, 60)
    expect(consecutive.overflows).toHaveLength(0)
    const consecutiveById = new Map(consecutive.blocks.map((block) => [block.item.eventId, block]))
    expect(consecutiveById.get("m1")).toMatchObject({
      column: 0,
      columnCount: 1,
      cascadeDepth: 0,
      heightPx: 30,
    })
    expect(consecutiveById.get("m2")).toMatchObject({
      column: 0,
      columnCount: 1,
      cascadeDepth: 0,
      heightPx: 60,
    })

    // True staggered overlap: 09:30-13:20 long run + 10:00-13:30 long run -> cascade depth 0 and 1
    const longA = makeOccurrence(
      "la",
      new Date(2026, 10, 25, 9, 30).toISOString(),
      undefined,
      { runStatus: "completed", ackedAt: new Date(2026, 10, 25, 13, 20).toISOString() },
    )
    const longB = makeOccurrence(
      "lb",
      new Date(2026, 10, 25, 10, 0).toISOString(),
      undefined,
      { runStatus: "completed", ackedAt: new Date(2026, 10, 25, 13, 30).toISOString() },
    )
    const staggered = layoutDayOccurrences([longB, longA], day, 60)
    const staggeredById = new Map(staggered.blocks.map((block) => [block.item.eventId, block]))
    expect(staggeredById.get("la")).toMatchObject({ columnCount: 1, cascadeDepth: 0 })
    expect(staggeredById.get("lb")).toMatchObject({ columnCount: 1, cascadeDepth: 1 })
    expect(staggeredById.get("lb")!.zIndex).toBeGreaterThan(staggeredById.get("la")!.zIndex)

    // 2 simultaneous events -> side-by-side 2 columns
    const sim1 = makeOccurrence("s1", new Date(2026, 10, 25, 14, 0).toISOString())
    const sim2 = makeOccurrence("s2", new Date(2026, 10, 25, 14, 10).toISOString())
    const pair = layoutDayOccurrences([sim2, sim1], day, 60)
    expect(pair.overflows).toHaveLength(0)
    const pairById = new Map(pair.blocks.map((block) => [block.item.eventId, block]))
    expect(pairById.get("s1")?.columnCount).toBe(2)
    expect(pairById.get("s2")?.columnCount).toBe(2)
    expect(pairById.get("s1")?.column).not.toBe(pairById.get("s2")?.column)

    // 4 simultaneous events -> 1 primary block with overflow rail + 1 overflow group (+3)
    const dense = [
      makeOccurrence("d1", new Date(2026, 10, 25, 16, 0).toISOString()),
      makeOccurrence("d2", new Date(2026, 10, 25, 16, 0).toISOString()),
      makeOccurrence("d3", new Date(2026, 10, 25, 16, 5).toISOString()),
      makeOccurrence("d4", new Date(2026, 10, 25, 16, 10).toISOString()),
    ]
    const crowded = layoutDayOccurrences(dense, day, 60)
    expect(crowded.blocks).toHaveLength(1)
    expect(crowded.blocks[0]).toMatchObject({
      column: 0,
      columnCount: 1,
      hasOverflowRail: true,
    })
    expect(crowded.overflows).toHaveLength(1)
    expect(crowded.overflows[0]?.hiddenCount).toBe(3)
    expect(crowded.overflows[0]?.items.map((item) => item.eventId)).toEqual(["d1", "d2", "d3", "d4"])
  })

  it("groups occurrences chronologically by local day", () => {
    const d1 = makeOccurrence("1", new Date(2026, 10, 26, 14, 0).toISOString())
    const d2 = makeOccurrence("2", new Date(2026, 10, 25, 9, 0).toISOString())
    const d3 = makeOccurrence("3", new Date(2026, 10, 25, 15, 0).toISOString())

    const groups = groupOccurrencesByDay([d1, d3, d2])
    expect(groups.map((g) => g.dayKey)).toEqual(["2026-11-25", "2026-11-26"])
    expect(groups[0]?.items.map((item) => item.eventId)).toEqual(["2", "3"])
  })

  it("keeps relative Agenda titles for Yesterday/Today/Tomorrow and uses explicit month/day/year beyond them", () => {
    const now = new Date(2026, 10, 29, 10, 0)
    expect(formatAgendaDayLabel(new Date(2026, 10, 28), now).primary).toBe("Yesterday")
    expect(formatAgendaDayLabel(new Date(2026, 10, 29), now)).toMatchObject({ primary: "Today", isToday: true })
    expect(formatAgendaDayLabel(new Date(2026, 10, 30), now).primary).toBe("Tomorrow")

    const afterTomorrow = formatAgendaDayLabel(new Date(2026, 11, 1), now)
    expect(afterTomorrow.primary).toContain("2026")
    expect(afterTomorrow.primary).not.toBe(afterTomorrow.secondary)
    expect(afterTomorrow.secondary).toBe(
      new Intl.DateTimeFormat(undefined, { weekday: "long" }).format(new Date(2026, 11, 1)),
    )

    const beforeYesterday = formatAgendaDayLabel(new Date(2026, 10, 25), now)
    expect(beforeYesterday.primary).toContain("2026")
    expect(formatMobileDayHeading(new Date(2026, 11, 1), now)).toBe(
      `${afterTomorrow.primary} · ${afterTomorrow.secondary}`,
    )
  })

  it("shows start time only for incomplete tasks and start-to-ackedAt for completed tasks", () => {
    const start = new Date(2026, 10, 25, 9, 30).toISOString()
    const syntheticEnd = new Date(2026, 10, 25, 10, 0).toISOString()
    const ackedSameDay = new Date(2026, 10, 25, 9, 34).toISOString()
    const ackedEarly = new Date(2026, 10, 25, 9, 15).toISOString()
    const lateStart = new Date(2026, 10, 25, 23, 50).toISOString()
    const ackedNextDay = new Date(2026, 10, 26, 0, 15).toISOString()

    const scheduled = makeOccurrence("s", start, syntheticEnd, { runStatus: "scheduled" })
    expect(resolveOccurrenceEndAt(scheduled)).toBeNull()
    expect(formatOccurrenceTime(scheduled)).toBe("09:30")

    const dispatched = makeOccurrence("d", start, syntheticEnd, { runStatus: "dispatched" })
    expect(resolveOccurrenceEndAt(dispatched)).toBeNull()
    expect(formatOccurrenceTime(dispatched)).toBe("09:30")

    const completed = makeOccurrence("c", start, syntheticEnd, {
      runStatus: "completed",
      ackedAt: ackedSameDay,
    })
    expect(resolveOccurrenceEndAt(completed)).toBe(ackedSameDay)
    expect(formatOccurrenceTime(completed)).toBe("09:30 – 09:34")

    const completedEarly = makeOccurrence("e", start, syntheticEnd, {
      runStatus: "completed",
      ackedAt: ackedEarly,
    })
    expect(resolveOccurrenceEndAt(completedEarly)).toBeNull()
    expect(formatOccurrenceTime(completedEarly)).toBe("09:30")

    const completedNoAck = makeOccurrence("n", start, syntheticEnd, {
      runStatus: "completed",
      ackedAt: null,
    })
    expect(resolveOccurrenceEndAt(completedNoAck)).toBeNull()
    expect(formatOccurrenceTime(completedNoAck)).toBe("09:30")

    const completedCrossDay = makeOccurrence("x", lateStart, undefined, {
      runStatus: "completed",
      ackedAt: ackedNextDay,
    })
    expect(resolveOccurrenceEndAt(completedCrossDay)).toBe(ackedNextDay)
    expect(formatOccurrenceTime(completedCrossDay)).toContain("23:50 –")
    expect(formatOccurrenceTime(completedCrossDay)).toContain("00:15")
  })

  it("uses fixed 60m visual height for incomplete and short completed tasks, and extends tall completed runs to ackedAt", () => {
    const day = new Date(2026, 10, 25)
    const incomplete = makeOccurrence(
      "inc",
      new Date(2026, 10, 25, 9, 0).toISOString(),
      new Date(2026, 10, 25, 9, 30).toISOString(),
      { runStatus: "dispatched" },
    )
    const shortCompleted = makeOccurrence(
      "short",
      new Date(2026, 10, 25, 10, 0).toISOString(),
      new Date(2026, 10, 25, 10, 30).toISOString(),
      { runStatus: "completed", ackedAt: new Date(2026, 10, 25, 10, 4).toISOString() },
    )
    const longCompleted = makeOccurrence(
      "long",
      new Date(2026, 10, 25, 12, 0).toISOString(),
      new Date(2026, 10, 25, 12, 30).toISOString(),
      { runStatus: "completed", ackedAt: new Date(2026, 10, 25, 13, 30).toISOString() },
    )

    const { blocks } = layoutDayOccurrences([incomplete, shortCompleted, longCompleted], day, 60)
    const byId = new Map(blocks.map((block) => [block.item.eventId, block]))
    expect(byId.get("inc")?.heightPx).toBe(60)
    expect(byId.get("short")?.heightPx).toBe(60)
    expect(byId.get("long")?.heightPx).toBe(90)
    expect(byId.get("inc")?.columnCount).toBe(1)
    expect(byId.get("short")?.columnCount).toBe(1)
  })

  it("localizes same-month and cross-year week ranges and timezone fallbacks", () => {
    const sameMonthDays = [new Date(2026, 10, 2), new Date(2026, 10, 8)]
    const crossYearDays = [new Date(2026, 11, 29), new Date(2027, 0, 4)]

    expect(formatWeekRangeLabel(sameMonthDays)).toContain("2026")
    expect(formatWeekRangeLabel(crossYearDays)).toContain("2027")

    setLocale("zh-CN", { reload: false })
    expect(formatWeekRangeLabel(sameMonthDays)).toContain("2026")
    expect(formatWeekRangeLabel(crossYearDays)).toContain("2027")

    const origDtf = Intl.DateTimeFormat
    vi.spyOn(Intl, "DateTimeFormat").mockImplementation((() => ({
      formatToParts: () => [],
      resolvedOptions: () => ({ timeZone: "" }),
    })) as unknown as typeof Intl.DateTimeFormat)
    try {
      expect(formatLocalTimeZoneShort(new Date(2026, 10, 2))).toBe(
        m.community_onboarding_machine_local_title(),
      )
      expect(formatLocalTimeZoneFull()).toBe(m.community_onboarding_machine_local_title())
    } finally {
      vi.restoreAllMocks()
      expect(Intl.DateTimeFormat).toBe(origDtf)
      setLocale("en", { reload: false })
    }
  })
})
