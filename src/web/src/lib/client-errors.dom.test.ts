import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { CLIENT_ERROR_MAX_CLIENT_PAYLOAD_BYTES } from "@alook/shared/client-errors"
import {
  installGlobalClientErrorListeners,
  recordClientErrorBreadcrumb,
  reportClientError,
  resetClientErrorTelemetryForTests,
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
      script.src = "https://alook.ai/_next/static/chunks/stale-404.js"
      document.body.appendChild(script)
      script.dispatchEvent(new Event("error", { bubbles: false }))
      script.remove()
      expect(sendBeaconMock).toHaveBeenCalledTimes(2)
      expect((await readSentPayload(sendBeaconMock, 1)).json.events[0]).toMatchObject({
        kind: "chunk_load",
        boundary: "window_error",
        code: "chunk_resource_error",
      })

      const rej = Object.assign(new Event("unhandledrejection"), { reason: new Error("Async failure") })
      window.dispatchEvent(rej)
      expect(sendBeaconMock).toHaveBeenCalledTimes(3)
      expect((await readSentPayload(sendBeaconMock, 2)).json.events[0]).toMatchObject({
        kind: "unhandled_rejection",
        boundary: "unhandled_rejection",
      })
    } finally {
      dispose()
    }
  })
})
