/// <reference types="@cloudflare/vitest-plugin/types" />

import { env, exports } from "cloudflare:workers"
import { afterEach, describe, expect, it, vi } from "vitest"
import { getRuntimeWorker, signSessionCookie } from "./helpers"

const runtimeEnv = env as unknown as {
  BUG_REPORTS: R2Bucket
  BETTER_AUTH_SECRET: string
}
const worker = getRuntimeWorker(exports)

describe("POST /api/client-errors workerd runtime", () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("enforces same-origin/cross-site 403, 413 oversize, 400 unknown-key rejection, and host isolation in real workerd", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})

    const missingOrigin = await worker.fetch(
      new Request("https://alook.ai/api/client-errors", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ events: [{ platform: "web", kind: "js_error" }] }),
      }),
    )
    expect(missingOrigin.status).toBe(403)

    const crossSite = await worker.fetch(
      new Request("https://alook.ai/api/client-errors", {
        method: "POST",
        headers: {
          Origin: "https://alook.ai",
          "Sec-Fetch-Site": "cross-site",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ events: [{ platform: "web", kind: "js_error" }] }),
      }),
    )
    expect(crossSite.status).toBe(403)

    const pageHost = await worker.fetch(
      new Request("https://alook.page/api/client-errors", {
        method: "POST",
        headers: { Origin: "https://alook.page", "Content-Type": "application/json" },
        body: JSON.stringify({ events: [{ platform: "web", kind: "js_error" }] }),
      }),
    )
    expect(pageHost.status).toBe(404)

    const oversized = await worker.fetch(
      new Request("https://alook.ai/api/client-errors", {
        method: "POST",
        headers: { Origin: "https://alook.ai", "Content-Type": "application/json" },
        body: JSON.stringify({ events: [{ platform: "web", kind: "js_error", message: "x".repeat(9000) }] }),
      }),
    )
    expect(oversized.status).toBe(413)

    const unknownKey = await worker.fetch(
      new Request("https://alook.ai/api/client-errors", {
        method: "POST",
        headers: { Origin: "https://alook.ai", "Content-Type": "application/json" },
        body: JSON.stringify({ events: [{ platform: "web", kind: "js_error", unexpected: true }] }),
      }),
    )
    expect(unknownKey.status).toBe(400)
    expect(warnSpy).not.toHaveBeenCalled()
  })

  it("accepts unauthenticated and authenticated beacons without COMMUNITY_CONTRACT_HEADER, redacts PII, emits console.warn, and writes zero BUG_REPORTS R2 objects", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    const beforeList = await runtimeEnv.BUG_REPORTS.list()
    const sessionCookie = await signSessionCookie("rt_client_err_tok", runtimeEnv.BETTER_AUTH_SECRET)

    const res = await worker.fetch(
      new Request("https://alook.ai/api/client-errors", {
        method: "POST",
        headers: {
          Origin: "https://alook.ai",
          Cookie: sessionCookie,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          events: [
            {
              platform: "web",
              kind: "react_boundary",
              appVersion: "0.1.110",
              webBuildId: "rt-build-1",
              schemaVersion: 3,
              surface: "/c/channels/s_rt/c_rt?foo=1#target=https://alook.ai/c/channels/s1/c1",
              boundary: "community_chunk_boundary",
              name: "ChunkLoadError",
              code: "chunk_load",
              message: "Release 0.1.110 failed for bob@example.com from 192.168.1.42 anon_rt_session_99 /Users/bob/src/a.ts #access_token=tok123 /c/invite/inv999 alook_secret_99",
              stack: ["at render (https://alook.ai/_next/static/chunks/main.js?v=1:12:3)"],
              breadcrumbs: ["route:/c/channel", "peer:203.0.113.7", "id:anon_crumb_4242", "vis:visible"],
              state: { swState: "activated", online: true, visibilityState: "visible" },
            },
          ],
        }),
      }),
    )

    expect(res.status).toBe(204)
    expect(res.headers.get("Cache-Control")).toBe("no-store, max-age=0")
    expect(res.headers.get("X-Alook-Community-Contract")).toBeNull()

    expect(errSpy).not.toHaveBeenCalled()
    expect(warnSpy).toHaveBeenCalledTimes(1)
    const logged = String(warnSpy.mock.calls[0]?.[0])
    expect(logged).not.toContain("bob@example.com")
    expect(logged).not.toContain("192.168.1.42")
    expect(logged).not.toContain("203.0.113.7")
    expect(logged).not.toContain("anon_rt_session_99")
    expect(logged).not.toContain("anon_crumb_4242")
    expect(logged).not.toContain("/Users/bob")
    expect(logged).not.toContain("#access_token=")
    expect(logged).not.toContain("#target=")
    expect(logged).not.toContain("inv999")
    expect(logged).not.toContain("alook_secret_99")
    expect(logged).not.toContain("userId")
    expect(logged).not.toContain("actorId")
    expect(logged).not.toContain("anon_")
    const parsed = JSON.parse(logged) as Record<string, unknown>
    expect(parsed.event).toBe("client_error")
    expect(parsed.surface).toBe("/c/channel")
    expect(parsed.boundary).toBe("community_chunk_boundary")
    expect(String(parsed.message)).toContain("Release 0.1.110")

    const afterList = await runtimeEnv.BUG_REPORTS.list()
    expect(afterList.objects.length).toBe(beforeList.objects.length)
  })

  it("parses browser/os from UA without logging raw UA, logs Phase 1.1 diagnostic fields, and rejects spoofed browser/bad assetPath in workerd", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    const rawUa = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_3 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.3 Mobile/15E148 Safari/604.1"

    const okRes = await worker.fetch(
      new Request("https://alook.ai/api/client-errors", {
        method: "POST",
        headers: {
          Origin: "https://alook.ai",
          "User-Agent": rawUa,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          events: [
            {
              platform: "web",
              kind: "react_boundary",
              appVersion: "0.1.110",
              webBuildId: "rt-build-1",
              schemaVersion: 3,
              surface: "/c/channel",
              boundary: "community_chunk_boundary",
              name: "ChunkLoadError",
              code: "chunk_load",
              message: "Loading chunk failed",
              stack: [],
              componentStack: ["at MessageList", "at ChannelRoute"],
              state: {
                assetPath: "/_next/static/chunks/channel-rt.js",
                digest: "NEXT_RT_DIGEST_1",
                cause: "ApiError(503): gateway timeout",
                httpStatus: 503,
                endpoint: "/api/community/channels/:id/messages",
              },
            },
          ],
        }),
      }),
    )
    expect(okRes.status).toBe(204)
    expect(warnSpy).toHaveBeenCalledTimes(1)
    const logged = String(warnSpy.mock.calls[0]?.[0])
    expect(logged).not.toContain(rawUa)
    expect(JSON.parse(logged)).toMatchObject({
      browser: "safari/18",
      os: "ios/18",
      componentStack: ["at MessageList", "at ChannelRoute"],
      state: {
        assetPath: "/_next/static/chunks/channel-rt.js",
        digest: "NEXT_RT_DIGEST_1",
        cause: "ApiError(503): gateway timeout",
        httpStatus: 503,
        endpoint: "/api/community/channels/:id/messages",
      },
    })

    const spoofRes = await worker.fetch(
      new Request("https://alook.ai/api/client-errors", {
        method: "POST",
        headers: { Origin: "https://alook.ai", "Content-Type": "application/json" },
        body: JSON.stringify({ events: [{ platform: "web", kind: "js_error", browser: "chrome/134" }] }),
      }),
    )
    expect(spoofRes.status).toBe(400)

    const badAssetRes = await worker.fetch(
      new Request("https://alook.ai/api/client-errors", {
        method: "POST",
        headers: { Origin: "https://alook.ai", "Content-Type": "application/json" },
        body: JSON.stringify({ events: [{ platform: "web", kind: "chunk_load", state: { assetPath: "https://evil.example/x.js" } }] }),
      }),
    )
    expect(badAssetRes.status).toBe(400)
  })

  it("supports controlled native ingestion in real workerd while blocking browser CSRF and ambient cookies", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    const nativeHeaders = {
      "Content-Type": "application/json; charset=utf-8",
      "X-Alook-Client": "native",
      "User-Agent": "AlookNative/0.1.113 (Windows)",
    }

    const csrfRes = await worker.fetch(
      new Request("https://alook.ai/api/client-errors", {
        method: "POST",
        headers: { ...nativeHeaders, Origin: "https://evil.example" },
        body: JSON.stringify({ events: [{ platform: "desktop_windows", kind: "rust_panic", appVersion: "0.1.113" }] }),
      }),
    )
    expect(csrfRes.status).toBe(403)

    const cookieRes = await worker.fetch(
      new Request("https://alook.ai/api/client-errors", {
        method: "POST",
        headers: { ...nativeHeaders, Cookie: "session=forbidden" },
        body: JSON.stringify({ events: [{ platform: "desktop_windows", kind: "rust_panic", appVersion: "0.1.113" }] }),
      }),
    )
    expect(cookieRes.status).toBe(403)

    const okRes = await worker.fetch(
      new Request("https://alook.ai/api/client-errors", {
        method: "POST",
        headers: nativeHeaders,
        body: JSON.stringify({
          events: [
            {
              platform: "desktop_windows",
              kind: "updater_failed",
              appVersion: "0.1.113",
              surface: "/other",
              boundary: "updater",
              name: "UpdaterError",
              code: "updater_install_failed",
              message: "Install failed in C:\\Users\\alice\\AppData\\Local\\Temp\\update.msi",
            },
          ],
        }),
      }),
    )
    expect(okRes.status).toBe(204)
    expect(warnSpy).toHaveBeenCalledTimes(1)
    const logged = String(warnSpy.mock.calls[0]?.[0])
    expect(logged).not.toContain("alice")
    expect(JSON.parse(logged)).toMatchObject({
      platform: "desktop_windows",
      kind: "updater_failed",
      browser: "native_shell",
      os: "windows",
      boundary: "updater",
      code: "updater_install_failed",
    })
  })
})
