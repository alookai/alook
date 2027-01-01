import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import * as unmappedTelemetry from "./unmapped-error-telemetry"
import {
  ApiError,
  CommunityApiError,
  CommunityResourceError,
  UnauthorizedError,
  formatApiError,
  getErrorDomainCode,
  getErrorMessage,
  type FeatureErrorMap,
} from "./errors"
import { BusinessSchemaMismatch } from "./business-schema-lifecycle"

describe("ApiError", () => {
  it("creates an error with message and status", () => {
    const err = new ApiError("not found", 404);
    expect(err.message).toBe("not found");
    expect(err.status).toBe(404);
    expect(err.name).toBe("ApiError");
  });

  it("stores optional details array", () => {
    const err = new ApiError("bad request", 400, ["field is required", "name too long"]);
    expect(err.details).toEqual(["field is required", "name too long"]);
  });

  it("details is undefined when not provided", () => {
    const err = new ApiError("server error", 500);
    expect(err.details).toBeUndefined();
  });

  it("is an instance of Error", () => {
    const err = new ApiError("test", 500);
    expect(err).toBeInstanceOf(Error);
  });

  describe("isNetworkError", () => {
    it("returns true for status 0", () => {
      const err = new ApiError("network", 0);
      expect(err.isNetworkError).toBe(true);
    });

    it("returns false for other statuses", () => {
      expect(new ApiError("", 500).isNetworkError).toBe(false);
      expect(new ApiError("", 404).isNetworkError).toBe(false);
    });
  });

  describe("isRateLimit", () => {
    it("returns true for status 429", () => {
      const err = new ApiError("rate limited", 429);
      expect(err.isRateLimit).toBe(true);
    });

    it("returns false for other statuses", () => {
      expect(new ApiError("", 500).isRateLimit).toBe(false);
      expect(new ApiError("", 400).isRateLimit).toBe(false);
    });
  });

  describe("isUnauthorized", () => {
    it("returns true for status 401", () => {
      const err = new ApiError("unauthorized", 401);
      expect(err.isUnauthorized).toBe(true);
    });

    it("returns false for other statuses", () => {
      expect(new ApiError("", 403).isUnauthorized).toBe(false)
      expect(new ApiError("", 200).isUnauthorized).toBe(false)
    })
  })
})

