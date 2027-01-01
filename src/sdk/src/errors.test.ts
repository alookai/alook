import { describe, expect, it } from "vitest"
import { COMMUNITY_CONTRACT_VERSION as V } from "@alook/shared/community-contract"
import {
  AlookApiError,
  AlookCommunityError,
  AlookResourceError,
  AlookSchemaMismatchError,
  AlookUnauthorizedError,
  classifyApiError,
  getReadableErrorMessage,
  isAbortError,
  isApiErrorCode,
  isSafeServerMessage,
  parseCommunityReadError,
  parseRetryAfterSec,
  sanitizeTraceId,
} from "./errors"

describe("@alook/sdk errors", () => {
  it("constructs error classes, parses community errors, and humanizes details", () => {
    const net = new AlookApiError("offline", 0, undefined, "/api/community/bots")
    expect([net.name, net.isNetworkError, net.isRateLimit, net.isUnauthorized])
      .toEqual(["ApiError", true, false, false])
    expect([
      net.kind, net.code, net.retryable,
      net.isTimeoutError, net.isBlocked, net.isPermissionError, net.isServerError,
    ]).toEqual(["network", "network_error", true, false, false, false, false])
    expect(new AlookApiError("slow", 429, ["w"]).isRateLimit).toBe(true)
    expect(new AlookApiError("missing", 404)).toMatchObject({ kind: "not_found", code: "not_found", retryable: false })
    expect(new AlookApiError("bad", 400)).toMatchObject({ kind: "validation", code: "invalid_input" })
    expect(new AlookApiError("dup", 409)).toMatchObject({ kind: "conflict", code: "conflict" })
    expect(new AlookApiError("deny", 403)).toMatchObject({ kind: "permission", isPermissionError: true })
    expect(new AlookApiError("down", 503)).toMatchObject({
      kind: "server",
      code: "temporarily_unavailable",
      isServerError: true,
    })
    expect(new AlookApiError("down", 500)).toMatchObject({ kind: "server", code: "server_error", retryable: true })
    expect(new AlookApiError("weird", 418)).toMatchObject({ kind: "unknown", code: "request_failed", retryable: false })
    expect(new AlookUnauthorizedError("/me", { isJson: true, traceId: "req-1234" })).toMatchObject({
      status: 401,
      isUnauthorized: true,
      kind: "unauthorized",
      code: "unauthenticated",
      retryable: false,
      isJson: true,
      traceId: "req-1234",
    })
    expect(new AlookCommunityError(
      { code: "blocked", message: "No", retryable: false, details: ["d"] },
      403,
      "No",
      "/api/community/bots",
      { kind: "permission", serverCode: "MACHINE_LIMIT_REACHED", traceId: "cf-ray-99" },
    )).toMatchObject({
      code: "blocked",
      serverCode: "MACHINE_LIMIT_REACHED",
      retryable: false,
      details: ["d"],
      isJson: true,
      traceId: "cf-ray-99",
    })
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

  it("sanitizes trace IDs, parses Retry-After, guards unsafe server text, and matches domain codes", () => {
    expect(sanitizeTraceId("  req_abc-123.9  ")).toBe("req_abc-123.9")
    expect(sanitizeTraceId("ab")).toBeUndefined()
    expect(sanitizeTraceId("bad header\r\n")).toBeUndefined()
    expect(sanitizeTraceId(null)).toBeUndefined()

    expect(parseRetryAfterSec("15")).toBe(15)
    expect(parseRetryAfterSec("99999")).toBe(3600)
    expect(parseRetryAfterSec("0")).toBeUndefined()
    const now = Date.UTC(2026, 11, 28, 12, 0, 0)
    expect(parseRetryAfterSec("Mon, 28 Dec 2026 12:00:45 GMT", now)).toBe(45)
    expect(parseRetryAfterSec("Mon, 28 Dec 2026 11:59:00 GMT", now)).toBeUndefined()
    expect(parseRetryAfterSec("not-a-date", now)).toBeUndefined()
    expect(parseRetryAfterSec("")).toBeUndefined()

    expect(isSafeServerMessage("Channel name already taken")).toBe(true)
    for (const unsafe of [
      "",
      "x".repeat(161),
      "<html><body>Error 1020</body></html>",
      "<!DOCTYPE html>Blocked",
      "Boom\n at handler (worker.js:10:2)",
      "D1_ERROR: SQLITE_BUSY",
      "internal server error",
      "internal error",
      "forbidden",
      "MACHINE_LIMIT_REACHED",
      "Cloudflare Ray ID: abc",
    ]) expect(isSafeServerMessage(unsafe)).toBe(false)

    const comm = new AlookCommunityError(
      { code: "not_allowed", message: "MACHINE_LIMIT_REACHED", retryable: false },
      403,
      "You don't have permission.",
      "/api/community/machines/pair",
      { serverCode: "MACHINE_LIMIT_REACHED" },
    )
    expect(isApiErrorCode(comm, "MACHINE_LIMIT_REACHED")).toBe(true)
    expect(isApiErrorCode(comm, "not_allowed")).toBe(true)
    expect(isApiErrorCode(new Error("MACHINE_HAS_BOTS"), "MACHINE_HAS_BOTS")).toBe(true)
    expect(isApiErrorCode({ status: 409, message: "BOT_ACTIVE_LIMIT_REACHED" }, "BOT_ACTIVE_LIMIT_REACHED")).toBe(true)
    expect(isApiErrorCode(null, "MACHINE_LIMIT_REACHED")).toBe(false)
  })

  it("classifies every API failure kind cleanly without leaking internal details", () => {
    const timeout = classifyApiError({ status: 0, isJson: false, isTimeout: true })
    expect(timeout).toMatchObject({
      message: "Request timed out.",
      meta: { kind: "timeout", code: "timeout", retryable: true, isJson: false },
    })
    const timeoutErr = new AlookApiError(timeout.message, 0, undefined, "/api/x", timeout.meta)
    expect([timeoutErr.isNetworkError, timeoutErr.isTimeoutError]).toEqual([true, true])

    const net = classifyApiError({ status: 0, isJson: false })
    expect(net).toMatchObject({
      message: "You're offline. Try again.",
      meta: { kind: "network", code: "network_error", retryable: true },
    })

    const unauth = classifyApiError({ status: 401, isJson: true, traceId: "req-401" })
    expect(unauth).toMatchObject({
      message: "Sign in again to continue.",
      meta: { kind: "unauthorized", code: "unauthenticated", retryable: false, traceId: "req-401" },
    })

    const waf = classifyApiError({ status: 403, isJson: false, serverError: "<html>1020</html>", traceId: "8f12a-SJC" })
    expect(waf).toMatchObject({
      message: "Couldn't connect. Try another network.",
      meta: { kind: "network_blocked", code: "network_blocked", retryable: true, isJson: false },
    })
    expect(new AlookApiError(waf.message, 403, undefined, "/api/x", waf.meta).isBlocked).toBe(true)

    const perm = classifyApiError({ status: 403, isJson: true, serverError: "MACHINE_LIMIT_REACHED" })
    expect(perm).toMatchObject({
      message: "You don't have permission.",
      meta: {
        kind: "permission",
        code: "MACHINE_LIMIT_REACHED",
        serverCode: "MACHINE_LIMIT_REACHED",
        retryable: false,
      },
    })

    const val = classifyApiError({
      status: 422,
      isJson: true,
      serverError: "validation error",
      details: ["name: required"],
    })
    expect(val).toMatchObject({ message: "Name is required", meta: { kind: "validation", retryable: false } })
    expect(classifyApiError({ status: 400, isJson: true, serverError: "internal error" }).message)
      .toBe("Check your input and try again.")

    expect(classifyApiError({ status: 404, isJson: true }).message).toBe("Not found.")
    expect(classifyApiError({ status: 409, isJson: true, serverError: "Name taken" }).message).toBe("Name taken")
    expect(classifyApiError({ status: 409, isJson: true, serverError: "BOT_ACTIVE_LIMIT_REACHED" })).toMatchObject({
      message: "Couldn't complete due to a conflict.",
      meta: { kind: "conflict", code: "BOT_ACTIVE_LIMIT_REACHED", serverCode: "BOT_ACTIVE_LIMIT_REACHED" },
    })
    expect(classifyApiError({ status: 429, isJson: true, retryAfterSec: 30 })).toMatchObject({
      message: "Too many requests. Try again shortly.",
      meta: { kind: "rate_limited", retryable: true, retryAfterSec: 30 },
    })
    expect(classifyApiError({ status: 500, isJson: true, serverError: "SQLITE_BUSY" })).toMatchObject({
      message: "Something went wrong.",
      meta: { kind: "server", code: "server_error", retryable: true },
    })
    expect(classifyApiError({ status: 503, isJson: false, retryAfterSec: 2 }).meta).toMatchObject({
      kind: "server", code: "temporarily_unavailable", retryable: true, retryAfterSec: 2,
    })
    expect(classifyApiError({ status: 418, isJson: true })).toMatchObject({
      message: "Something went wrong.",
      meta: { kind: "unknown", code: "request_failed", isDefaultMessage: true },
    })
  })

  it("supports lower_snake_case domain codes, params, isDefaultMessage, and case-insensitive matching", () => {
    expect(isSafeServerMessage("machine_offline")).toBe(false)
    expect(isSafeServerMessage("invalid_handoff")).toBe(false)

    const parsed = parseCommunityReadError(
      {
        contractVersion: V,
        error: {
          code: "idempotency_conflict",
          message: "Limit reached",
          retryable: false,
          domainCode: "machine_limit_reached",
          params: { max: 5, active: true, plan: "free" },
        },
      },
      V,
    )
    expect(parsed.domainCode).toBe("machine_limit_reached")
    expect(parsed.params).toEqual({ max: 5, active: true, plan: "free" })

    for (const bad of [
      { contractVersion: V, error: { code: "not_found", message: "x", retryable: false, domainCode: 123 } },
      { contractVersion: V, error: { code: "not_found", message: "x", retryable: false, domainCode: "bad code" } },
      { contractVersion: V, error: { code: "not_found", message: "x", retryable: false, params: [] } },
      { contractVersion: V, error: { code: "not_found", message: "x", retryable: false, params: { BAD: 1 } } },
      {
        contractVersion: V,
        error: {
          code: "not_found",
          message: "x",
          retryable: false,
          params: { a: 1, b: 2, c: 3, d: 4, e: 5, f: 6, g: 7 },
        },
      },
      {
        contractVersion: V,
        error: {
          code: "not_found",
          message: "x",
          retryable: false,
          params: { s: "x".repeat(65) },
        },
      },
    ]) {
      expect(() => parseCommunityReadError(bad, V)).toThrow()
    }

    const rawParams = {
      machineName: "MacBook",
      count: 2,
      ok: false,
      BadKey: "drop",
    } as Record<string, string | number | boolean>
    const classified = classifyApiError({
      status: 409,
      isJson: true,
      serverError: "machine_offline",
      domainCode: "machine_offline",
      params: rawParams,
    })
    expect(classified.meta.domainCode).toBe("machine_offline")
    expect(classified.meta.serverCode).toBe("machine_offline")
    expect(classified.meta.params).toEqual({ machineName: "MacBook", count: 2, ok: false })
    expect(classified.meta.isDefaultMessage).toBe(true)

    const err = new AlookCommunityError(
      {
        code: "idempotency_conflict",
        message: "Limit reached",
        retryable: false,
        domainCode: "machine_limit_reached",
        params: { max: 5 },
      },
      409,
      "Limit reached",
      "/api/community/machines/pair",
    )
    expect(err.domainCode).toBe("machine_limit_reached")
    expect(err.params).toEqual({ max: 5 })
    expect(isApiErrorCode(err, "MACHINE_LIMIT_REACHED")).toBe(true)
    expect(isApiErrorCode(err, "machine_limit_reached")).toBe(true)
    expect(isApiErrorCode(err, "")).toBe(false)
    expect(isApiErrorCode({ domainCode: "bot_inactive" }, "BOT_INACTIVE")).toBe(true)
  })
})
