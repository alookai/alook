import { describe, expect, it } from "vitest"
import {
  apiErrorResponse,
  buildApiErrorBody,
  extractLegacyErrorCode,
  normalizeApiDomainCode,
  sanitizeApiErrorParams,
} from "./api-error"

describe("Hono-free api-error helpers", () => {
  it("normalizes valid lower_snake_case and legacy UPPER_SNAKE_CASE domain codes", () => {
    expect(normalizeApiDomainCode("  machine_limit_reached  ")).toBe("machine_limit_reached")
    expect(normalizeApiDomainCode("MACHINE_OFFLINE")).toBe("MACHINE_OFFLINE")
    expect(normalizeApiDomainCode("blocked")).toBe("blocked")
    expect(normalizeApiDomainCode("a")).toBeUndefined()
    expect(normalizeApiDomainCode("bad space")).toBeUndefined()
    expect(normalizeApiDomainCode(123)).toBeUndefined()
    expect(extractLegacyErrorCode("MACHINE_LIMIT_REACHED")).toBe("MACHINE_LIMIT_REACHED")
    expect(extractLegacyErrorCode("machine_limit_reached")).toBeUndefined()
    expect(extractLegacyErrorCode("normal prose")).toBeUndefined()
    expect(extractLegacyErrorCode(null)).toBeUndefined()
  })

  it("sanitizes bounded 0-PII params and drops invalid or oversized fields", () => {
    expect(sanitizeApiErrorParams(null)).toBeUndefined()
    expect(sanitizeApiErrorParams(["a"])).toBeUndefined()
    expect(sanitizeApiErrorParams({})).toBeUndefined()
    expect(
      sanitizeApiErrorParams({
        max: 10,
        ok: true,
        label: "a".repeat(80),
        BadKey: "skip",
        nanVal: Number.NaN,
        nested: { x: 1 },
      }),
    ).toEqual({
      max: 10,
      ok: true,
      label: "a".repeat(64),
    })

    const capped = sanitizeApiErrorParams({
      a: 1, b: 2, c: 3, d: 4, e: 5, f: 6, g: 7,
    })
    expect(Object.keys(capped ?? {})).toHaveLength(6)
  })

  it("builds canonical error bodies and Response objects", async () => {
    expect(buildApiErrorBody("bot_not_found", "bot not found")).toEqual({
      error: "bot not found",
      code: "bot_not_found",
    })
    const res = apiErrorResponse(
      409,
      "machine_limit_reached",
      "Machine limit reached",
      { max: 3 },
      { "X-Test": "1" },
    )
    expect(res.status).toBe(409)
    expect(res.headers.get("X-Test")).toBe("1")
    await expect(res.json()).resolves.toEqual({
      error: "Machine limit reached",
      code: "machine_limit_reached",
      params: { max: 3 },
    })
  })
})
