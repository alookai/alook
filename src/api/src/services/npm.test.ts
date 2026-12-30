import { afterEach, describe, expect, it, vi } from "vitest"
import {
  DAEMON_LATEST_VERSION_FRESH_TTL_MS,
  DAEMON_LATEST_VERSION_KV_KEY,
  DAEMON_LATEST_VERSION_KV_TTL_SECONDS,
  DAEMON_NPM_LATEST_URL,
  DAEMON_RELEASE_MANIFEST_URL,
  fetchLatestDaemonVersion,
  type ApiDaemonVersionKvCache,
} from "./npm"

function createMemoryKv() {
  const store = new Map<string, string>()
  const putSpy = vi.fn(
    async (key: string, value: string, _opts?: { expirationTtl?: number }) => {
      store.set(key, value)
    },
  )
  const getSpy = vi.fn(async (key: string) => store.get(key) ?? null)
  const kv: ApiDaemonVersionKvCache = { get: getSpy, put: putSpy }
  return { kv, store, getSpy, putSpy }
}

function makeManifestResponse(version: string, overrides?: Record<string, unknown>) {
  return Response.json({
    schemaVersion: 1,
    channel: "stable",
    daemon: { version },
    ...overrides,
  })
}

function makeWaitUntil() {
  const scheduled: Promise<unknown>[] = []
  const waitUntil = vi.fn((promise: Promise<unknown>) => {
    scheduled.push(promise)
  })
  return { scheduled, waitUntil }
}

