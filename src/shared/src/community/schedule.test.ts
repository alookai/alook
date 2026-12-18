import { describe, expect, it } from "vitest"
import {
  advanceNextRunAfterFire,
  buildScheduleEventPrompt,
  computeFirstOccurrenceMs,
  computeNextOccurrenceAfter,
  expandScheduleOccurrences,
  isValidIanaTimeZone,
  SCHEDULE_ACK_RESULT_MAX_BYTES,
  ScheduleUpdateRequestSchema,
  utf8ByteLength,
  zonedDateTimeToUtcMs,
} from "./schedule"

describe("schedule recurrence and timezone math", () => {
  it("validates IANA timezones", () => {
    expect(isValidIanaTimeZone("Asia/Shanghai")).toBe(true)
    expect(isValidIanaTimeZone("America/New_York")).toBe(true)
    expect(isValidIanaTimeZone("UTC")).toBe(true)
    expect(isValidIanaTimeZone("Not/A_Zone")).toBe(false)
    expect(isValidIanaTimeZone("")).toBe(false)
  })

  it("handles one-time events cleanly", () => {
    const startAtMs = Date.parse("2026-11-26T01:00:00.000Z")
    expect(computeFirstOccurrenceMs({ startAtMs, timeZone: "Asia/Shanghai", recurrence: null })).toBe(startAtMs)
    expect(computeNextOccurrenceAfter({ startAtMs, timeZone: "Asia/Shanghai", recurrence: null }, startAtMs, 1)).toBeNull()

    const occs = expandScheduleOccurrences(
      {
        id: "sch_1",
        startAtMs,
        durationMinutes: 30,
        timeZone: "Asia/Shanghai",
        recurrence: null,
      },
      Date.parse("2026-11-25T00:00:00.000Z"),
      Date.parse("2026-11-27T00:00:00.000Z"),
    )
    expect(occs).toEqual([
      {
        eventId: "sch_1",
        occurrenceKey: "sch_1:2026-11-26T01:00:00.000Z",
        startAt: "2026-11-26T01:00:00.000Z",
        endAt: "2026-11-26T01:30:00.000Z",
        runStatus: "scheduled",
      },
    ])
  })

  it("preserves local wall clock across US spring-forward and fall-back DST transitions", () => {
    const beforeSpring = Date.parse("2026-03-07T14:00:00.000Z")
    const afterSpring = computeNextOccurrenceAfter(
      { startAtMs: beforeSpring, timeZone: "America/New_York", recurrence: { freq: "daily", interval: 1 } },
      beforeSpring,
      1,
    )
    expect(new Date(afterSpring!).toISOString()).toBe("2026-03-08T13:00:00.000Z")

    const beforeFall = Date.parse("2026-10-31T13:00:00.000Z")
    const afterFall = computeNextOccurrenceAfter(
      { startAtMs: beforeFall, timeZone: "America/New_York", recurrence: { freq: "daily", interval: 1 } },
      beforeFall,
      1,
    )
    expect(new Date(afterFall!).toISOString()).toBe("2026-11-01T14:00:00.000Z")

    const gapUtc = zonedDateTimeToUtcMs(
      { year: 2026, month: 3, day: 8, hour: 2, minute: 30, second: 0 },
      "America/New_York",
    )
    expect(new Date(gapUtc).toISOString()).toBe("2026-03-08T07:30:00.000Z")
  })

  it("expands weekly byWeekday and aligns first occurrence", () => {
    const startAtMs = Date.parse("2026-11-24T09:00:00.000Z")
    const spec = {
      startAtMs,
      timeZone: "UTC",
      recurrence: { freq: "weekly" as const, interval: 1, byWeekday: [1, 3, 5] },
    }
    const first = computeFirstOccurrenceMs(spec)
    expect(new Date(first!).toISOString()).toBe("2026-11-25T09:00:00.000Z")

    const occs = expandScheduleOccurrences(
      { id: "sch_w", ...spec, durationMinutes: 45 },
      Date.parse("2026-11-24T00:00:00.000Z"),
      Date.parse("2026-12-03T00:00:00.000Z"),
    )
    expect(occs.map((o) => o.startAt)).toEqual([
      "2026-11-25T09:00:00.000Z",
      "2026-11-27T09:00:00.000Z",
      "2026-11-30T09:00:00.000Z",
      "2026-12-02T09:00:00.000Z",
    ])
  })

  it("clamps monthly anchor day 31 across short months and restores 31 in March", () => {
    const startAtMs = Date.parse("2026-01-31T01:00:00.000Z")
    const spec = {
      startAtMs,
      timeZone: "Asia/Shanghai",
      recurrence: { freq: "monthly" as const, interval: 1 },
    }
    const feb = computeNextOccurrenceAfter(spec, startAtMs, 1)
    expect(new Date(feb!).toISOString()).toBe("2026-02-28T01:00:00.000Z")
    const mar = computeNextOccurrenceAfter(spec, feb!, 2)
    expect(new Date(mar!).toISOString()).toBe("2026-03-31T01:00:00.000Z")
  })

  it("enforces count and untilAt and fast-forwards missed windows without storms", () => {
    const startAtMs = Date.parse("2026-01-01T00:00:00.000Z")
    const spec = {
      startAtMs,
      timeZone: "UTC",
      recurrence: { freq: "hourly" as const, interval: 2, count: 100 },
    }
    const advanced = advanceNextRunAfterFire(spec, startAtMs, 1, Date.parse("2026-01-01T10:30:00.000Z"))
    expect(new Date(advanced.nextRunAtMs!).toISOString()).toBe("2026-01-01T12:00:00.000Z")
    expect(advanced.occurrenceCount).toBe(6)

    const capped = computeNextOccurrenceAfter(
      {
        startAtMs,
        timeZone: "UTC",
        recurrence: { freq: "daily", interval: 1, untilAt: "2026-01-02T00:00:00.000Z" },
      },
      Date.parse("2026-01-02T00:00:00.000Z"),
      2,
    )
    expect(capped).toBeNull()
  })

  it("fast-forwards multi-year recurring events to a recent week window cleanly", () => {
    const startAtMs = Date.parse("2020-01-01T09:00:00.000Z")
    const occs = expandScheduleOccurrences(
      {
        id: "sch_old",
        startAtMs,
        durationMinutes: 30,
        timeZone: "UTC",
        recurrence: { freq: "daily", interval: 1 },
      },
      Date.parse("2026-11-25T00:00:00.000Z"),
      Date.parse("2026-11-28T00:00:00.000Z"),
      new Map([[Date.parse("2026-11-25T09:00:00.000Z"), "dispatched"]]),
    )
    expect(occs.map((o) => [o.startAt, o.runStatus])).toEqual([
      ["2026-11-25T09:00:00.000Z", "dispatched"],
      ["2026-11-26T09:00:00.000Z", "scheduled"],
      ["2026-11-27T09:00:00.000Z", "scheduled"],
    ])
  })

  it("validates ackResult <= 1024 UTF-8 bytes, requires ack:true, attaches per-occurrence ack data, and includes --ack <short result> in trigger prompts", () => {
    const exact1024Ascii = "a".repeat(SCHEDULE_ACK_RESULT_MAX_BYTES)
    expect(utf8ByteLength(exact1024Ascii)).toBe(1024)
    expect(ScheduleUpdateRequestSchema.safeParse({ ack: true, ackResult: exact1024Ascii }).success).toBe(true)
    expect(ScheduleUpdateRequestSchema.safeParse({ ack: true, ackResult: `${exact1024Ascii}b` }).success).toBe(false)

    const cjk341 = "中".repeat(341)
    expect(utf8ByteLength(cjk341)).toBe(1023)
    expect(ScheduleUpdateRequestSchema.safeParse({ ack: true, ackResult: cjk341 }).success).toBe(true)
    expect(ScheduleUpdateRequestSchema.safeParse({ ack: true, ackResult: `${cjk341}中` }).success).toBe(false)

    expect(ScheduleUpdateRequestSchema.safeParse({ ack: true, ackResult: "   " }).success).toBe(false)
    expect(ScheduleUpdateRequestSchema.safeParse({ ackResult: "Done without ack" }).success).toBe(false)
    expect(ScheduleUpdateRequestSchema.safeParse({ ack: true }).success).toBe(true)

    const startAtMs = Date.parse("2026-11-24T09:00:00.000Z")
    const ackedAtMs = Date.parse("2026-11-24T09:05:00.000Z")
    const occs = expandScheduleOccurrences(
      {
        id: "sch_ack",
        startAtMs,
        durationMinutes: 30,
        timeZone: "UTC",
        recurrence: { freq: "daily", interval: 1 },
      },
      Date.parse("2026-11-24T00:00:00.000Z"),
      Date.parse("2026-11-26T00:00:00.000Z"),
      new Map([
        [startAtMs, { status: "completed", ackedAtMs, ackResult: "Sent report (#42)" }],
      ]),
    )
    expect(occs).toEqual([
      {
        eventId: "sch_ack",
        occurrenceKey: "sch_ack:2026-11-24T09:00:00.000Z",
        startAt: "2026-11-24T09:00:00.000Z",
        endAt: "2026-11-24T09:30:00.000Z",
        runStatus: "completed",
        ackedAt: "2026-11-24T09:05:00.000Z",
        ackResult: "Sent report (#42)",
      },
      {
        eventId: "sch_ack",
        occurrenceKey: "sch_ack:2026-11-25T09:00:00.000Z",
        startAt: "2026-11-25T09:00:00.000Z",
        endAt: "2026-11-25T09:30:00.000Z",
        runStatus: "scheduled",
      },
    ])

    const oneTimePrompt = buildScheduleEventPrompt({
      eventId: "sch_ack",
      title: "One-off check",
      description: "",
      scheduledAtMs: startAtMs,
      channelRef: "/Alook#5620/gus-uiux",
      seq: 12,
      channelType: "text",
      recurrence: null,
      botHandle: "@Alli#6011",
    })
    expect(oneTimePrompt).toContain("Schedule: One-time")
    expect(oneTimePrompt).not.toContain("This is a recurring task.")
    expect(oneTimePrompt).toContain('$ALOOK_CLI schedule update sch_ack --ack "<short result>"')
    expect(oneTimePrompt).toContain("<= 1 KiB")

    const recurringPrompt = buildScheduleEventPrompt({
      eventId: "sch_ack",
      title: "Daily digest",
      description: "",
      scheduledAtMs: startAtMs,
      channelRef: "/Alook#5620/gus-uiux",
      seq: 12,
      channelType: "text",
      recurrence: { freq: "daily", interval: 1 },
      botHandle: "@Alli#6011",
    })
    expect(recurringPrompt).toContain("Schedule: Recurring (daily)")
    expect(recurringPrompt).toContain("This is a recurring task. Before acting, review recent completed ackResult entries for continuity:")
    expect(recurringPrompt).toContain('$ALOOK_CLI schedule list --from "2026-11-10T09:00:00.000Z" --to "2026-11-24T09:00:00.000Z" --creator "@Alli#6011"')
  })

  it("matches exact DST spring-forward gaps, fall-back folds (earlier instant), and month-end clamping", () => {
    // 2026 US spring-forward: America/New_York skips 2026-03-08 02:00-02:59
    const springGap = zonedDateTimeToUtcMs(
      { year: 2026, month: 3, day: 8, hour: 2, minute: 30, second: 0 },
      "America/New_York",
    )
    expect(new Date(springGap).toISOString()).toBe("2026-03-08T07:30:00.000Z")

    // 2026 US fall-back: America/New_York repeats 2026-11-01 01:30 — must pick earlier (EDT, UTC-4 -> 05:30Z)
    const fallFold = zonedDateTimeToUtcMs(
      { year: 2026, month: 11, day: 1, hour: 1, minute: 30, second: 0 },
      "America/New_York",
    )
    expect(new Date(fallFold).toISOString()).toBe("2026-11-01T05:30:00.000Z")

    // Daily expansion across both DST transitions preserves local 09:00 wall time
    const dailyAcrossSpring = expandScheduleOccurrences(
      {
        id: "sch_dst_spring",
        startAtMs: Date.parse("2026-03-07T14:00:00.000Z"), // 09:00 EST
        durationMinutes: 30,
        timeZone: "America/New_York",
        recurrence: { freq: "daily", interval: 1 },
      },
      Date.parse("2026-03-07T00:00:00.000Z"),
      Date.parse("2026-03-10T00:00:00.000Z"),
    )
    expect(dailyAcrossSpring.map((o) => o.startAt)).toEqual([
      "2026-03-07T14:00:00.000Z", // 09:00 EST (-05:00)
      "2026-03-08T13:00:00.000Z", // 09:00 EDT (-04:00)
      "2026-03-09T13:00:00.000Z", // 09:00 EDT (-04:00)
    ])

    // Monthly clamping Jan 31 -> Feb 28 -> Mar 31
    const monthly = expandScheduleOccurrences(
      {
        id: "sch_month_clamp",
        startAtMs: Date.parse("2026-01-31T08:00:00.000Z"),
        durationMinutes: 30,
        timeZone: "UTC",
        recurrence: { freq: "monthly", interval: 1, count: 3 },
      },
      Date.parse("2026-01-01T00:00:00.000Z"),
      Date.parse("2026-05-01T00:00:00.000Z"),
    )
    expect(monthly.map((o) => o.startAt)).toEqual([
      "2026-01-31T08:00:00.000Z",
      "2026-02-28T08:00:00.000Z",
      "2026-03-31T08:00:00.000Z",
    ])

    // Australia/Lord_Howe 30-min DST: fall-back fold picks earlier instant (+11:00 -> +10:30 on 2026-04-05)
    // and spring-forward gap shifts forward by pre-transition offset (+10:30 -> +11:00 on 2026-10-04)
    expect(new Date(zonedDateTimeToUtcMs({ year: 2026, month: 4, day: 5, hour: 1, minute: 45, second: 0 }, "Australia/Lord_Howe")).toISOString())
      .toBe("2026-04-04T14:45:00.000Z")
    expect(new Date(zonedDateTimeToUtcMs({ year: 2026, month: 10, day: 4, hour: 2, minute: 15, second: 0 }, "Australia/Lord_Howe")).toISOString())
      .toBe("2026-10-03T15:45:00.000Z")

    const lordHoweDaily = expandScheduleOccurrences(
      {
        id: "sch_lord_howe_dst",
        startAtMs: Date.parse("2026-04-03T22:00:00.000Z"), // 2026-04-04 09:00 +11:00
        durationMinutes: 30,
        timeZone: "Australia/Lord_Howe",
        recurrence: { freq: "daily", interval: 1 },
      },
      Date.parse("2026-04-03T00:00:00.000Z"),
      Date.parse("2026-04-06T00:00:00.000Z"),
    )
    expect(lordHoweDaily.map((o) => o.startAt)).toEqual([
      "2026-04-03T22:00:00.000Z", // Apr 4 09:00 +11:00
      "2026-04-04T22:30:00.000Z", // Apr 5 09:00 +10:30 (30-min DST fall-back)
      "2026-04-05T22:30:00.000Z", // Apr 6 09:00 +10:30
    ])

    // Cross-year leap day clamping (Jan 31 -> 2028-02-29 -> 2028-03-31 -> ... -> 2029-02-28)
    const leapMonthly = expandScheduleOccurrences(
      {
        id: "sch_leap",
        startAtMs: Date.parse("2028-01-31T08:00:00.000Z"),
        durationMinutes: 30,
        timeZone: "UTC",
        recurrence: { freq: "monthly", interval: 1, count: 14 },
      },
      Date.parse("2028-01-01T00:00:00.000Z"),
      Date.parse("2029-04-01T00:00:00.000Z"),
    )
    expect(leapMonthly.map((o) => o.startAt.slice(0, 10)).slice(0, 3)).toEqual(["2028-01-31", "2028-02-29", "2028-03-31"])
    expect(leapMonthly.at(-1)?.startAt.slice(0, 10)).toBe("2029-02-28")

    // Half-hour negative offset DST (America/St_Johns -03:30 <-> -02:30) & 2-hour DST fold (Antarctica/Troll +02:00 -> +00:00)
    expect(new Date(zonedDateTimeToUtcMs({ year: 2026, month: 3, day: 8, hour: 2, minute: 30, second: 0 }, "America/St_Johns")).toISOString())
      .toBe("2026-03-08T06:00:00.000Z")
    expect(new Date(zonedDateTimeToUtcMs({ year: 2026, month: 11, day: 1, hour: 1, minute: 30, second: 0 }, "America/St_Johns")).toISOString())
      .toBe("2026-11-01T04:00:00.000Z")
    expect(new Date(zonedDateTimeToUtcMs({ year: 2026, month: 10, day: 25, hour: 1, minute: 30, second: 0 }, "Antarctica/Troll")).toISOString())
      .toBe("2026-10-24T23:30:00.000Z")
  })
})
