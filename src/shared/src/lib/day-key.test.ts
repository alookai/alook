import { describe, expect, it, vi } from "vitest"
import {
  calendarDayKeyDaysAgo,
  dayKeyInTimeZone,
  utcDayKey,
  utcDayKeyDaysAgo,
} from "./day-key"

describe("day keys", () => {
  it("keeps existing UTC helpers stable", () => {
    expect(utcDayKey("2026-08-29T23:00:00-07:00")).toBe("2026-08-30")
    expect(utcDayKeyDaysAgo("2026-03-01T00:00:00Z", 1)).toBe("2026-02-28")
    expect(utcDayKeyDaysAgo(new Date("2026-03-01T00:00:00Z"), 1)).toBe("2026-02-28")
  })

  it("subtracts literal calendar days across month and leap-year boundaries", () => {
    expect(calendarDayKeyDaysAgo("2026-03-01", 1)).toBe("2026-02-28")
    expect(calendarDayKeyDaysAgo("2024-03-01", 1)).toBe("2024-02-29")
    expect(calendarDayKeyDaysAgo("2026-12-31", -1)).toBe("2027-01-01")
    expect(() => calendarDayKeyDaysAgo("2026-02-30", 1)).toThrow("invalid calendar day key")
  })

  it("formats the same instant in the computer timezone instead of UTC", () => {
    const instant = "2026-08-29T16:00:01Z"
    expect(dayKeyInTimeZone(instant, "Asia/Shanghai")).toBe("2026-08-30")
    expect(dayKeyInTimeZone(instant, "America/Los_Angeles")).toBe("2026-08-29")
  })

  it("keeps seven literal calendar days stable across DST transitions", () => {
    expect(Array.from(
      { length: 7 },
      (_, offset) => calendarDayKeyDaysAgo("2026-03-10", 6 - offset),
    )).toEqual([
      "2026-03-04",
      "2026-03-05",
      "2026-03-06",
      "2026-03-07",
      "2026-03-08",
      "2026-03-09",
      "2026-03-10",
    ])
    expect(dayKeyInTimeZone("2026-03-08T09:59:59Z", "America/Los_Angeles")).toBe("2026-03-08")
    expect(dayKeyInTimeZone("2026-03-08T10:00:01Z", "America/Los_Angeles")).toBe("2026-03-08")
    expect(dayKeyInTimeZone("2026-11-01T08:59:59Z", "America/Los_Angeles")).toBe("2026-11-01")
    expect(dayKeyInTimeZone("2026-11-01T09:00:01Z", "America/Los_Angeles")).toBe("2026-11-01")
  })

  it("reuses cached timezone formatters while still rejecting invalid timezones", () => {
    for (let i = 0; i < 10; i += 1) {
      expect(dayKeyInTimeZone("2026-12-19T04:00:00Z", "Asia/Shanghai")).toBe("2026-12-19")
      expect(dayKeyInTimeZone("2026-12-19T04:00:00Z", "America/New_York")).toBe("2026-12-18")
    }
    expect(() => dayKeyInTimeZone("2026-12-19T04:00:00Z", "Invalid/Zone")).toThrow(RangeError)
    expect(() => dayKeyInTimeZone("2026-12-19T04:00:00Z", "toString")).toThrow(RangeError)
    expect(() => dayKeyInTimeZone("2026-12-19T04:00:00Z", "constructor")).toThrow(RangeError)
  })

  it("handles historical pre-1995 timezone rules and fixed-offset fast paths accurately", () => {
    // Pacific/Kiritimati was UTC-10 before 1995-01-01 and fixed UTC+14 from 1995-01-01 onward
    expect(dayKeyInTimeZone(0, "Pacific/Kiritimati")).toBe("1969-12-31")
    expect(dayKeyInTimeZone("1994-12-30T23:59:59Z", "Pacific/Kiritimati")).toBe("1994-12-30")
    expect(dayKeyInTimeZone("1995-01-01T00:00:00Z", "Pacific/Kiritimati")).toBe("1995-01-01")
    expect(dayKeyInTimeZone("2026-12-29T12:00:00Z", "Pacific/Kiritimati")).toBe("2026-12-30")

    // Africa/Monrovia used a sub-minute -00:44:30 offset in 1970-1972; same minute crosses midnight
    expect(dayKeyInTimeZone("1971-01-01T00:44:00Z", "Africa/Monrovia")).toBe("1970-12-31")
    expect(dayKeyInTimeZone("1971-01-01T00:44:31Z", "Africa/Monrovia")).toBe("1971-01-01")

    // Eternal fixed-offset fast paths
    expect(dayKeyInTimeZone("2026-12-29T12:00:00Z", "UTC")).toBe("2026-12-29")
    expect(dayKeyInTimeZone("2026-12-29T11:59:59Z", "Etc/GMT+12")).toBe("2026-12-28")
    expect(dayKeyInTimeZone("2026-12-29T10:00:00Z", "Etc/GMT-14")).toBe("2026-12-30")
  })

  it("evicts least-recently-used formatters beyond 64 distinct timezones", () => {
    const zones = Intl.supportedValuesOf("timeZone").slice(0, 70)
    expect(zones.length).toBe(70)
    const instant = "2026-12-19T12:00:00Z"
    const OriginalDateTimeFormat = Intl.DateTimeFormat
    const constructed: string[] = []
    const spy = vi.spyOn(Intl, "DateTimeFormat").mockImplementation(function (
      this: unknown,
      locale?: Intl.LocalesArgument,
      options?: Intl.DateTimeFormatOptions,
    ) {
      if (options?.timeZone) constructed.push(options.timeZone)
      return new OriginalDateTimeFormat(locale, options)
    } as unknown as typeof Intl.DateTimeFormat)
    try {
      // Fill cache to 64 with zones[0..63]
      for (let i = 0; i < 64; i += 1) {
        dayKeyInTimeZone(instant, zones[i]!)
      }
      // Touch zones[0] so it becomes most-recently-used; zones[1] becomes oldest
      dayKeyInTimeZone(instant, zones[0]!)
      // Insert 1 new zone -> should evict zones[1], NOT zones[0]
      dayKeyInTimeZone(instant, zones[64]!)

      constructed.length = 0
      dayKeyInTimeZone(instant, zones[0]!)
      expect(constructed).toEqual([])

      dayKeyInTimeZone(instant, zones[1]!)
      expect(constructed).toEqual([zones[1]])
    } finally {
      spy.mockRestore()
    }
  })
})
