import { describe, expect, it } from "vitest"
import {
  formatAgendaDayLabel,
  formatMobileDayHeading,
  formatOccurrenceTime,
  formatWeekRangeLabel,
  getWeekDays,
  groupOccurrencesByDay,
  layoutDayOccurrences,
  localDayKey,
  resolveOccurrenceEndAt,
  startOfWeek,
} from "./schedule-date"
import type { ScheduleOccurrenceItem, ScheduleOccurrenceRunStatus } from "./schedule-types"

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
  it("computes Monday-first week days across a month boundary", () => {
    const wed = new Date(2026, 10, 25)
    const monday = startOfWeek(wed, 1)
    expect(localDayKey(monday)).toBe("2026-11-23")

    const days = getWeekDays(new Date(2026, 11, 2), 1)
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
  })

  it("assigns side-by-side columns to overlapping day occurrences", () => {
    const day = new Date(2026, 10, 25)
    const a = makeOccurrence(
      "a",
      new Date(2026, 10, 25, 9, 0).toISOString(),
      new Date(2026, 10, 25, 10, 0).toISOString(),
    )
    const b = makeOccurrence(
      "b",
      new Date(2026, 10, 25, 9, 30).toISOString(),
      new Date(2026, 10, 25, 10, 30).toISOString(),
    )
    const c = makeOccurrence(
      "c",
      new Date(2026, 10, 25, 11, 0).toISOString(),
      new Date(2026, 10, 25, 11, 30).toISOString(),
    )

    const laid = layoutDayOccurrences([b, c, a], day, 60)
    const byId = new Map(laid.map((block) => [block.item.eventId, block]))
    expect(byId.get("a")?.columnCount).toBe(2)
    expect(byId.get("b")?.columnCount).toBe(2)
    expect(byId.get("a")?.column).not.toBe(byId.get("b")?.column)
    expect(byId.get("c")?.columnCount).toBe(1)
    expect(byId.get("c")?.column).toBe(0)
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

    const blocks = layoutDayOccurrences([incomplete, shortCompleted, longCompleted], day, 60)
    const byId = new Map(blocks.map((block) => [block.item.eventId, block]))
    expect(byId.get("inc")?.heightPx).toBe(60)
    expect(byId.get("short")?.heightPx).toBe(60)
    expect(byId.get("long")?.heightPx).toBe(90)
    expect(byId.get("inc")?.columnCount).toBe(1)
    expect(byId.get("short")?.columnCount).toBe(1)
  })
})