describe("Stripe-pattern error resolution (lib/errors.ts)", () => {
  it("normalizes domainCode across ApiError, CommunityApiError, and plain objects", () => {
    const apiErr = new ApiError("Limit", 409, undefined, "/api/community/machines/pair", {
      domainCode: "MACHINE_LIMIT_REACHED",
      params: { max: 5 },
    })
    expect(getErrorDomainCode(apiErr)).toBe("machine_limit_reached")
    expect(getErrorDomainCode({ code: "FILE_TOO_LARGE" })).toBe("file_too_large")
    expect(getErrorDomainCode({ serverCode: "bot_inactive" })).toBe("bot_inactive")
    expect(getErrorDomainCode({ domainCode: "invalid space" })).toBeUndefined()
    expect(getErrorDomainCode(null)).toBeUndefined()
  })

  it("resolves feature map -> core leaf keys -> localized fallback without leaking raw English", () => {
    const map: FeatureErrorMap = {
      machine_limit_reached: (params) => `Limit of ${String(params?.max ?? 0)} reached`,
      idempotency_conflict: () => "Already processed",
      busy: () => "Another action is active",
    }

    const mapped = new CommunityApiError(
      {
        code: "idempotency_conflict",
        message: "Raw English limit text",
        retryable: false,
        domainCode: "machine_limit_reached",
        params: { max: 5 },
      },
      409,
    )
    expect(formatApiError(mapped, "Fallback", map)).toEqual({
      message: "Limit of 5 reached",
      retryable: false,
      kind: "conflict",
      code: "idempotency_conflict",
      domainCode: "machine_limit_reached",
      params: { max: 5 },
    })

    const coarseMapped = new ApiError("Conflict", 409, undefined, "/api/x", {
      code: "idempotency_conflict",
    })
    expect(getErrorMessage(coarseMapped, "Fallback", map)).toBe("Already processed")

    const nativeObj = { code: "busy", message: "raw native text" }
    expect(getErrorMessage(nativeObj, "Fallback", map)).toBe("Another action is active")

    const malformedNative = {
      code: "machine_limit_reached",
      params: { max: 4, nested: { bad: true }, inf: Number.POSITIVE_INFINITY, BadKey: "drop" },
    }
    const formattedNative = formatApiError(malformedNative, "Fallback", map)
    expect(formattedNative).toEqual({
      message: "Limit of 4 reached",
      retryable: false,
      kind: "unknown",
      code: "machine_limit_reached",
      domainCode: "machine_limit_reached",
      params: { max: 4 },
    })

    const cases: Array<[unknown, string]> = [
      [
        new ApiError("raw timeout", 0, undefined, "/x", { kind: "timeout", code: "timeout" }),
        "Request timed out.",
      ],
      [
        new ApiError("raw offline", 0, undefined, "/x", { kind: "network", code: "network_error" }),
        "You're offline. Try again.",
      ],
      [new UnauthorizedError("/x"), "Sign in again to continue."],
      [
        new ApiError("waf", 403, undefined, "/x", {
          kind: "network_blocked",
          code: "network_blocked",
          retryable: true,
        }),
        "Couldn't connect. Try another network.",
      ],
      [
        new ApiError("429", 429, undefined, "/x", {
          kind: "rate_limited",
          code: "rate_limited",
          retryable: true,
        }),
        "Too many requests. Try again shortly.",
      ],
      [
        new ApiError("500", 500, undefined, "/x", {
          kind: "server",
          code: "server_error",
          retryable: true,
        }),
        "Something went wrong.",
      ],
      [
        new ApiError("blocked", 403, undefined, "/x", { kind: "permission", code: "blocked" }),
        "You're blocked from this action.",
      ],
      [
        new ApiError("denied", 403, undefined, "/x", { kind: "permission", code: "not_allowed" }),
        "You don't have permission.",
      ],
      [
        new CommunityResourceError(new Error("raw")),
        "Couldn't load this content. Try again.",
      ],
      [new BusinessSchemaMismatch(99), "This page needs an update"],
      [new DOMException("slow", "TimeoutError"), "Request timed out."],
    ]
    for (const [error, expected] of cases) {
      expect(getErrorMessage(error, "Fallback")).toBe(expected)
    }

    // Uncoded 4xx falls back to caller's localized fallback rather than leaking raw server English prose
    expect(getErrorMessage(new ApiError("Raw unlocalized backend English", 400), "Localized fallback")).toBe(
      "Localized fallback",
    )
    expect(getErrorMessage(new ApiError("Raw unlocalized conflict", 409), "Localized fallback")).toBe(
      "Localized fallback",
    )
  })

  describe("unmapped error-code telemetry wiring", () => {
    let reportSpy: ReturnType<typeof vi.spyOn>

    beforeEach(() => {
      reportSpy = vi.spyOn(unmappedTelemetry, "reportUnmappedErrorCode").mockImplementation(() => {})
    })

    afterEach(() => {
      reportSpy.mockRestore()
    })

    it("reports only AlookApiError domainCode that falls through both feature map and core handlers", () => {
      const map: FeatureErrorMap = { known_feature_code: () => "Mapped" }

      // 1. Mapped feature code -> 0 reports.
      const mapped = new ApiError("Mapped", 400, undefined, "/x", { domainCode: "known_feature_code" })
      expect(formatApiError(mapped, "Fallback", map).message).toBe("Mapped")
      expect(reportSpy).not.toHaveBeenCalled()

      // 2. Core-handled AlookApiError (e.g. 403 permission / 500 server) -> 0 reports even with domainCode.
      const coreHandled = new ApiError("Denied", 403, undefined, "/x", {
        kind: "permission",
        domainCode: "custom_forbidden_reason",
      })
      expect(formatApiError(coreHandled, "Fallback", map).message).toBe("You don't have permission.")
      expect(reportSpy).not.toHaveBeenCalled()

      // 3. Uncoded AlookApiError (no domainCode) -> 0 reports.
      const uncoded = new ApiError("Bad request", 400)
      expect(formatApiError(uncoded, "Fallback", map).message).toBe("Fallback")
      expect(reportSpy).not.toHaveBeenCalled()

      // 4. Plain non-AlookApiError object with unmapped code -> 0 reports (only AlookApiError branch emits).
      expect(formatApiError({ code: "plain_obj_code" }, "Fallback", map).message).toBe("Fallback")
      expect(reportSpy).not.toHaveBeenCalled()

      // 5. Unmapped AlookApiError with domainCode falling through to fallback -> reports once.
      const unmapped = new ApiError("Conflict", 409, undefined, "/x", {
        domainCode: "BRAND_NEW_UNMAPPED_CODE",
      })
      expect(formatApiError(unmapped, "Fallback", map).message).toBe("Fallback")
      expect(reportSpy).toHaveBeenCalledTimes(1)
      expect(reportSpy).toHaveBeenCalledWith("api", "brand_new_unmapped_code")
    })
  })
})
