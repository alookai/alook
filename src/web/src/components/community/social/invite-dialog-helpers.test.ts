import { describe, it, expect } from "vitest"
import { MAX_INVITE_EXPIRY_DAYS } from "@alook/shared"
import {
  buildInviteCreateOptions,
  formatInviteLinkSummary,
} from "./invite-dialog"

describe("buildInviteCreateOptions", () => {
  const now = Date.parse("2026-12-10T12:00:00.000Z")

  it("returns empty options for never + unlimited", () => {
    expect(buildInviteCreateOptions("never", "unlimited", now)).toEqual({})
  })

  it("computes expiresAt and maxUses for bounded presets", () => {
    expect(buildInviteCreateOptions("7d", "10", now)).toEqual({
      expiresAt: "2026-12-17T12:00:00.000Z",
      maxUses: 10,
    })
    expect(buildInviteCreateOptions("30m", "1", now)).toEqual({
      expiresAt: "2026-12-10T12:30:00.000Z",
      maxUses: 1,
    })
  })

  it("subtracts a clock-skew buffer from the 30-day preset so it stays strictly within MAX_INVITE_EXPIRY_DAYS", () => {
    const opts = buildInviteCreateOptions("30d", "unlimited", now)
    expect(opts.maxUses).toBeUndefined()
    expect(opts.expiresAt).toBeDefined()
    const deltaMs = Date.parse(opts.expiresAt!) - now
    const maxMs = MAX_INVITE_EXPIRY_DAYS * 24 * 60 * 60 * 1000
    expect(deltaMs).toBeLessThan(maxMs)
    expect(deltaMs).toBeGreaterThan(maxMs - 5 * 60 * 1000)
  })
})

describe("formatInviteLinkSummary", () => {
  const now = Date.parse("2026-12-10T12:00:00.000Z")

  it("formats default unlimited/never-expiring links", () => {
    expect(formatInviteLinkSummary({ uses: 0, maxUses: null, expiresAt: null }, now)).toBe(
      "Never expires · Unlimited uses",
    )
  })

  it("formats bounded links with singular/plural use count and future expiry", () => {
    expect(formatInviteLinkSummary({ uses: 0, maxUses: 1, expiresAt: "2026-12-10T13:00:00.000Z" }, now)).toBe(
      "Expires in\u00A01h · 0 / 1 use",
    )
    expect(formatInviteLinkSummary({ uses: 3, maxUses: 10, expiresAt: "2026-12-17T12:00:00.000Z" }, now)).toBe(
      "Expires in\u00A07d · 3 / 10 uses",
    )
  })

  it("marks already-elapsed links as Expired", () => {
    expect(formatInviteLinkSummary({ uses: 1, maxUses: 5, expiresAt: "2026-12-10T11:00:00.000Z" }, now)).toBe(
      "Expired · 1 / 5 uses",
    )
  })
})
