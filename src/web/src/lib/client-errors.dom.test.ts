import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { CLIENT_ERROR_MAX_CLIENT_PAYLOAD_BYTES } from "@alook/shared/client-errors"
import { resetClientErrorTelemetryForTests } from "@alook/shared/client-errors"
import {
  installGlobalClientErrorListeners,
  recordClientErrorBreadcrumb,
  reportClientError,
} from "./client-errors"

const ORIG_WINDOW = window

function setHref(href: string) {
  const url = new URL(href)
  vi.stubGlobal("window", new Proxy(ORIG_WINDOW, {
    get(target, key) {
      if (key === "location") return url
      return Reflect.get(target, key, target)
    },
  }))
}

async function readSentPayload(beaconMock: ReturnType<typeof vi.fn>, callIdx = 0) {
  const blob = beaconMock.mock.calls[callIdx]?.[1] as Blob
  expect(blob).toBeInstanceOf(Blob)
  const text = await blob.text()
  return { text, json: JSON.parse(text) as { events: Array<Record<string, unknown>> } }
}

describe("Web client error collector", () => {
  let sendBeaconMock: ReturnType<typeof vi.fn>
  let fetchMock: ReturnType<typeof vi.fn>

  beforeEach(() => {
    resetClientErrorTelemetryForTests()
    sendBeaconMock = vi.fn(() => true)
    fetchMock = vi.fn(async () => new Response(null, { status: 204 }))
    setHref("https://alook.ai/c/channels/srv_1/ch_2?foo=bar#target=secret")
    vi.stubGlobal("navigator", {
      onLine: true,
      userAgent: "Mozilla/5.0",
      sendBeacon: sendBeaconMock,
      serviceWorker: { controller: { state: "activated" } },
    })
    vi.stubGlobal("fetch", fetchMock)
  })

  afterEach(() => {
    resetClientErrorTelemetryForTests()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it("sends same-origin redacted beacons on allowed hosts and blocks disallowed hosts", async () => {
    recordClientErrorBreadcrumb("route:/c/channels/srv_1/ch_2?x=1")
    recordClientErrorBreadcrumb("route:/c/channels/srv_1/ch_2?x=1") // consecutive dedup
    const err = new TypeError("Crash for alice@example.com #access_token=abc /c/invite/tok99 /Users/alice/app.ts")
    err.stack = "TypeError: boom\n    at render (https://alook.ai/_next/static/chunks/app.js?v=1:12:4)"

    expect(reportClientError(err, { boundary: "window_error" })).toBe(true)
    expect(sendBeaconMock).toHaveBeenCalledTimes(1)
    expect(sendBeaconMock.mock.calls[0]?.[0]).toBe("/api/client-errors")
    expect(fetchMock).not.toHaveBeenCalled()

    const { text, json } = await readSentPayload(sendBeaconMock)
    expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(CLIENT_ERROR_MAX_CLIENT_PAYLOAD_BYTES)
    expect(text).not.toContain("alice@example.com")
    expect(text).not.toContain("access_token")
    expect(text).not.toContain("tok99")
    expect(text).not.toContain("/Users/alice")
    expect(text).not.toContain("#target=")
    expect(json.events[0]).toMatchObject({
      platform: "web",
      kind: "js_error",
      surface: "/c/channel",
      boundary: "window_error",
      name: "TypeError",
      breadcrumbs: ["route:/c/channels/[r]"],
      state: expect.objectContaining({ online: true, swState: "activated" }),
    })

    setHref("https://alook.page/p/secret")
    expect(reportClientError(new Error("blocked host"), { force: true })).toBe(false)
    expect(sendBeaconMock).toHaveBeenCalledTimes(1)
  })

  it("falls back to fetch(..., { keepalive: true, credentials: 'same-origin' }) when sendBeacon returns false or throws", () => {
    sendBeaconMock.mockReturnValueOnce(false)
    expect(reportClientError(new Error("fallback 1"), { boundary: "window_error" })).toBe(true)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/client-errors",
      expect.objectContaining({
        method: "POST",
        credentials: "same-origin",
        keepalive: true,
        headers: { "Content-Type": "application/json" },
      }),
    )

    sendBeaconMock.mockImplementationOnce(() => { throw new Error("beacon blocked") })
    expect(reportClientError(new Error("fallback 2"), { boundary: "window_error" })).toBe(true)
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it("deduplicates identical fingerprints, caps per-session events at 20, handles throwing getters, and clamps payload <= 4 KiB", async () => {
    const dupErr = new Error("duplicate crash")
    expect(reportClientError(dupErr, { boundary: "window_error" })).toBe(true)
    expect(reportClientError(dupErr, { boundary: "window_error" })).toBe(false)
    expect(sendBeaconMock).toHaveBeenCalledTimes(1)

    const throwing = {}
    Object.defineProperty(throwing, "name", { get() { throw new Error("boom") } })
    Object.defineProperty(throwing, "message", { get() { throw new Error("boom") } })
    Object.defineProperty(throwing, "stack", { get() { throw new Error("boom") } })
    expect(reportClientError(throwing, { boundary: "window_error" })).toBe(true)

    for (let i = 0; i < 20; i += 1) recordClientErrorBreadcrumb(`step:${i}:${"a".repeat(50)}`)
    const huge = new Error("e".repeat(500))
    huge.stack = Array.from({ length: 8 }, (_, i) => `at f${i} (/_next/static/chunks/${"z".repeat(130)}-${i}.js:1:1)`).join("\n")
    expect(reportClientError(huge, { boundary: "window_error" })).toBe(true)
    const { text } = await readSentPayload(sendBeaconMock, 2)
    expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(CLIENT_ERROR_MAX_CLIENT_PAYLOAD_BYTES)

    for (let i = 0; i < 30; i += 1) {
      reportClientError(`unique-${i}`, { boundary: "window_error", code: `err_${i}` })
    }
    expect(sendBeaconMock).toHaveBeenCalledTimes(20)
  })

  it("wires global window.error, chunk resource errors, and unhandledrejection while ignoring ResizeObserver loop noise", async () => {
    const dispose = installGlobalClientErrorListeners()
    try {
      window.dispatchEvent(new ErrorEvent("error", { message: "ResizeObserver loop completed with undelivered notifications." }))
      expect(sendBeaconMock).not.toHaveBeenCalled()

      window.dispatchEvent(new ErrorEvent("error", { error: new RangeError("Bad index") }))
      expect(sendBeaconMock).toHaveBeenCalledTimes(1)
      expect((await readSentPayload(sendBeaconMock, 0)).json.events[0]).toMatchObject({
        kind: "js_error",
        boundary: "window_error",
        name: "RangeError",
      })

      const script = document.createElement("script")
      script.src = "https://alook.ai/_next/static/chunks/stale-404.js?v=1"
      document.body.appendChild(script)
      script.dispatchEvent(new Event("error", { bubbles: false }))
      script.remove()
      expect(sendBeaconMock).toHaveBeenCalledTimes(2)
      expect((await readSentPayload(sendBeaconMock, 1)).json.events[0]).toMatchObject({
        kind: "chunk_load",
        boundary: "window_error",
        code: "chunk_resource_error",
        stack: [],
        state: expect.objectContaining({ assetPath: "/_next/static/chunks/stale-404.js" }),
      })

      // Inline empty <script> and cross-origin <script> MUST NOT fire false-positive chunk_load
      const inlineScript = document.createElement("script")
      document.body.appendChild(inlineScript)
      inlineScript.dispatchEvent(new Event("error", { bubbles: false }))
      inlineScript.remove()
      const thirdPartyScript = document.createElement("script")
      thirdPartyScript.src = "https://cdn.evil.example/_next/static/chunks/x.js"
      document.body.appendChild(thirdPartyScript)
      thirdPartyScript.dispatchEvent(new Event("error", { bubbles: false }))
      thirdPartyScript.remove()
      expect(sendBeaconMock).toHaveBeenCalledTimes(2)

      // window.onerror with null ev.error captures filename:lineno:colno, and CORS "Script error." gets cross_origin_script_error
      window.dispatchEvent(new ErrorEvent("error", {
        message: "Uncaught SyntaxError: bad token",
        filename: "https://alook.ai/_next/static/chunks/page.js?token=abc",
        lineno: 42,
        colno: 9,
      }))
      expect(sendBeaconMock).toHaveBeenCalledTimes(3)
      expect((await readSentPayload(sendBeaconMock, 2)).json.events[0]).toMatchObject({
        kind: "js_error",
        boundary: "window_error",
        code: "window_error_no_error_obj",
        stack: ["at /_next/static/chunks/page.js:42:9"],
      })

      window.dispatchEvent(new ErrorEvent("error", { message: "Script error." }))
      expect(sendBeaconMock).toHaveBeenCalledTimes(4)
      expect((await readSentPayload(sendBeaconMock, 3)).json.events[0]).toMatchObject({
        kind: "js_error",
        boundary: "window_error",
        code: "cross_origin_script_error",
        stack: [],
      })

      // window.onerror with null ev.error and empty message still reports when filename/lineno exist
      window.dispatchEvent(new ErrorEvent("error", {
        message: "",
        filename: "https://alook.ai/_next/static/chunks/empty.js",
        lineno: 17,
        colno: 3,
      }))
      expect(sendBeaconMock).toHaveBeenCalledTimes(5)
      expect((await readSentPayload(sendBeaconMock, 4)).json.events[0]).toMatchObject({
        kind: "js_error",
        boundary: "window_error",
        code: "window_error_no_error_obj",
        stack: ["at /_next/static/chunks/empty.js:17:3"],
      })

      // AbortError unhandledrejection is dropped; Response rejection captures httpStatus & endpoint
      const abortRej = Object.assign(new Event("unhandledrejection"), { reason: new DOMException("cancelled", "AbortError") })
      window.dispatchEvent(abortRej)
      expect(sendBeaconMock).toHaveBeenCalledTimes(5)

      const respRej = Object.assign(new Event("unhandledrejection"), {
        reason: { status: 502, statusText: "Bad Gateway", url: "https://alook.ai/api/community/channels/ch_123/messages?limit=50" },
      })
      window.dispatchEvent(respRej)
      expect(sendBeaconMock).toHaveBeenCalledTimes(6)
      expect((await readSentPayload(sendBeaconMock, 5)).json.events[0]).toMatchObject({
        kind: "unhandled_rejection",
        boundary: "unhandled_rejection",
        name: "HttpResponse",
        code: "http_502",
        message: "HTTP 502 Bad Gateway",
        state: expect.objectContaining({
          httpStatus: 502,
          endpoint: "/api/community/channels/:id/messages",
        }),
      })

      // Empty / null / primitive / Event unhandledrejections preserve distinct 0-PII codes
      const nullRej = Object.assign(new Event("unhandledrejection"), { reason: null })
      window.dispatchEvent(nullRej)
      expect(sendBeaconMock).toHaveBeenCalledTimes(7)
      expect((await readSentPayload(sendBeaconMock, 6)).json.events[0]).toMatchObject({
        kind: "unhandled_rejection",
        boundary: "unhandled_rejection",
        code: "empty_rejection_null",
        message: "Error(null)",
      })

      const undefRej = Object.assign(new Event("unhandledrejection"), { reason: undefined })
      window.dispatchEvent(undefRej)
      expect(sendBeaconMock).toHaveBeenCalledTimes(8)
      expect((await readSentPayload(sendBeaconMock, 7)).json.events[0]).toMatchObject({
        kind: "unhandled_rejection",
        boundary: "unhandled_rejection",
        code: "empty_rejection_undefined",
        message: "Error(undefined)",
      })

      const numRej = Object.assign(new Event("unhandledrejection"), { reason: 424242 })
      window.dispatchEvent(numRej)
      expect(sendBeaconMock).toHaveBeenCalledTimes(9)
      const numEv = (await readSentPayload(sendBeaconMock, 8)).json.events[0]
      expect(numEv).toMatchObject({
        kind: "unhandled_rejection",
        boundary: "unhandled_rejection",
        code: "empty_rejection_number",
        message: "Error(number)",
      })
      expect(JSON.stringify(numEv)).not.toContain("424242")
    } finally {
      dispose()
    }
  })

  it("attaches validated shellVersion from window.__ALOOK_NATIVE_RUNTIME__.appVersion on Web client errors", async () => {
    const url = new URL("https://alook.ai/c")
    vi.stubGlobal("window", new Proxy(ORIG_WINDOW, {
      get(target, key) {
        if (key === "location") return url
        if (key === "__ALOOK_NATIVE_RUNTIME__") return { platform: "macos", appVersion: "0.1.116" }
        return Reflect.get(target, key, target)
      },
    }))

    expect(reportClientError(new Error("desktop ui error"), { boundary: "window_error" })).toBe(true)
    const { json } = await readSentPayload(sendBeaconMock)
    expect(json.events[0]?.state).toMatchObject({ shellVersion: "0.1.116" })
  })
})
