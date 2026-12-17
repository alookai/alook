import { describe, expect, it } from "vitest"
import {
  getAuthOtpIpRateLimitPolicy,
  normalizeRateLimitClientIp,
  resolveAuthRateLimitIpKey,
} from "./auth-client-ip"

describe("auth client IP normalization and rate-limit policy", () => {
  it("normalizes IPv4 to /32 and unwraps IPv4-mapped IPv6 (dotted and hex) to the same IPv4", () => {
    expect(normalizeRateLimitClientIp("198.51.100.7")).toBe("198.51.100.7")
    expect(normalizeRateLimitClientIp("  198.51.100.7  ")).toBe("198.51.100.7")
    expect(normalizeRateLimitClientIp("::ffff:198.51.100.7")).toBe("198.51.100.7")
    expect(normalizeRateLimitClientIp("::FFFF:198.51.100.7")).toBe("198.51.100.7")
    expect(normalizeRateLimitClientIp("0:0:0:0:0:ffff:198.51.100.7")).toBe("198.51.100.7")
    expect(normalizeRateLimitClientIp("::ffff:c633:6407")).toBe("198.51.100.7")
    expect(normalizeRateLimitClientIp("[::ffff:127.0.0.1]")).toBe("127.0.0.1")
    expect(normalizeRateLimitClientIp("::ffff:7f00:1")).toBe("127.0.0.1")
  })

  it("normalizes IPv6 addresses to canonical /64 network prefixes regardless of host-part rotation", () => {
    const expected = "2001:0db8:85a3:0042::/64"
    expect(normalizeRateLimitClientIp("2001:db8:85a3:42::1")).toBe(expected)
    expect(normalizeRateLimitClientIp("2001:0DB8:85A3:0042:dead:beef:cafe:1234")).toBe(expected)
    expect(normalizeRateLimitClientIp("[2001:db8:85a3:42:ffff:ffff:ffff:ffff]%eth0")).toBe(expected)
    expect(normalizeRateLimitClientIp("::1")).toBe("0000:0000:0000:0000::/64")
    expect(normalizeRateLimitClientIp("2001:db8::198.51.100.7")).toBe("2001:0db8:0000:0000::/64")
    expect(normalizeRateLimitClientIp("::198.51.100.7")).toBe("0000:0000:0000:0000::/64")
  })

  it("rejects empty or invalid IP header strings", () => {
    expect(normalizeRateLimitClientIp(undefined)).toBeNull()
    expect(normalizeRateLimitClientIp("")).toBeNull()
    expect(normalizeRateLimitClientIp("   ")).toBeNull()
    expect(normalizeRateLimitClientIp("999.1.1.1")).toBeNull()
    expect(normalizeRateLimitClientIp("01.2.3.4")).toBeNull()
    expect(normalizeRateLimitClientIp("2001::db8::1")).toBeNull()
    expect(normalizeRateLimitClientIp("not-an-ip")).toBeNull()
  })

  it("hashes normalized cf-connecting-ip identically across rotated IPv6 /64 hosts and ignores X-Forwarded-For", async () => {
    const keyA = await resolveAuthRateLimitIpKey(
      new Headers({ "cf-connecting-ip": "2001:db8:abcd:1::1111" }),
    )
    const keyB = await resolveAuthRateLimitIpKey(
      new Headers({ "CF-Connecting-IP": "2001:0db8:abcd:0001:9999:8888:7777:6666" }),
    )
    const keyC = await resolveAuthRateLimitIpKey(
      new Headers({ "cf-connecting-ip": "2001:db8:abcd:2::1111" }),
    )
    const mappedV4 = await resolveAuthRateLimitIpKey(
      new Headers({ "cf-connecting-ip": "::ffff:198.51.100.7" }),
    )
    const plainV4 = await resolveAuthRateLimitIpKey(
      new Headers({ "cf-connecting-ip": "198.51.100.7" }),
    )

    expect(keyA).toMatch(/^[0-9a-f]{64}$/)
    expect(keyA).toBe(keyB)
    expect(keyA).not.toBe(keyC)
    expect(mappedV4).toBe(plainV4)

    expect(
      await resolveAuthRateLimitIpKey(new Headers({ "x-forwarded-for": "198.51.100.7" })),
    ).toBeNull()
    expect(await resolveAuthRateLimitIpKey(undefined)).toBeNull()
  })

  it("resolves default and overridden IP OTP rate-limit policies", () => {
    expect(getAuthOtpIpRateLimitPolicy({})).toEqual({ max: 20, windowMs: 600_000 })
    expect(
      getAuthOtpIpRateLimitPolicy({
        AUTH_OTP_IP_RATE_LIMIT_MAX: "8",
        AUTH_OTP_IP_RATE_LIMIT_WINDOW_SEC: "120",
      }),
    ).toEqual({ max: 8, windowMs: 120_000 })
    expect(
      getAuthOtpIpRateLimitPolicy({
        AUTH_OTP_IP_RATE_LIMIT_MAX: "0",
        AUTH_OTP_IP_RATE_LIMIT_WINDOW_SEC: "-5",
      }),
    ).toEqual({ max: 20, windowMs: 600_000 })
    expect(
      getAuthOtpIpRateLimitPolicy({
        AUTH_OTP_IP_RATE_LIMIT_MAX: "12abc",
        AUTH_OTP_IP_RATE_LIMIT_WINDOW_SEC: "999999",
      }),
    ).toEqual({ max: 20, windowMs: 3_600_000 })
  })
})
