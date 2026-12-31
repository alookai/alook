import * as m from "#paraglide/messages"
import { setLocale } from "#paraglide/runtime"
import { afterEach, describe, expect, it } from "vitest"
import {
  formatQuotaResetInline,
  resetLabel,
  resolveQuotaResetState,
} from "./quota-helpers"

const NOW = Date.parse("2026-12-08T09:19:00.000Z")

afterEach(() => {
  setLocale("en", { reload: false })
})

describe("quota-helpers reset formatting", () => {
  it("resolves structured reset states across all duration and unavailable branches", () => {
    expect(resolveQuotaResetState({ resetsAt: undefined }, NOW)).toEqual({ kind: "unavailable" })
    expect(resolveQuotaResetState({ resetsAt: "not-a-date" }, NOW)).toEqual({ kind: "unavailable" })
    expect(resolveQuotaResetState({ resetsAt: "2026-12-07T09:19:00.000Z" }, NOW)).toEqual({
      kind: "at",
      date: new Date("2026-12-07T09:19:00.000Z"),
    })
    expect(resolveQuotaResetState({ resetsAt: "2026-12-08T09:19:30.000Z" }, NOW)).toEqual({
      kind: "lt_min",
    })
    expect(resolveQuotaResetState({ resetsAt: "2026-12-12T22:57:00.000Z" }, NOW)).toEqual({
      kind: "days_hours",
      days: 4,
      hours: 13,
    })
    expect(resolveQuotaResetState({ resetsAt: "2026-12-10T09:19:00.000Z" }, NOW)).toEqual({
      kind: "days",
      days: 2,
    })
    expect(resolveQuotaResetState({ resetsAt: "2026-12-08T13:06:00.000Z" }, NOW)).toEqual({
      kind: "hours_mins",
      hours: 3,
      mins: 47,
    })
    expect(resolveQuotaResetState({ resetsAt: "2026-12-08T12:19:00.000Z" }, NOW)).toEqual({
      kind: "hours",
      hours: 3,
    })
    expect(resolveQuotaResetState({ resetsAt: "2026-12-08T10:01:00.000Z" }, NOW)).toEqual({
      kind: "mins",
      mins: 42,
    })
  })

  it("formats standalone and inline reset strings in English and returns null when unavailable", () => {
    expect(resetLabel({ resetsAt: undefined }, NOW)).toBe("Reset unavailable")
    expect(formatQuotaResetInline({ resetsAt: undefined }, NOW)).toBeNull()
    expect(formatQuotaResetInline({ resetsAt: "invalid" }, NOW)).toBeNull()

    expect(resetLabel({ resetsAt: "2026-12-08T09:19:30.000Z" }, NOW)).toBe("Resets in <1m")
    expect(formatQuotaResetInline({ resetsAt: "2026-12-08T09:19:30.000Z" }, NOW))
      .toBe("resets in <1m")

    expect(resetLabel({ resetsAt: "2026-12-12T22:57:00.000Z" }, NOW)).toBe("Resets in 4d 13h")
    expect(formatQuotaResetInline({ resetsAt: "2026-12-12T22:57:00.000Z" }, NOW))
      .toBe("resets in 4d 13h")

    expect(resetLabel({ resetsAt: "2026-12-10T09:19:00.000Z" }, NOW)).toBe("Resets in 2d")
    expect(formatQuotaResetInline({ resetsAt: "2026-12-10T09:19:00.000Z" }, NOW))
      .toBe("resets in 2d")

    expect(resetLabel({ resetsAt: "2026-12-08T13:06:00.000Z" }, NOW)).toBe("Resets in 3h 47m")
    expect(formatQuotaResetInline({ resetsAt: "2026-12-08T13:06:00.000Z" }, NOW))
      .toBe("resets in 3h 47m")

    expect(resetLabel({ resetsAt: "2026-12-08T12:19:00.000Z" }, NOW)).toBe("Resets in 3h")
    expect(formatQuotaResetInline({ resetsAt: "2026-12-08T12:19:00.000Z" }, NOW))
      .toBe("resets in 3h")

    expect(resetLabel({ resetsAt: "2026-12-08T10:01:00.000Z" }, NOW)).toBe("Resets in 42m")
    expect(formatQuotaResetInline({ resetsAt: "2026-12-08T10:01:00.000Z" }, NOW))
      .toBe("resets in 42m")

    expect(resetLabel({ resetsAt: "2026-12-07T09:19:00.000Z" }, NOW)).toMatch(/^Resets /)
    expect(formatQuotaResetInline({ resetsAt: "2026-12-07T09:19:00.000Z" }, NOW))
      .toMatch(/^resets /)
  })

  it("switches locale dynamically for both copy and Intl date formatting", () => {
    const enPast = resetLabel({ resetsAt: "2026-12-07T09:19:00.000Z" }, NOW)
    setLocale("zh-CN", { reload: false })

    expect(resetLabel({ resetsAt: undefined }, NOW))
      .toBe(m.community_bots_quota_reset_unavailable())
    expect(formatQuotaResetInline({ resetsAt: undefined }, NOW)).toBeNull()
    expect(resetLabel({ resetsAt: "2026-12-08T09:19:30.000Z" }, NOW))
      .toBe(m.community_bots_quota_resets_lt_min())
    expect(formatQuotaResetInline({ resetsAt: "2026-12-08T09:19:30.000Z" }, NOW))
      .toBe(m.community_bots_quota_resets_inline_lt_min())
    expect(resetLabel({ resetsAt: "2026-12-12T22:57:00.000Z" }, NOW))
      .toBe(m.community_bots_quota_resets_days_hours({ days: 4, hours: 13 }))
    expect(formatQuotaResetInline({ resetsAt: "2026-12-12T22:57:00.000Z" }, NOW))
      .toBe(m.community_bots_quota_resets_inline_days_hours({ days: 4, hours: 13 }))
    expect(resetLabel({ resetsAt: "2026-12-10T09:19:00.000Z" }, NOW))
      .toBe(m.community_bots_quota_resets_days({ days: 2 }))
    expect(formatQuotaResetInline({ resetsAt: "2026-12-10T09:19:00.000Z" }, NOW))
      .toBe(m.community_bots_quota_resets_inline_days({ days: 2 }))
    expect(resetLabel({ resetsAt: "2026-12-08T13:06:00.000Z" }, NOW))
      .toBe(m.community_bots_quota_resets_hours_mins({ hours: 3, mins: 47 }))
    expect(formatQuotaResetInline({ resetsAt: "2026-12-08T13:06:00.000Z" }, NOW))
      .toBe(m.community_bots_quota_resets_inline_hours_mins({ hours: 3, mins: 47 }))
    expect(resetLabel({ resetsAt: "2026-12-08T12:19:00.000Z" }, NOW))
      .toBe(m.community_bots_quota_resets_hours({ hours: 3 }))
    expect(formatQuotaResetInline({ resetsAt: "2026-12-08T12:19:00.000Z" }, NOW))
      .toBe(m.community_bots_quota_resets_inline_hours({ hours: 3 }))
    expect(resetLabel({ resetsAt: "2026-12-08T10:01:00.000Z" }, NOW))
      .toBe(m.community_bots_quota_resets_mins({ mins: 42 }))
    expect(formatQuotaResetInline({ resetsAt: "2026-12-08T10:01:00.000Z" }, NOW))
      .toBe(m.community_bots_quota_resets_inline_mins({ mins: 42 }))

    const zhPast = resetLabel({ resetsAt: "2026-12-07T09:19:00.000Z" }, NOW)
    const zhInlinePast = formatQuotaResetInline({ resetsAt: "2026-12-07T09:19:00.000Z" }, NOW)
    expect(zhPast).not.toBe(enPast)
    expect(zhInlinePast).not.toBeNull()
    expect(zhInlinePast).not.toMatch(/^resets /)
  })
})
