import { describe, it, expect } from "vitest"
import { formatExpiryTime, formatRelativeTime } from "./format-time"

describe("formatExpiryTime", () => {
  const now = Date.parse("2026-12-10T12:00:00.000Z")

  it("returns 'expired' for past timestamps and 'in <1m' for imminent expirations", () => {
    expect(formatExpiryTime("2026-12-10T11:59:59.000Z", now)).toBe("expired")
    expect(formatExpiryTime("2026-12-10T12:00:00.000Z", now)).toBe("expired")
    expect(formatExpiryTime("2026-12-10T12:00:30.000Z", now)).toBe("in <1m")
  })

  it("formats future minutes, hours, and days cleanly", () => {
    expect(formatExpiryTime("2026-12-10T12:30:00.000Z", now)).toBe("in 30m")
    expect(formatExpiryTime("2026-12-10T18:00:00.000Z", now)).toBe("in 6h")
    expect(formatExpiryTime("2026-12-11T12:00:00.000Z", now)).toBe("in 1d")
    expect(formatExpiryTime("2026-12-17T12:00:00.000Z", now)).toBe("in 7d")
    expect(formatExpiryTime("2027-01-09T11:58:00.000Z", now)).toBe("in 30d")
  })

  it("returns original input string for invalid timestamps", () => {
    expect(formatExpiryTime("not-a-date", now)).toBe("not-a-date")
  })
})

describe("formatRelativeTime", () => {
  it("handles invalid and recent past timestamps", () => {
    expect(formatRelativeTime("invalid-date")).toBe("invalid-date")
    expect(formatRelativeTime(new Date(Date.now() - 5_000).toISOString())).toBe("now")
  })
})
