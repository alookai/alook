import { afterEach, describe, expect, it, vi } from "vitest"
import { BUSINESS_SCHEMA_VERSION } from "@alook/shared"
import {
  businessUpdateMarker,
  businessUpdateUrl,
  fetchLiveVersion,
  isChunkLoadError,
  isValidReleaseVersion,
  isValidWebBuildId,
  parseBusinessUpdateMarker,
  pickHigherReleaseVersion,
  probeBusinessIdentity,
} from "./business-upgrade"

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

describe("business-upgrade helpers", () => {
  it("keys update URLs by opaque build equality and ignores public routes", () => {
    const first = businessUpdateUrl("https://alook.test/c/me?keep=1#target", BUSINESS_SCHEMA_VERSION, "z-build")!
    expect(businessUpdateUrl(first, BUSINESS_SCHEMA_VERSION, "z-build")).toBeNull()
    const later = businessUpdateUrl(first, BUSINESS_SCHEMA_VERSION, "a-build")!
    expect(new URL(later).searchParams.get("keep")).toBe("1")
    expect(new URL(later).hash).toBe("#target")
    expect(new URL(later).searchParams.get("__alook_schema_update")).toBe(businessUpdateMarker(BUSINESS_SCHEMA_VERSION, "a-build"))
    expect(businessUpdateUrl("https://alook.test/", BUSINESS_SCHEMA_VERSION)).toBeNull()
    expect(businessUpdateUrl("https://alook.test/c/invite/token", BUSINESS_SCHEMA_VERSION, "b1")).toContain("__alook_schema_update=")

    // Retry attempt numbers guarantee a distinct URL even when the same marker and #hash remain in href
    const attempt2 = businessUpdateUrl(first, BUSINESS_SCHEMA_VERSION, "z-build", 2)!
    expect(attempt2).not.toBe(first)
    expect(new URL(attempt2).hash).toBe("#target")
    expect(new URL(attempt2).searchParams.get("__alook_schema_update")).toBe(`${BUSINESS_SCHEMA_VERSION}:z-build~2`)
    const attempt3 = businessUpdateUrl(attempt2, BUSINESS_SCHEMA_VERSION, "z-build", 2)!
    expect(attempt3).not.toBe(attempt2)
    expect(new URL(attempt3).searchParams.get("__alook_schema_update")).toBe(`${BUSINESS_SCHEMA_VERSION}:z-build~3`)

    expect(parseBusinessUpdateMarker(`${BUSINESS_SCHEMA_VERSION}:z-build`)).toEqual({
      marker: `${BUSINESS_SCHEMA_VERSION}:z-build`,
      attempt: 1,
    })
    expect(parseBusinessUpdateMarker(`${BUSINESS_SCHEMA_VERSION}:z-build~3`)).toEqual({
      marker: `${BUSINESS_SCHEMA_VERSION}:z-build`,
      attempt: 3,
    })
    expect(parseBusinessUpdateMarker("~2")).toBeNull()
    expect(parseBusinessUpdateMarker(null)).toBeNull()
  })

  it("validates web build IDs and classifies chunk load errors including nested causes", () => {
    expect(isValidWebBuildId("build_123-abc")).toBe(true)
    expect(isValidWebBuildId("")).toBe(false)
    expect(isValidWebBuildId("bad/build")).toBe(false)
    expect(isChunkLoadError(Object.assign(new Error("boom"), { name: "ChunkLoadError" }))).toBe(true)
    expect(isChunkLoadError(new Error("Failed to fetch dynamically imported module: /_next/static/chunks/x.js"))).toBe(true)
    expect(isChunkLoadError(new Error("outer", { cause: new Error("Loading CSS chunk 42 failed") }))).toBe(true)
    expect(isChunkLoadError(new Error("Network error"))).toBe(false)
    expect(isChunkLoadError(null)).toBe(false)
  })

  it("probes worker identity cleanly and fails closed on invalid or timed-out replies", async () => {
    vi.useFakeTimers()
    const valid = { postMessage: (_m: unknown, ports: Transferable[]) => (ports[0] as MessagePort).postMessage({ schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: "b-1" }) }
    expect(await probeBusinessIdentity(valid, "probe")).toEqual({ schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: "b-1" })
    const invalid = { postMessage: (_m: unknown, ports: Transferable[]) => (ports[0] as MessagePort).postMessage({ schemaVersion: "old" }) }
    expect(await probeBusinessIdentity(invalid, "probe")).toBeNull()
    const silent = { postMessage: vi.fn() }
    const pending = probeBusinessIdentity(silent, "probe", 500)
    await vi.advanceTimersByTimeAsync(500)
    expect(await pending).toBeNull()
  })

  it("fetches and validates /version.json strictly with no-store same-origin options", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ schemaVersion: BUSINESS_SCHEMA_VERSION + 1, buildId: "live-42", latestDaemonVersion: "0.1.105" }), {
      status: 200,
      headers: { "Content-Type": "application/json; charset=utf-8" },
    }))
    vi.stubGlobal("fetch", fetchMock)
    const live = await fetchLiveVersion("https://alook.test")
    expect(live).toEqual({ schemaVersion: BUSINESS_SCHEMA_VERSION + 1, buildId: "live-42", latestDaemonVersion: "0.1.105" })
    expect(fetchMock).toHaveBeenCalledWith("https://alook.test/version.json", expect.objectContaining({
      cache: "no-store",
      redirect: "error",
      mode: "same-origin",
      credentials: "omit",
    }))
  })

  it("ignores missing or malformed latestDaemonVersion in /version.json and picks the higher valid release semver", async () => {
    for (const payload of [
      { schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: "b-1" },
      { schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: "b-1", latestDaemonVersion: "latest" },
      { schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: "b-1", latestDaemonVersion: "0.1.105-beta.1" },
      { schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: "b-1", latestDaemonVersion: 105 },
    ]) {
      vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(payload), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })))
      expect(await fetchLiveVersion("https://alook.test")).toEqual({
        schemaVersion: BUSINESS_SCHEMA_VERSION,
        buildId: "b-1",
      })
    }

    expect(isValidReleaseVersion("0.1.105")).toBe(true)
    expect(isValidReleaseVersion("99999999999999999999.0.0")).toBe(false)
    expect(pickHigherReleaseVersion("0.1.10", "0.1.9")).toBe("0.1.10")
    expect(pickHigherReleaseVersion("0.1.102", "0.1.105")).toBe("0.1.105")
    expect(pickHigherReleaseVersion(undefined, "0.1.105")).toBe("0.1.105")
    expect(pickHigherReleaseVersion("invalid", "0.1.105")).toBe("0.1.105")
    expect(pickHigherReleaseVersion("0.1.105", "dev")).toBe("0.1.105")
    expect(pickHigherReleaseVersion(undefined, undefined)).toBeUndefined()
  })

  it.each([
    ["non-200", () => new Response("{}", { status: 503, headers: { "Content-Type": "application/json" } })],
    ["non-json", () => new Response("<html></html>", { status: 200, headers: { "Content-Type": "text/html" } })],
    ["invalid-schema", () => new Response(JSON.stringify({ schemaVersion: 0, buildId: "ok" }), { status: 200, headers: { "Content-Type": "application/json" } })],
    ["invalid-build", () => new Response(JSON.stringify({ schemaVersion: 5, buildId: "../bad" }), { status: 200, headers: { "Content-Type": "application/json" } })],
    ["malformed-json", () => new Response("not-json", { status: 200, headers: { "Content-Type": "application/json" } })],
  ])("fails closed on %s /version.json responses", async (_label, makeResponse) => {
    vi.stubGlobal("fetch", vi.fn(async () => makeResponse()))
    expect(await fetchLiveVersion("https://alook.test")).toBeNull()
  })

  it("aborts in-flight /version.json fetch on timeout or external AbortSignal", async () => {
    vi.useFakeTimers()
    let seenSignal: AbortSignal | undefined
    vi.stubGlobal("fetch", vi.fn((_url: string, init?: RequestInit) => {
      seenSignal = init?.signal ?? undefined
      return new Promise<Response>(() => {})
    }))
    const timedOut = fetchLiveVersion("https://alook.test", 1_000)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(await timedOut).toBeNull()
    expect(seenSignal?.aborted).toBe(true)

    const external = new AbortController()
    const aborted = fetchLiveVersion("https://alook.test", 5_000, external.signal)
    external.abort()
    expect(await aborted).toBeNull()
    expect(seenSignal?.aborted).toBe(true)
  })
})
