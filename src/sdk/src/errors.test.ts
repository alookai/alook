import { describe, expect, it } from "vitest"
import { COMMUNITY_CONTRACT_VERSION as V } from "@alook/shared/community-contract"
import {
  AlookApiError,
  AlookCommunityError,
  AlookResourceError,
  AlookSchemaMismatchError,
  AlookUnauthorizedError,
  getReadableErrorMessage,
  isAbortError,
  parseCommunityReadError,
} from "./errors"

describe("@alook/sdk errors", () => {
  it("constructs error classes, parses community errors, and humanizes details", () => {
    const net = new AlookApiError("offline", 0, undefined, "/api/community/bots")
    expect([net.name, net.isNetworkError, net.isRateLimit, net.isUnauthorized])
      .toEqual(["ApiError", true, false, false])
    expect(new AlookApiError("slow", 429, ["w"]).isRateLimit).toBe(true)
    expect(new AlookUnauthorizedError("/me")).toMatchObject({ status: 401, isUnauthorized: true })
    expect(new AlookCommunityError({ code: "blocked", message: "No", retryable: false, details: ["d"] }, 403))
      .toMatchObject({ code: "blocked", retryable: false, details: ["d"] })
    expect(new AlookResourceError(new Error("bad"), 200, "/x"))
      .toMatchObject({ name: "CommunityResourceError", status: 200 })
    expect(new AlookSchemaMismatchError(99)).toMatchObject({ name: "AlookSchemaMismatchError", expectedVersion: 99 })
    expect(isAbortError(new DOMException("x", "AbortError"))).toBe(true)
    expect(isAbortError({ name: "AbortError" })).toBe(true)
    expect(isAbortError(new Error("boom"))).toBe(false)
    expect(isAbortError(null)).toBe(false)

    const valid = { code: "not_found", message: "M", retryable: false, details: ["id"] }
    expect(parseCommunityReadError({ contractVersion: V, error: valid }, V)).toEqual(valid)
    const rateLimited = { code: "rate_limited", message: "W", retryable: true }
    expect(parseCommunityReadError({ contractVersion: V, error: rateLimited }, V)).toEqual(rateLimited)
    for (const bad of [
      null, [], { contractVersion: 1, error: {} }, { contractVersion: V, error: [] },
      { contractVersion: V, error: { code: "unknown", message: "x", retryable: false } },
      { contractVersion: V, error: { code: "blocked", message: 1, retryable: false } },
      { contractVersion: V, error: { code: "blocked", message: "x", retryable: false, details: [1] } },
    ]) expect(() => parseCommunityReadError(bad, V)).toThrow()

    expect(getReadableErrorMessage("validation error", ["plain"])).toBe("plain")
    expect(getReadableErrorMessage("validation error", ["bot_name: required"])).toBe("Bot Name is required")
    expect(getReadableErrorMessage("validation error", ["email: email invalid"])).toBe("Email invalid")
    expect(getReadableErrorMessage("validation error", [": empty"])).toBe("empty")
    expect(getReadableErrorMessage("validation error", ["display_name: required"])).toBe("Display Name is required")
    expect(getReadableErrorMessage("validation error", [])).toBe("validation error")
    expect(getReadableErrorMessage("Down", ["x"])).toBe("Down")
    expect(getReadableErrorMessage(undefined, undefined)).toBeUndefined()
  })
})
