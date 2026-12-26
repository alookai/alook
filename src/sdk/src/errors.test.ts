import { describe, expect, it } from "vitest"
import { COMMUNITY_CONTRACT_VERSION } from "@alook/shared/community-contract"
import {
  AlookApiError,
  AlookCommunityError,
  AlookResourceError,
  AlookSchemaMismatchError,
  AlookUnauthorizedError,
  getReadableErrorMessage,
  humanizeValidationDetail,
  isAbortError,
  parseCommunityReadError,
} from "./errors"

describe("@alook/sdk errors", () => {
  it("constructs AlookApiError with status helper getters", () => {
    const netErr = new AlookApiError("offline", 0, undefined, "/api/community/bots")
    expect(netErr.name).toBe("ApiError")
    expect(netErr.isNetworkError).toBe(true)
    expect(netErr.isRateLimit).toBe(false)
    expect(netErr.isUnauthorized).toBe(false)
    expect(netErr.endpoint).toBe("/api/community/bots")

    const rateErr = new AlookApiError("slow down", 429, ["wait"])
    expect(rateErr.isRateLimit).toBe(true)
    expect(rateErr.details).toEqual(["wait"])

    const unauthErr = new AlookUnauthorizedError("/api/community/me")
    expect(unauthErr).toBeInstanceOf(AlookApiError)
    expect(unauthErr.isUnauthorized).toBe(true)
    expect(unauthErr.status).toBe(401)
    expect(unauthErr.endpoint).toBe("/api/community/me")
  })

  it("constructs AlookCommunityError, AlookResourceError, and AlookSchemaMismatchError", () => {
    const communityErr = new AlookCommunityError(
      { code: "blocked", message: "Blocked", retryable: false, details: ["d1"] },
      403,
      undefined,
      "/api/community/channels/c1",
    )
    expect(communityErr).toBeInstanceOf(AlookApiError)
    expect(communityErr.code).toBe("blocked")
    expect(communityErr.retryable).toBe(false)
    expect(communityErr.message).toBe("Blocked")
    expect(communityErr.details).toEqual(["d1"])

    const cause = new Error("bad json")
    const resourceErr = new AlookResourceError(cause, 200, "/api/community/bots")
    expect(resourceErr.name).toBe("CommunityResourceError")
    expect(resourceErr.cause).toBe(cause)
    expect(resourceErr.status).toBe(200)
    expect(resourceErr.endpoint).toBe("/api/community/bots")

    const schemaErr = new AlookSchemaMismatchError(99)
    expect(schemaErr.name).toBe("AlookSchemaMismatchError")
    expect(schemaErr.expectedVersion).toBe(99)
    expect(schemaErr.message).toBe("This page needs an update")
  })

  it("identifies AbortError values", () => {
    expect(isAbortError(new DOMException("aborted", "AbortError"))).toBe(true)
    expect(isAbortError({ name: "AbortError" })).toBe(true)
    expect(isAbortError(new Error("boom"))).toBe(false)
    expect(isAbortError(null)).toBe(false)
    expect(isAbortError("AbortError")).toBe(false)
  })

  it("parses valid community read errors and rejects malformed envelopes", () => {
    const parsed = parseCommunityReadError(
      {
        contractVersion: COMMUNITY_CONTRACT_VERSION,
        error: { code: "not_found", message: "Missing", retryable: false, details: ["id"] },
      },
      COMMUNITY_CONTRACT_VERSION,
    )
    expect(parsed).toEqual({ code: "not_found", message: "Missing", retryable: false, details: ["id"] })

    const parsedNoDetails = parseCommunityReadError(
      {
        contractVersion: COMMUNITY_CONTRACT_VERSION,
        error: { code: "rate_limited", message: "Wait", retryable: true },
      },
      COMMUNITY_CONTRACT_VERSION,
    )
    expect(parsedNoDetails).toEqual({ code: "rate_limited", message: "Wait", retryable: true })

    expect(() => parseCommunityReadError(null, COMMUNITY_CONTRACT_VERSION)).toThrow("Invalid community error response")
    expect(() => parseCommunityReadError([], COMMUNITY_CONTRACT_VERSION)).toThrow("Invalid community error response")
    expect(() => parseCommunityReadError({ contractVersion: 1, error: {} }, COMMUNITY_CONTRACT_VERSION)).toThrow(
      "Invalid community error response",
    )
    expect(() => parseCommunityReadError({ contractVersion: COMMUNITY_CONTRACT_VERSION, error: [] }, COMMUNITY_CONTRACT_VERSION)).toThrow(
      "Invalid community error response",
    )
    expect(() =>
      parseCommunityReadError(
        { contractVersion: COMMUNITY_CONTRACT_VERSION, error: { code: "unknown_code", message: "x", retryable: false } },
        COMMUNITY_CONTRACT_VERSION,
      ),
    ).toThrow("Invalid community error code")
    expect(() =>
      parseCommunityReadError(
        { contractVersion: COMMUNITY_CONTRACT_VERSION, error: { code: "blocked", message: 123, retryable: false } },
        COMMUNITY_CONTRACT_VERSION,
      ),
    ).toThrow("Invalid community error payload")
    expect(() =>
      parseCommunityReadError(
        { contractVersion: COMMUNITY_CONTRACT_VERSION, error: { code: "blocked", message: "x", retryable: false, details: [123] } },
        COMMUNITY_CONTRACT_VERSION,
      ),
    ).toThrow("Invalid community error details")
  })

  it("humanizes validation error details and selects readable messages", () => {
    expect(humanizeValidationDetail("plain message")).toBe("plain message")
    expect(humanizeValidationDetail("bot_name: required")).toBe("Bot Name is required")
    expect(humanizeValidationDetail("email: email must be valid")).toBe("Email must be valid")
    expect(humanizeValidationDetail(": must not be empty")).toBe("must not be empty")

    expect(getReadableErrorMessage("validation error", ["display_name: required"])).toBe("Display Name is required")
    expect(getReadableErrorMessage("validation error", [])).toBe("validation error")
    expect(getReadableErrorMessage("Server down", ["ignored"])).toBe("Server down")
    expect(getReadableErrorMessage(undefined, undefined)).toBeUndefined()
  })
})
