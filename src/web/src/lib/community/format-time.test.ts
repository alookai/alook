import { common_time_awake_days } from "#paraglide/messages/common_time_awake_days"
import { common_time_awake_hours } from "#paraglide/messages/common_time_awake_hours"
import { common_time_awake_less_than_min } from "#paraglide/messages/common_time_awake_less_than_min"
import { common_time_awake_minutes } from "#paraglide/messages/common_time_awake_minutes"
import { common_time_days_ago_nbsp } from "#paraglide/messages/common_time_days_ago_nbsp"
import { common_time_expired } from "#paraglide/messages/common_time_expired"
import { common_time_expires_when } from "#paraglide/messages/common_time_expires_when"
import { common_time_hours_ago_nbsp } from "#paraglide/messages/common_time_hours_ago_nbsp"
import { common_time_in_days } from "#paraglide/messages/common_time_in_days"
import { common_time_in_hours } from "#paraglide/messages/common_time_in_hours"
import { common_time_in_less_than_min } from "#paraglide/messages/common_time_in_less_than_min"
import { common_time_in_minutes } from "#paraglide/messages/common_time_in_minutes"
import { common_time_minutes_ago_nbsp } from "#paraglide/messages/common_time_minutes_ago_nbsp"
import { common_time_never_expires } from "#paraglide/messages/common_time_never_expires"
import { common_time_now } from "#paraglide/messages/common_time_now"
import { common_time_on_date } from "#paraglide/messages/common_time_on_date"
import { common_time_yesterday } from "#paraglide/messages/common_time_yesterday"
import { common_time_yesterday_at } from "#paraglide/messages/common_time_yesterday_at"
import { home_demo_today } from "#paraglide/messages/home_demo_today"
import { setLocale } from "#paraglide/runtime"
import { afterEach, describe, expect, it } from "vitest"
import {
  formatAwakeDuration,
  formatDateLabel,
  formatExpiryTime,
  formatInviteExpiry,
  formatMessageTime,
  formatRelativeTime,
} from "./format-time"

afterEach(() => {
  setLocale("en")
})

describe("formatExpiryTime", () => {
  const now = Date.parse("2026-12-10T12:00:00.000Z")

  it("returns 'expired' for past timestamps and 'in\u00A0<1m' for imminent expirations", () => {
    expect(formatExpiryTime("2026-12-10T11:59:59.000Z", now)).toBe("expired")
    expect(formatExpiryTime("2026-12-10T12:00:00.000Z", now)).toBe("expired")
    expect(formatExpiryTime("2026-12-10T12:00:30.000Z", now)).toBe("in\u00A0<1m")
  })

  it("formats future minutes, hours, and days cleanly with non-breaking spaces", () => {
    expect(formatExpiryTime("2026-12-10T12:30:00.000Z", now)).toBe("in\u00A030m")
    expect(formatExpiryTime("2026-12-10T18:00:00.000Z", now)).toBe("in\u00A06h")
    expect(formatExpiryTime("2026-12-11T12:00:00.000Z", now)).toBe("in\u00A01d")
    expect(formatExpiryTime("2026-12-17T12:00:00.000Z", now)).toBe("in\u00A07d")
    expect(formatExpiryTime("2027-01-09T11:58:00.000Z", now)).toBe("in\u00A030d")
  })

  it("returns original input string for invalid timestamps", () => {
    expect(formatExpiryTime("not-a-date", now)).toBe("not-a-date")
  })

  it("formats invite expiry labels for permanent, expired, and active links", () => {
    expect(formatInviteExpiry(null, now)).toBe("never expires")
    expect(formatInviteExpiry(undefined, now)).toBe("never expires")
    expect(formatInviteExpiry("2026-12-10T11:59:59.000Z", now)).toBe("expired")
    expect(formatInviteExpiry("2026-12-17T12:00:00.000Z", now)).toBe("expires in\u00A07d")
  })
})

describe("formatRelativeTime", () => {
  it("handles invalid, recent, and elapsed timestamps with non-breaking spaces", () => {
    expect(formatRelativeTime("invalid-date")).toBe("invalid-date")
    expect(formatRelativeTime(new Date(Date.now() - 5_000).toISOString())).toBe("now")
    expect(formatRelativeTime(new Date(Date.now() - 5 * 60_000).toISOString())).toBe("5m\u00A0ago")
    expect(formatRelativeTime(new Date(Date.now() - 2 * 3_600_000).toISOString())).toBe("2h\u00A0ago")
    expect(formatRelativeTime(new Date(Date.now() - 3 * 86_400_000).toISOString())).toBe("3d\u00A0ago")
  })
})

