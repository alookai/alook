import { describe, expect, it, vi } from "vitest"
import {
  DEFAULT_OIDC_AUDIENCE,
  DEFAULT_SYNC_ENDPOINT,
  DEFAULT_SYNC_RETRY_DELAYS_MS,
  parseCliArgs,
  requestOidcToken,
  syncDaemonReleaseHost,
  validateSyncTarget,
} from "./sync-daemon-release-host.mjs"

describe("sync-daemon-release-host", () => {
  it("uses the unified 3-4 minute default sync retry schedule", () => {
    expect(DEFAULT_SYNC_RETRY_DELAYS_MS).toEqual([3_000, 8_000, 15_000, 30_000, 45_000, 60_000])
  })

  it("validates channel and daemon-v* tag pairs", () => {
    expect(validateSyncTarget({ channel: "stable", tag: "daemon-v0.1.116" })).toEqual({
      channel: "stable",
      tag: "daemon-v0.1.116",
    })
    expect(validateSyncTarget({ channel: "prerelease", tag: "daemon-v0.1.117-rc.1" })).toEqual({
      channel: "prerelease",
      tag: "daemon-v0.1.117-rc.1",
    })
    expect(() => validateSyncTarget({ channel: "stable", tag: "daemon-v0.1.117-rc.1" })).toThrow()
    expect(() => validateSyncTarget({ channel: "prerelease", tag: "daemon-v0.1.116" })).toThrow()
    expect(() => validateSyncTarget({ channel: "stable", tag: "v0.1.116" })).toThrow()
    expect(() => validateSyncTarget({ channel: "nightly", tag: "daemon-v0.1.116" })).toThrow()
  })

  it("requests a GitHub Actions OIDC JWT for https://releases.alook.ai and retries transient 5xx", async () => {
    const fetchFn = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response("temporary error", { status: 503 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ value: "header.payload.sig" }), { status: 200 }))
    const sleepFn = vi.fn(async () => {})

    const token = await requestOidcToken({
      requestUrl: "https://vstoken.actions.githubusercontent.com/_apis/distributedtask/hubs/Actions?api-version=2.0",
      requestToken: "runner-request-token",
      audience: DEFAULT_OIDC_AUDIENCE,
      fetchFn,
      retryDelaysMs: [10],
      sleepFn,
    })

    expect(token).toBe("header.payload.sig")
    expect(fetchFn).toHaveBeenCalledTimes(2)
    expect(String(fetchFn.mock.calls[0]?.[0])).toContain(
      `audience=${encodeURIComponent(DEFAULT_OIDC_AUDIENCE)}`,
    )
    expect(sleepFn).toHaveBeenCalledWith(10)
  })

  it("retries transient 404 (CDN lag), 429, and 5xx on POST /daemon/sync", async () => {
    const sleepFn = vi.fn(async () => {})
    const fetchFn = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: "not found yet" }), { status: 404 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: "rate limited" }), { status: 429 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: "bad gateway" }), { status: 502 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ ok: true, channel: "stable", tag: "daemon-v0.1.116" }), { status: 200 }),
      )

    const result = await syncDaemonReleaseHost({
      endpoint: DEFAULT_SYNC_ENDPOINT,
      token: "oidc-jwt",
      channel: "stable",
      tag: "daemon-v0.1.116",
      fetchFn,
      retryDelaysMs: [10, 20, 30],
      sleepFn,
    })

    expect(result).toEqual({ ok: true, channel: "stable", tag: "daemon-v0.1.116" })
    expect(fetchFn).toHaveBeenCalledTimes(4)
    expect(sleepFn).toHaveBeenNthCalledWith(1, 10)
    expect(sleepFn).toHaveBeenNthCalledWith(2, 20)
    expect(sleepFn).toHaveBeenNthCalledWith(3, 30)
  })

  it.each([400, 401, 403, 409, 413, 415])(
    "fails fast without retrying on HTTP %s",
    async (status) => {
      const sleepFn = vi.fn(async () => {})
      const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(
        new Response(JSON.stringify({ error: `status-${status}` }), { status }),
      )

      await expect(
        syncDaemonReleaseHost({
          endpoint: DEFAULT_SYNC_ENDPOINT,
          token: "oidc-jwt",
          channel: "stable",
          tag: "daemon-v0.1.116",
          fetchFn,
          retryDelaysMs: [10, 20],
          sleepFn,
        }),
      ).rejects.toThrow(`HTTP ${status}`)
      expect(fetchFn).toHaveBeenCalledTimes(1)
      expect(sleepFn).not.toHaveBeenCalled()
    },
  )

  it("parses --channel, --tag, --endpoint, and --audience flags", () => {
    expect(
      parseCliArgs([
        "--channel",
        "stable",
        "--tag",
        "daemon-v0.1.116",
        "--endpoint",
        "https://preview.releases.alook.ai/daemon/sync",
        "--audience",
        "https://preview.releases.alook.ai",
      ]),
    ).toEqual({
      channel: "stable",
      tag: "daemon-v0.1.116",
      endpoint: "https://preview.releases.alook.ai/daemon/sync",
      audience: "https://preview.releases.alook.ai",
    })
  })
})
