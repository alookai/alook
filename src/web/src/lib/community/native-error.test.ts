import { describe, expect, it } from "vitest"
import { isOutdatedNativeError, parseTauriCommandError } from "./native-error"

describe("parseTauriCommandError", () => {
  it("parses structured TauriCommandError objects with and without sanitized primitive params", () => {
    expect(parseTauriCommandError({
      code: "image_too_large",
      message: "Image exceeds the desktop limit",
    })).toEqual({
      code: "image_too_large",
      message: "Image exceeds the desktop limit",
    })

    const withParams = parseTauriCommandError({
      code: "  busy  ",
      message: "Another action is active",
      params: {
        retryAfterMs: 1500,
        scope: "desktop",
        retryable: true,
        ignoredNull: null,
        ignoredObj: { nested: true },
        ignoredArr: [1, 2],
        ignoredNaN: Number.NaN,
        ignoredInf: Number.POSITIVE_INFINITY,
      },
    })
    expect(withParams).toEqual({
      code: "busy",
      message: "Another action is active",
      params: {
        retryAfterMs: 1500,
        scope: "desktop",
        retryable: true,
      },
    })

    expect(parseTauriCommandError({ code: "cancelled" })).toEqual({
      code: "cancelled",
      message: "",
    })
  })

  it("drops prototype-pollution keys from params without mutating Object.prototype", () => {
    const raw = JSON.parse(
      "{\"code\":\"invalid_request\",\"message\":\"Bad input\",\"params\":"
      + "{\"__proto__\":{\"polluted\":true},\"constructor\":\"evil\","
      + "\"prototype\":\"evil\",\"limit\":10}}",
    ) as unknown
    const parsed = parseTauriCommandError(raw)
    expect(parsed).toEqual({
      code: "invalid_request",
      message: "Bad input",
      params: { limit: 10 },
    })
    expect(Object.prototype.hasOwnProperty.call(parsed.params, "__proto__")).toBe(false)
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()

    const onlyUnsafeParams = parseTauriCommandError({
      code: "invalid_request",
      message: "Bad input",
      params: { constructor: "x", prototype: "y", nested: { a: 1 } },
    })
    expect(onlyUnsafeParams).toEqual({ code: "invalid_request", message: "Bad input" })
    expect("params" in onlyUnsafeParams).toBe(false)
  })

  it("parses JSON-encoded structured error strings and rejects non-object or malformed JSON", () => {
    expect(parseTauriCommandError(
      JSON.stringify({
        code: "permission_denied",
        message: "Photos access denied",
        params: { platform: "ios" },
      }),
    )).toEqual({
      code: "permission_denied",
      message: "Photos access denied",
      params: { platform: "ios" },
    })

    expect(parseTauriCommandError("{not valid json}")).toEqual({
      code: null,
      message: "{not valid json}",
    })
    expect(parseTauriCommandError("{\"message\":\"no code\"}")).toEqual({
      code: null,
      message: "{\"message\":\"no code\"}",
    })
    expect(parseTauriCommandError("[]")).toEqual({
      code: null,
      message: "[]",
    })
  })

  it("parses Error instances carrying a code, JSON-encoded message, or plain N-1 legacy message", () => {
    const codedError = Object.assign(new Error("Desktop app update required"), {
      code: "outdated_client",
      params: { minVersion: "27.1.101" },
    })
    expect(parseTauriCommandError(codedError)).toEqual({
      code: "outdated_client",
      message: "Desktop app update required",
      params: { minVersion: "27.1.101" },
    })

    const jsonWrapped = new Error(JSON.stringify({
      code: "write_failed",
      message: "Could not write image to clipboard",
    }))
    expect(parseTauriCommandError(jsonWrapped)).toEqual({
      code: "write_failed",
      message: "Could not write image to clipboard",
    })

    expect(parseTauriCommandError(new Error("Command desktop_clipboard_write_image not found"))).toEqual({
      code: null,
      message: "Command desktop_clipboard_write_image not found",
    })
  })

  it("parses plain N-1 legacy strings, message-only objects, and unknown/empty fallbacks", () => {
    expect(parseTauriCommandError("cancelled")).toEqual({ code: null, message: "cancelled" })
    expect(parseTauriCommandError("permission_denied")).toEqual({
      code: null,
      message: "permission_denied",
    })
    expect(parseTauriCommandError({ code: "   ", message: "fallback detail" })).toEqual({
      code: null,
      message: "fallback detail",
    })
    expect(parseTauriCommandError({
      message: JSON.stringify({ code: "busy", message: "Busy now" }),
    })).toEqual({
      code: "busy",
      message: "Busy now",
    })
    expect(parseTauriCommandError(null)).toEqual({ code: null, message: "" })
    expect(parseTauriCommandError(undefined)).toEqual({ code: null, message: "" })
    expect(parseTauriCommandError(42)).toEqual({ code: null, message: "" })
    expect(parseTauriCommandError(["busy"])).toEqual({ code: null, message: "" })
    expect(parseTauriCommandError({})).toEqual({ code: null, message: "" })
  })
})

describe("isOutdatedNativeError", () => {
  it("matches outdated command, ACL, binary IPC, and missing Tauri bridge errors across all shapes", () => {
    expect(isOutdatedNativeError("Command desktop_clipboard_write_image not found")).toBe(true)
    expect(isOutdatedNativeError("Command not allowed on any window")).toBe(true)
    expect(isOutdatedNativeError({
      code: "invalid_png",
      message: "Image payload must use binary IPC",
    })).toBe(true)
    expect(isOutdatedNativeError(JSON.stringify({
      code: "invalid_png",
      message: "Image payload must use binary IPC",
    }))).toBe(true)
    expect(isOutdatedNativeError(new Error("tauriInvoke called outside of Tauri context"))).toBe(true)
    expect(isOutdatedNativeError({ code: "write_failed", message: "disk full" })).toBe(false)
    expect(isOutdatedNativeError(null)).toBe(false)
  })
})
