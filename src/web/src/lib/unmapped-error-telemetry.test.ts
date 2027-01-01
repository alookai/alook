import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const trackAnalyticsEventMock = vi.fn()

vi.mock("@/lib/analytics-foundation", () => ({
  trackAnalyticsEvent: (...args: unknown[]) => trackAnalyticsEventMock(...args),
}))

import {
  reportUnmappedErrorCode,
  resetUnmappedErrorCodeTelemetryForTests,
} from "./unmapped-error-telemetry"

const flushMicrotasks = async () => {
  await Promise.resolve()
  await Promise.resolve()
  await new Promise((resolve) => setTimeout(resolve, 0))
}

describe("unmapped-error-telemetry", () => {
  const originalWindow = globalThis.window

  beforeEach(() => {
    trackAnalyticsEventMock.mockReset()
    resetUnmappedErrorCodeTelemetryForTests()
    if (typeof globalThis.window === "undefined") {
      Object.defineProperty(globalThis, "window", {
        value: {},
        configurable: true,
        writable: true,
      })
    }
  })

  afterEach(() => {
    resetUnmappedErrorCodeTelemetryForTests()
    if (originalWindow === undefined) {
      Reflect.deleteProperty(globalThis, "window")
    } else {
      Object.defineProperty(globalThis, "window", {
        value: originalWindow,
        configurable: true,
        writable: true,
      })
    }
  })

  it("emits once and dedupes per surface:code key", async () => {
    reportUnmappedErrorCode("api", "custom_unmapped_code")
    reportUnmappedErrorCode("api", "custom_unmapped_code")
    reportUnmappedErrorCode("tauri_ipc", "custom_unmapped_code")
    await flushMicrotasks()

    expect(trackAnalyticsEventMock).toHaveBeenCalledTimes(2)
    expect(trackAnalyticsEventMock).toHaveBeenNthCalledWith(1, {
      kind: "operation",
      name: "error.unmapped_code",
      surface: "api",
      target: "custom_unmapped_code",
      outcome: "error",
      errorCode: "unmapped_code",
    })
    expect(trackAnalyticsEventMock).toHaveBeenNthCalledWith(2, {
      kind: "operation",
      name: "error.unmapped_code",
      surface: "tauri_ipc",
      target: "custom_unmapped_code",
      outcome: "error",
      errorCode: "unmapped_code",
    })
  })

  it("clamps 49..64-char lower_snake_case codes to <=48 chars without trailing underscores", async () => {
    // 47 chars + "_" at index 47 -> slicing to 48 leaves trailing "_" which must be stripped to 47 chars.
    const trailingUnderscoreAt48 = `${"a".repeat(47)}_tail_code`
    expect(trailingUnderscoreAt48.length).toBeGreaterThan(48)
    expect(trailingUnderscoreAt48.length).toBeLessThanOrEqual(64)

    const exact64 = `${"b".repeat(50)}_${"c".repeat(13)}`
    expect(exact64.length).toBe(64)

    const tooLong65 = `${"d".repeat(50)}_${"e".repeat(14)}`
    expect(tooLong65.length).toBe(65)

    reportUnmappedErrorCode("api", trailingUnderscoreAt48)
    reportUnmappedErrorCode("api", exact64)
    reportUnmappedErrorCode("api", tooLong65)
    await flushMicrotasks()

    expect(trackAnalyticsEventMock).toHaveBeenCalledTimes(2)
    expect(trackAnalyticsEventMock).toHaveBeenNthCalledWith(1, {
      kind: "operation",
      name: "error.unmapped_code",
      surface: "api",
      target: "a".repeat(47),
      outcome: "error",
      errorCode: "unmapped_code",
    })
    expect(trackAnalyticsEventMock).toHaveBeenNthCalledWith(2, {
      kind: "operation",
      name: "error.unmapped_code",
      surface: "api",
      target: "b".repeat(48),
      outcome: "error",
      errorCode: "unmapped_code",
    })
  })

  it("rejects uppercase, spaces, punctuation, raw IPC prose, PII, and empty/short values", async () => {
    const rejected = [
      null,
      undefined,
      "",
      "a",
      "UPPER_SNAKE",
      "Mixed_Case",
      "has space",
      "user@example.com",
      "/Users/secret/path",
      "foo__bar",
      "_leading",
      "trailing_",
      "has-hyphen",
      "123_starts_digit",
      "Command failed: permission denied",
    ]
    for (const bad of rejected) {
      reportUnmappedErrorCode("tauri_ipc", bad)
    }
    await flushMicrotasks()
    expect(trackAnalyticsEventMock).not.toHaveBeenCalled()
  })

  it("enforces the per-session cap of 32 unique keys", async () => {
    for (let i = 0; i < 40; i += 1) {
      reportUnmappedErrorCode("api", `unmapped_code_${i}`)
    }
    await flushMicrotasks()
    expect(trackAnalyticsEventMock).toHaveBeenCalledTimes(32)
  })

  it("no-ops during SSR when window is undefined", async () => {
    Reflect.deleteProperty(globalThis, "window")
    reportUnmappedErrorCode("api", "ssr_unmapped_code")
    await flushMicrotasks()
    expect(trackAnalyticsEventMock).not.toHaveBeenCalled()
  })
})
