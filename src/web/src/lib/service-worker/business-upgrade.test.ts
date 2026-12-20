import { afterEach, describe, expect, it, vi } from "vitest"
import { BUSINESS_SCHEMA_VERSION } from "@alook/shared"
import {
  BUSINESS_UPDATE_MARKER,
  businessUpdateMarker,
  businessUpdateUrl,
  CURRENT_DOCUMENT_REQUEST,
  fetchLiveVersion,
  isChunkLoadError,
  isValidReleaseVersion,
  isValidWebBuildId,
  navigateLegacyBusinessWindow,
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
    expect(parseBusinessUpdateMarker(String(BUSINESS_SCHEMA_VERSION))).toEqual({
      marker: String(BUSINESS_SCHEMA_VERSION),
      attempt: 1,
    })
    expect(parseBusinessUpdateMarker(`${BUSINESS_SCHEMA_VERSION}~2`)).toEqual({
      marker: String(BUSINESS_SCHEMA_VERSION),
      attempt: 2,
    })
    for (const invalid of [null, "", "~2", "garbage", "0", "0:b1", `${BUSINESS_SCHEMA_VERSION}:`, `${BUSINESS_SCHEMA_VERSION}:bad/id`, `${BUSINESS_SCHEMA_VERSION}:b1~0`, `${BUSINESS_SCHEMA_VERSION}:b1~bogus`]) {
      expect(parseBusinessUpdateMarker(invalid), String(invalid)).toBeNull()
    }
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

  it("navigates legacy business windows cleanly, supports explicit retry, and fails closed on loops or invalid targets", async () => {
    expect(CURRENT_DOCUMENT_REQUEST).toBe("alook:current-document")

    const origin = "https://alook.test"
    const expectedMe = businessUpdateUrl(`${origin}/c/me?tab=bots#focus`, BUSINESS_SCHEMA_VERSION, "b-next")!
    const expectedInvite = businessUpdateUrl(`${origin}/c/invite/tok-1`, BUSINESS_SCHEMA_VERSION, "b-next")!

    const meNavigate = vi.fn(async () => ({ id: "win-1" }))
    expect(
      await navigateLegacyBusinessWindow(
        { url: `${origin}/c/me?tab=bots#focus`, navigate: meNavigate },
        origin,
        BUSINESS_SCHEMA_VERSION,
        "b-next",
      ),
    ).toBe(true)
    expect(meNavigate).toHaveBeenCalledExactlyOnceWith(expectedMe)

    const inviteNavigate = vi.fn(async () => ({ id: "win-2" }))
    expect(
      await navigateLegacyBusinessWindow(
        { url: `${origin}/c/invite/tok-1`, navigate: inviteNavigate },
        origin,
        BUSINESS_SCHEMA_VERSION,
        "b-next",
      ),
    ).toBe(true)
    expect(inviteNavigate).toHaveBeenCalledExactlyOnceWith(expectedInvite)

    const loopNavigate = vi.fn(async () => ({ id: "win-loop" }))
    expect(
      await navigateLegacyBusinessWindow(
        { url: expectedMe, navigate: loopNavigate },
        origin,
        BUSINESS_SCHEMA_VERSION,
        "b-next",
        false,
      ),
    ).toBe(false)
    expect(loopNavigate).not.toHaveBeenCalled()

    const retryNavigate = vi.fn(async () => ({ id: "win-retry" }))
    expect(
      await navigateLegacyBusinessWindow(
        { url: expectedMe, navigate: retryNavigate },
        origin,
        BUSINESS_SCHEMA_VERSION,
        "b-next",
        true,
      ),
    ).toBe(true)
    expect(retryNavigate).toHaveBeenCalledExactlyOnceWith(expectedMe)
    expect(new URL(expectedMe).searchParams.get(BUSINESS_UPDATE_MARKER)).toBe(
      businessUpdateMarker(BUSINESS_SCHEMA_VERSION, "b-next"),
    )

    for (const invalidUrl of ["not-a-url", "https://other.test/c/me", `${origin}/pricing`, `${origin}/`]) {
      const skipped = vi.fn(async () => ({ id: "unexpected" }))
      expect(
        await navigateLegacyBusinessWindow(
          { url: invalidUrl, navigate: skipped },
          origin,
          BUSINESS_SCHEMA_VERSION,
          "b-next",
        ),
        invalidUrl,
      ).toBe(false)
      expect(skipped, invalidUrl).not.toHaveBeenCalled()
    }

    const syncThrow = vi.fn(() => {
      throw new TypeError("Sync navigation error")
    })
    expect(
      await navigateLegacyBusinessWindow(
        { url: `${origin}/c/me`, navigate: syncThrow as unknown as (url: string) => Promise<unknown> },
        origin,
        BUSINESS_SCHEMA_VERSION,
        "b-next",
      ),
    ).toBe(false)

    const asyncReject = vi.fn(async () => {
      throw new TypeError("Async navigation error")
    })
    expect(
      await navigateLegacyBusinessWindow(
        { url: `${origin}/c/me`, navigate: asyncReject },
        origin,
        BUSINESS_SCHEMA_VERSION,
        "b-next",
      ),
    ).toBe(false)

    const refused = vi.fn(async () => null)
    expect(
      await navigateLegacyBusinessWindow(
        { url: `${origin}/c/me`, navigate: refused },
        origin,
        BUSINESS_SCHEMA_VERSION,
        "b-next",
      ),
    ).toBe(false)
  })
})