describe("formatAwakeDuration", () => {
  it("binds Awake and duration values with a non-breaking space", () => {
    expect(formatAwakeDuration("invalid-date")).toBe("")
    expect(formatAwakeDuration(new Date(Date.now() - 10_000).toISOString())).toBe("Awake\u00A0<1m")
    expect(formatAwakeDuration(new Date(Date.now() - 7 * 60_000).toISOString())).toBe("Awake\u00A07m")
    expect(formatAwakeDuration(new Date(Date.now() - 2 * 3_600_000).toISOString())).toBe("Awake\u00A02h")
    expect(formatAwakeDuration(new Date(Date.now() - 3 * 86_400_000).toISOString())).toBe("Awake\u00A03d")
  })
})

describe("locale-aware time formatters", () => {
  it("reacts to active locale across relative, message, date, expiry, and awake helpers", () => {
    setLocale("zh-CN")
    const now = new Date()
    const yesterday = new Date(now)
    yesterday.setDate(now.getDate() - 1)
    const older = new Date(2025, 0, 15, 9, 30, 0)
    const farFuture = new Date(now.getTime() + 45 * 86_400_000)

    const timeFmt = new Intl.DateTimeFormat("zh-CN", { hour: "numeric", minute: "2-digit" })
    const dateFmt = new Intl.DateTimeFormat("zh-CN", { month: "short", day: "numeric", year: "numeric" })
    const fullFmt = new Intl.DateTimeFormat("zh-CN", {
      month: "short",
      day: "numeric",
      year: "numeric",
      hour: "numeric",
      minute: "2-digit",
    })

    expect(formatMessageTime(undefined)).toBe("")
    expect(formatMessageTime("bad")).toBe("bad")
    expect(formatMessageTime(now.toISOString())).toBe(timeFmt.format(now))
    expect(formatMessageTime(yesterday.toISOString())).toBe(
      common_time_yesterday_at({ time: timeFmt.format(yesterday) }),
    )
    expect(formatMessageTime(older.toISOString())).toBe(fullFmt.format(older))

    expect(formatDateLabel("bad")).toBe("bad")
    expect(formatDateLabel(now.toISOString())).toBe(home_demo_today())
    expect(formatDateLabel(yesterday.toISOString())).toBe(common_time_yesterday())
    expect(formatDateLabel(older.toISOString())).toBe(dateFmt.format(older))

    const nowMs = now.getTime()
    expect(formatRelativeTime(new Date(nowMs - 5_000).toISOString(), nowMs)).toBe(common_time_now())
    expect(formatRelativeTime(new Date(nowMs - 5 * 60_000).toISOString(), nowMs)).toBe(
      common_time_minutes_ago_nbsp({ count: "5" }),
    )
    expect(formatRelativeTime(new Date(nowMs - 2 * 3_600_000).toISOString(), nowMs)).toBe(
      common_time_hours_ago_nbsp({ count: "2" }),
    )
    expect(formatRelativeTime(new Date(nowMs - 3 * 86_400_000).toISOString(), nowMs)).toBe(
      common_time_days_ago_nbsp({ count: "3" }),
    )
    expect(formatRelativeTime(older.toISOString(), nowMs)).toBe(dateFmt.format(older))

    expect(formatExpiryTime(new Date(nowMs - 1_000).toISOString(), nowMs)).toBe(common_time_expired())
    expect(formatExpiryTime(new Date(nowMs + 30_000).toISOString(), nowMs)).toBe(common_time_in_less_than_min())
    expect(formatExpiryTime(new Date(nowMs + 30 * 60_000).toISOString(), nowMs)).toBe(
      common_time_in_minutes({ count: "30" }),
    )
    expect(formatExpiryTime(new Date(nowMs + 6 * 3_600_000).toISOString(), nowMs)).toBe(
      common_time_in_hours({ count: "6" }),
    )
    expect(formatExpiryTime(new Date(nowMs + 7 * 86_400_000).toISOString(), nowMs)).toBe(
      common_time_in_days({ count: "7" }),
    )
    expect(formatExpiryTime(farFuture.toISOString(), nowMs)).toBe(
      common_time_on_date({ date: dateFmt.format(farFuture) }),
    )

    expect(formatInviteExpiry(null, nowMs)).toBe(common_time_never_expires())
    expect(formatInviteExpiry(new Date(nowMs - 1_000).toISOString(), nowMs)).toBe(common_time_expired())
    expect(formatInviteExpiry(new Date(nowMs + 7 * 86_400_000).toISOString(), nowMs)).toBe(
      common_time_expires_when({ when: common_time_in_days({ count: "7" }) }),
    )

    expect(formatAwakeDuration(new Date(Date.now() - 10_000).toISOString())).toBe(common_time_awake_less_than_min())
    expect(formatAwakeDuration(new Date(Date.now() - 7 * 60_000).toISOString())).toBe(
      common_time_awake_minutes({ count: "7" }),
    )
    expect(formatAwakeDuration(new Date(Date.now() - 2 * 3_600_000).toISOString())).toBe(
      common_time_awake_hours({ count: "2" }),
    )
    expect(formatAwakeDuration(new Date(Date.now() - 3 * 86_400_000).toISOString())).toBe(
      common_time_awake_days({ count: "3" }),
    )
  })
})