describe("fetchLatestDaemonVersion", () => {
  afterEach(() => {
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  it("reads releases.alook.ai manifest first with headers, persists KV, and skips npm", async () => {
    const { kv, store, putSpy } = createMemoryKv()
    const nowMs = Date.parse("2026-12-30T05:00:00.000Z")
    const fetchFn = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      expect(String(input)).toBe(DAEMON_RELEASE_MANIFEST_URL)
      const headers = new Headers(init?.headers)
      expect(headers.get("accept")).toBe("application/json")
      expect(headers.get("user-agent")).toBe("Alook-API/1.0 (+https://alook.ai)")
      expect(init?.signal).toBeDefined()
      return makeManifestResponse("26.12.2903")
    }) as unknown as typeof fetch

    const result = await fetchLatestDaemonVersion({ kv, fetchFn, now: () => nowMs })
    expect(result).toEqual({ version: "26.12.2903", package: "@alook/daemon" })
    expect(fetchFn).toHaveBeenCalledTimes(1)
    expect(putSpy).toHaveBeenCalledWith(
      DAEMON_LATEST_VERSION_KV_KEY,
      expect.any(String),
      { expirationTtl: DAEMON_LATEST_VERSION_KV_TTL_SECONDS },
    )
    const stored = JSON.parse(store.get(DAEMON_LATEST_VERSION_KV_KEY)!) as {
      version: string
      source: string
      expiresAt: number
    }
    expect(stored.version).toBe("26.12.2903")
    expect(stored.source).toBe("release-manifest")
    expect(stored.expiresAt).toBe(nowMs + DAEMON_LATEST_VERSION_FRESH_TTL_MS)

    const cached = await fetchLatestDaemonVersion({ kv, fetchFn, now: () => nowMs + 60_000 })
    expect(cached).toEqual({ version: "26.12.2903", package: "@alook/daemon" })
    expect(fetchFn).toHaveBeenCalledTimes(1)
  })

  it("falls back to npm when manifest fails or returns invalid payload, cancelling non-OK body", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined)
    const { kv, store } = createMemoryKv()
    const nowMs = Date.parse("2026-12-30T05:10:00.000Z")
    const cancelSpy = vi.fn(async () => undefined)
    const nonOkResponse = {
      ok: false,
      status: 503,
      headers: new Headers(),
      body: { cancel: cancelSpy },
    } as unknown as Response

    const fetchFn = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input) === DAEMON_RELEASE_MANIFEST_URL) return nonOkResponse
      expect(String(input)).toBe(DAEMON_NPM_LATEST_URL)
      const headers = new Headers(init?.headers)
      expect(headers.get("accept")).toBe("application/json")
      expect(headers.get("user-agent")).toBe("Alook-API/1.0 (+https://alook.ai)")
      return Response.json({ version: "26.12.2904" })
    }) as unknown as typeof fetch

    const result = await fetchLatestDaemonVersion({ kv, fetchFn, now: () => nowMs })
    expect(result).toEqual({ version: "26.12.2904", package: "@alook/daemon" })
    expect(cancelSpy).toHaveBeenCalledTimes(1)
    expect(JSON.parse(store.get(DAEMON_LATEST_VERSION_KV_KEY)!).source).toBe("npm")
    expect(warnSpy).toHaveBeenCalledWith(
      "daemon_latest_version_upstream_failed",
      expect.objectContaining({
        source: "release_manifest",
        status: 503,
        reason: "http_error",
      }),
    )
    const logPayload = JSON.stringify(warnSpy.mock.calls[0]?.[1])
    expect(logPayload).not.toContain("releases.alook.ai")
    expect(logPayload).not.toContain("Alook-API")
  })

  it("rejects malformed manifest schema, prerelease channel, invalid JSON, and non-semver versions", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined)
    const cases: Array<() => Response> = [
      () => makeManifestResponse("26.12.2903", { schemaVersion: 2 }),
      () => makeManifestResponse("26.12.2903", { channel: "prerelease" }),
      () => makeManifestResponse("26.12.2903-beta.1"),
      () => new Response("not-json", { status: 200 }),
    ]

    for (const makeBad of cases) {
      const fetchFn = vi.fn(async (input: string | URL | Request) => {
        if (String(input) === DAEMON_RELEASE_MANIFEST_URL) return makeBad()
        return Response.json({ version: "26.12.2905-rc.1" })
      }) as unknown as typeof fetch

      const result = await fetchLatestDaemonVersion({ fetchFn })
      expect(result).toBeNull()
    }
    expect(warnSpy).toHaveBeenCalled()
  })

  it("honors npm 429 Retry-After backoff (delta-sec, HTTP-date, default 5m, clamp) and skips npm", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined)
    const { kv, store } = createMemoryKv()
    const nowMs = Date.parse("2026-12-30T06:00:00.000Z")
    store.set(
      DAEMON_LATEST_VERSION_KV_KEY,
      JSON.stringify({
        version: "26.12.2901",
        fetchedAt: "2026-12-30T05:00:00.000Z",
        expiresAt: nowMs - 1_000,
        source: "release-manifest",
      }),
    )

    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      if (String(input) === DAEMON_RELEASE_MANIFEST_URL) {
        return new Response("down", { status: 503 })
      }
      return new Response("rate limited", {
        status: 429,
        headers: { "Retry-After": "120" },
      })
    })
    const fetchFn = fetchMock as unknown as typeof fetch

    const first = await fetchLatestDaemonVersion({ kv, fetchFn, now: () => nowMs })
    expect(first).toEqual({ version: "26.12.2901", package: "@alook/daemon" })
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(warnSpy).toHaveBeenCalledWith(
      "daemon_latest_version_upstream_failed",
      expect.objectContaining({
        source: "npm",
        status: 429,
        reason: "rate_limited",
        retryAfterSec: 120,
      }),
    )

    // Within 120s backoff window: manifest is retried, npm is skipped.
    const second = await fetchLatestDaemonVersion({ kv, fetchFn, now: () => nowMs + 60_000 })
    expect(second).toEqual({ version: "26.12.2901", package: "@alook/daemon" })
    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect(String(fetchMock.mock.calls[2]?.[0])).toBe(DAEMON_RELEASE_MANIFEST_URL)

    // After 120s backoff window expires: npm is attempted again (with HTTP-date clamped to 30m).
    const farFutureDate = new Date(nowMs + 125_000 + 7_200_000).toUTCString()
    fetchMock.mockImplementationOnce(async () => new Response("down", { status: 503 }))
    fetchMock.mockImplementationOnce(
      async () => new Response("rate limited", { status: 429, headers: { "Retry-After": farFutureDate } }),
    )
    await fetchLatestDaemonVersion({ kv, fetchFn, now: () => nowMs + 125_000 })
    const storedAfterClamp = JSON.parse(store.get(DAEMON_LATEST_VERSION_KV_KEY)!) as {
      npmBackoffUntil?: number
    }
    expect(storedAfterClamp.npmBackoffUntil).toBe(nowMs + 125_000 + 30 * 60 * 1000)
  })

  it("defaults npm 429 without Retry-After to 300s and clamps low Retry-After to 60s", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined)
    const { kv } = createMemoryKv()
    const nowMs = Date.parse("2026-12-30T07:00:00.000Z")
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      if (String(input) === DAEMON_RELEASE_MANIFEST_URL) {
        return new Response("down", { status: 503 })
      }
      return new Response("rate limited", { status: 429 })
    })
    const fetchFn = fetchMock as unknown as typeof fetch

    expect(await fetchLatestDaemonVersion({ kv, fetchFn, now: () => nowMs })).toBeNull()
    expect(fetchMock).toHaveBeenCalledTimes(2)

    // Still backed off at +299s -> skips npm.
    expect(await fetchLatestDaemonVersion({ kv, fetchFn, now: () => nowMs + 299_000 })).toBeNull()
    expect(fetchMock).toHaveBeenCalledTimes(3)

    // Backoff expires at +300s; 503 with Retry-After: 5 clamps to 60s.
    fetchMock.mockImplementationOnce(async () => new Response("down", { status: 503 }))
    fetchMock.mockImplementationOnce(
      async () => new Response("busy", { status: 503, headers: { "Retry-After": "5" } }),
    )
    expect(await fetchLatestDaemonVersion({ kv, fetchFn, now: () => nowMs + 300_000 })).toBeNull()
    expect(fetchMock).toHaveBeenCalledTimes(5)

    // Backed off for clamped 60s -> +59s skips npm.
    expect(await fetchLatestDaemonVersion({ kv, fetchFn, now: () => nowMs + 359_000 })).toBeNull()
    expect(fetchMock).toHaveBeenCalledTimes(6)
  })

  it("serves stale KV immediately with single-flight waitUntil SWR, cooldown, and isolate cache", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined)
    const nowMs = Date.parse("2026-12-30T08:00:00.000Z")
    const { kv, store, putSpy } = createMemoryKv()
    const rawStale = JSON.stringify({
      version: "26.12.2901",
      fetchedAt: "2026-12-30T07:00:00.000Z",
      expiresAt: nowMs - 1_000,
      source: "release-manifest",
    })
    store.set(DAEMON_LATEST_VERSION_KV_KEY, rawStale)
    const edgeStaleKv: ApiDaemonVersionKvCache = {
      get: vi.fn(async () => rawStale),
      put: kv.put,
    }

    let releaseFetch!: () => void
    const gate = new Promise<void>((resolve) => {
      releaseFetch = resolve
    })
    const fetchFn = vi.fn(async () => {
      await gate
      return makeManifestResponse("26.12.2909")
    }) as unknown as typeof fetch
    const { scheduled, waitUntil } = makeWaitUntil()

    const [a, b] = await Promise.all([
      fetchLatestDaemonVersion({ kv: edgeStaleKv, fetchFn, now: () => nowMs, waitUntil }),
      fetchLatestDaemonVersion({ kv: edgeStaleKv, fetchFn, now: () => nowMs, waitUntil }),
    ])
    expect(a).toEqual({ version: "26.12.2901", package: "@alook/daemon" })
    expect(b).toEqual({ version: "26.12.2901", package: "@alook/daemon" })
    expect(waitUntil).toHaveBeenCalledTimes(1)

    releaseFetch()
    await Promise.all(scheduled)
    expect(putSpy).toHaveBeenCalledTimes(1)

    // Even when KV edge cache still returns rawStale, isolate retains fresh entry.
    const third = await fetchLatestDaemonVersion({
      kv: edgeStaleKv,
      fetchFn,
      now: () => nowMs + 10_000,
      waitUntil,
    })
    expect(third).toEqual({ version: "26.12.2909", package: "@alook/daemon" })
    expect(fetchFn).toHaveBeenCalledTimes(1)
  })

  it("handles timeout, network error, and throwing or missing CACHE_KV gracefully", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined)
    vi.useFakeTimers()
    const hangingFetch = vi.fn((_input: string | URL | Request, init?: RequestInit) => (
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(new DOMException("aborted", "AbortError"))
        })
      })
    )) as unknown as typeof fetch

    const brokenKv: ApiDaemonVersionKvCache = {
      get: vi.fn(async () => {
        throw new Error("kv read failed")
      }),
      put: vi.fn(async () => {
        throw new Error("kv write failed")
      }),
    }

    const pending = fetchLatestDaemonVersion({
      kv: brokenKv,
      fetchFn: hangingFetch,
      timeoutMs: 50,
    })
    await vi.advanceTimersByTimeAsync(120)
    await expect(pending).resolves.toBeNull()
    expect(warnSpy).toHaveBeenCalledWith(
      "daemon_latest_version_upstream_failed",
      expect.objectContaining({ source: "release_manifest", status: null, reason: "timeout" }),
    )

    vi.useRealTimers()
    const okFetch = vi.fn(async () => makeManifestResponse("26.12.2910")) as unknown as typeof fetch
    const degraded = await fetchLatestDaemonVersion({ kv: brokenKv, fetchFn: okFetch })
    expect(degraded).toEqual({ version: "26.12.2910", package: "@alook/daemon" })
  })
})
