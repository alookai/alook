import { describe, expect, it, vi } from "vitest"
import {
  assertSafeSimulationBaseUrl,
  parseSimulateCliArgs,
  runClientErrorSimulation,
  // @ts-expect-error -- runtime ESM simulation script tested directly offline
} from "../../../../scripts/analytics/client-errors-simulate.mjs"

describe("client-errors-simulate.mjs safety guard & simulation runner", () => {
  it("refuses production and unknown origins fail-closed while allowing local workerd and staging", () => {
    expect(assertSafeSimulationBaseUrl("http://127.0.0.1:8791")).toBe("http://127.0.0.1:8791")
    expect(assertSafeSimulationBaseUrl("http://localhost:8791/api/client-errors")).toBe("http://localhost:8791")
    expect(assertSafeSimulationBaseUrl("https://staging.alook.ai")).toBe("https://staging.alook.ai")

    for (const forbidden of [
      "https://alook.ai",
      "https://www.alook.ai",
      "https://api.alook.ai",
      "https://alook.ai.",
      "https://evil.example",
      "ftp://127.0.0.1:8791",
      "not-a-url",
    ]) {
      expect(() => assertSafeSimulationBaseUrl(forbidden), forbidden).toThrow()
    }

    expect(parseSimulateCliArgs(["--base-url", "https://staging.alook.ai", "--burst", "20", "--json"])).toEqual({
      baseUrl: "https://staging.alook.ai",
      burst: 20,
      json: true,
    })
    expect(() => parseSimulateCliArgs(["--base-url", "https://alook.ai"])).toThrow(/Refusing/)
    expect(() => parseSimulateCliArgs(["--burst", "0"])).toThrow(/between 1 and 100/)
    expect(() => parseSimulateCliArgs(["--bad"])).toThrow(/Unknown flag/)
  })

  it("executes all 7 scenarios (valid, updateFailed, oversize413, redactionZeroLeak, diagnosticPhase11, nativePhase2A, burstRateLimit) and passes on both 429 and fail-open 204", async () => {
    let burstHits = 0
    const isRejectedEvent = (e: Record<string, unknown>, isNative: boolean) => {
      if ("userId" in e || "browser" in e || "os" in e) return true
      if (isNative && e.platform === "web") return true
      const state = e.state as Record<string, unknown> | undefined
      if (typeof state?.assetPath === "string" && !state.assetPath.startsWith("/_next/static/") && !state.assetPath.startsWith("/blog-static/_next/static/")) {
        return true
      }
      return false
    }
    const checkAuth = (headers: Headers): { status?: number; isNative: boolean } => {
      const hasBrowser = headers.has("origin") || headers.has("sec-fetch-site") || headers.has("sec-fetch-mode") || headers.has("sec-fetch-dest") || headers.has("referer")
      if (hasBrowser) {
        const origin = headers.get("origin")
        if (origin !== "http://127.0.0.1:8791") return { status: 403, isNative: false }
        return { isNative: false }
      }
      if (headers.get("x-alook-client") === "native" && !headers.has("cookie")) {
        return { isNative: true }
      }
      return { status: 403, isNative: false }
    }
    const mockFetchRateLimited = vi.fn(async (_url: string, init?: RequestInit) => {
      const headers = new Headers(init?.headers)
      const auth = checkAuth(headers)
      if (auth.status) {
        return new Response(null, { status: auth.status, headers: { "Cache-Control": "no-store, max-age=0" } })
      }
      const raw = String(init?.body ?? "")
      if (Buffer.byteLength(raw, "utf8") > 8192) {
        return new Response(null, { status: 413, headers: { "Cache-Control": "no-store, max-age=0" } })
      }
      const parsed = JSON.parse(raw) as { events?: Array<Record<string, unknown>> }
      if (parsed.events?.some((ev) => isRejectedEvent(ev, auth.isNative))) {
        return new Response(null, { status: 400, headers: { "Cache-Control": "no-store, max-age=0" } })
      }
      if (parsed.events?.[0]?.boundary === "sim_burst") {
        burstHits += 1
        if (burstHits > 30) {
          return new Response(null, { status: 429, headers: { "Cache-Control": "no-store, max-age=0", "Retry-After": "42" } })
        }
      }
      return new Response(null, { status: 204, headers: { "Cache-Control": "no-store, max-age=0" } })
    })

    const res = await runClientErrorSimulation(
      { baseUrl: "http://127.0.0.1:8791", burst: 35 },
      mockFetchRateLimited as unknown as typeof fetch,
    )
    expect(res.allPassed).toBe(true)
    expect(res.scenarios.validError).toMatchObject({ passed: true, status: 204 })
    expect(res.scenarios.updateFailed).toMatchObject({ passed: true, status: 204 })
    expect(res.scenarios.oversize413).toMatchObject({ passed: true, status: 413 })
    expect(res.scenarios.redactionZeroLeak).toMatchObject({ passed: true, redactionStatus: 204, unknownKeyStatus: 400, leakedInResponse: [] })
    expect(res.scenarios.diagnosticPhase11).toMatchObject({ passed: true, diagStatus: 204, spoofBrowserStatus: 400, badAssetPathStatus: 400 })
    expect(res.scenarios.nativePhase2A).toMatchObject({ passed: true, nativeOkStatus: 204, nativeCsrfStatus: 403, nativeCookieStatus: 403, nativeWebPlatformStatus: 400 })
    expect(res.scenarios.burstRateLimit).toMatchObject({ passed: true, status204: 30, status429: 5, failOpenOnly: false })

    // Also passes when rate-limit DO is offline (fail-open 204)
    const mockFetchFailOpen = vi.fn(async (_url: string, init?: RequestInit) => {
      const headers = new Headers(init?.headers)
      const auth = checkAuth(headers)
      if (auth.status) return new Response(null, { status: auth.status })
      const raw = String(init?.body ?? "")
      if (Buffer.byteLength(raw, "utf8") > 8192) return new Response(null, { status: 413 })
      const parsed = JSON.parse(raw) as { events?: Array<Record<string, unknown>> }
      if (parsed.events?.some((ev) => isRejectedEvent(ev, auth.isNative))) return new Response(null, { status: 400 })
      return new Response(null, { status: 204, headers: { "Cache-Control": "no-store, max-age=0" } })
    })
    const resFailOpen = await runClientErrorSimulation(
      { baseUrl: "http://127.0.0.1:8791", burst: 10 },
      mockFetchFailOpen as unknown as typeof fetch,
    )
    expect(resFailOpen.allPassed).toBe(true)
    expect(resFailOpen.scenarios.burstRateLimit).toMatchObject({ passed: true, status204: 10, status429: 0, failOpenOnly: true })
  })
})
