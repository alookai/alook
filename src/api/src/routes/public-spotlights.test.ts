import {
  MAX_FEATURE_SPOTLIGHT_ASSET_BYTES,
  MAX_SPOTLIGHT_SCENE_BYTES,
  SPOTLIGHT_SCENE_ASSET_CACHE_CONTROL,
  SPOTLIGHT_SCENE_ASSET_CONTENT_TYPE,
} from "@alook/shared/feature-spotlight"
import type { FeatureSpotlightRow } from "@alook/shared/db"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  makeApiEnv,
  makeFakeR2Bucket,
  makeMockDbServices,
  mockSharedDbQueries,
} from "./route-test-helpers"

vi.mock("../services/db", () => makeMockDbServices())

const q = vi.hoisted(() => ({
  communityFeatureSpotlight: {
    listActiveFeatureSpotlights: vi.fn(),
  },
}))

vi.mock("@alook/shared/db", () => mockSharedDbQueries(q))

import { app } from "../app"

function makePayloadJson(spotlightId: string): string {
  return JSON.stringify({
    schemaVersion: 1,
    platforms: ["web", "desktop"],
    minAccountAgeHours: 24,
    allowIfSentMessage: true,
    slides: [
      {
        headline: { en: "Server Themes" },
        summary: { en: "Give each workspace its own palette." },
        visual: {
          kind: "scene_bundle",
          assetKey: `${spotlightId}/1111111111111111.html`,
          alt: { en: "Themes preview" },
        },
        cta: { type: "none" },
      },
    ],
  })
}

const VALID_PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00])
const VALID_WEBP = new Uint8Array([
  0x52, 0x49, 0x46, 0x46, 0x10, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x00, 0x00, 0x00, 0x00,
])
const FAKE_SVG = new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'></svg>")

function makeRow(overrides: Partial<FeatureSpotlightRow> = {}): FeatureSpotlightRow {
  const id = overrides.id ?? "rel-2612"
  return {
    id,
    releaseVersion: "26.12",
    status: "active",
    priority: 100,
    schemaVersion: 1,
    payloadJson: makePayloadJson(id),
    publishedAt: "2026-12-01T00:00:00.000Z",
    expiresAt: "2099-01-01T00:00:00.000Z",
    version: 1,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    ...overrides,
  }
}

describe("public feature spotlight catalog and R2 asset routes", () => {
  const originalCaches = (globalThis as { caches?: unknown }).caches

  beforeEach(() => {
    vi.clearAllMocks()
    delete (globalThis as { caches?: unknown }).caches
  })

  afterEach(() => {
    if (originalCaches === undefined) delete (globalThis as { caches?: unknown }).caches
    else (globalThis as { caches?: unknown }).caches = originalCaches
  })

  it("returns activeSpotlights and latestSpotlight while hiding draft, archived, future, and corrupt rows", async () => {
    const writeDataPoint = vi.fn()
    q.communityFeatureSpotlight.listActiveFeatureSpotlights.mockResolvedValue([
      makeRow({ id: "rel-active", priority: 200, publishedAt: "2026-12-20T00:00:00.000Z" }),
      makeRow({
        id: "rel-expired-whole",
        priority: 100,
        publishedAt: "2026-12-25T00:00:00Z",
        expiresAt: "2026-12-26T00:00:00.000Z",
      }),
      makeRow({
        id: "rel-expired-newer",
        priority: 100,
        publishedAt: "2026-12-25T00:00:00.500Z",
        expiresAt: "2026-12-26T00:00:00.000Z",
      }),
      makeRow({
        id: "rel-future",
        priority: 999,
        publishedAt: "2098-01-01T00:00:00.000Z",
        expiresAt: "2099-01-01T00:00:00.000Z",
      }),
      makeRow({ id: "rel-draft", status: "draft" }),
      makeRow({ id: "rel-archived", status: "archived" }),
      makeRow({ id: "rel-corrupt", payloadJson: "{not-json" }),
    ])

    const env = {
      ...makeApiEnv("pub-secret"),
      ANALYTICS: { writeDataPoint } as unknown as AnalyticsEngineDataset,
    }
    const res = await app.fetch(new Request("https://alook.ai/api/public/spotlights"), env)
    expect(res.status).toBe(200)
    expect(res.headers.get("Cache-Control")).toBe(
      "public, max-age=300, s-maxage=300, stale-while-revalidate=3600",
    )
    expect(res.headers.get("Set-Cookie")).toBeNull()
    const etag = res.headers.get("ETag")
    expect(etag).toMatch(/^W\/"[a-f0-9]{24}"$/)

    const body = (await res.json()) as {
      schemaVersion: number
      activeSpotlights: Array<{ id: string }>
      latestSpotlight: { id: string } | null
    }
    expect(body.schemaVersion).toBe(1)
    expect(body.activeSpotlights.map((s) => s.id)).toEqual(["rel-active"])
    expect(body.latestSpotlight?.id).toBe("rel-expired-newer")

    // Single terminal catalog_read event per request (no double-counting); unconfigured stays noise-free
    const catalogEvents = writeDataPoint.mock.calls
      .map((c) => (c[0] as { blobs: string[] }).blobs)
      .filter((b) => b[1] === "spotlight.catalog_read")
    expect(catalogEvents).toHaveLength(1)
    expect(catalogEvents[0]![8]).toBe("error")
    expect(catalogEvents[0]![9]).toBe("corrupt_payload")

    // Conditional ETag -> 304
    const res304 = await app.fetch(
      new Request("https://alook.ai/api/public/spotlights", { headers: { "if-none-match": etag! } }),
      env,
    )
    expect(res304.status).toBe(304)
  })

  it("uses caches.default with canonical origin, serves cache hits/304, and bypasses mismatched hosts", async () => {
    const store = new Map<string, Response>()
    const match = vi.fn(async (req: Request) => store.get(req.url)?.clone())
    const put = vi.fn(async (req: Request, res: Response) => {
      store.set(req.url, res)
    })
    ;(globalThis as { caches?: unknown }).caches = { default: { match, put } }
    const writeDataPoint = vi.fn()
    const env = {
      ...makeApiEnv("pub-secret"),
      ALOOK_PUBLIC_URL: "https://alook.ai",
      ANALYTICS: { writeDataPoint } as unknown as AnalyticsEngineDataset,
    }
    q.communityFeatureSpotlight.listActiveFeatureSpotlights.mockResolvedValue([makeRow()])

    const waitUntil = vi.fn((p: Promise<unknown>) => void p)
    const first = await app.fetch(
      new Request("https://alook.ai/api/public/spotlights"),
      env,
      { waitUntil } as unknown as ExecutionContext,
    )
    expect(first.status).toBe(200)
    expect(put).toHaveBeenCalledTimes(1)
    expect(waitUntil).toHaveBeenCalledTimes(1)
    const etag = first.headers.get("ETag")!

    // Second request serves from edge cache without calling D1 again
    const second = await app.fetch(new Request("https://alook.ai/api/public/spotlights"), env)
    expect(second.status).toBe(200)
    expect(q.communityFeatureSpotlight.listActiveFeatureSpotlights).toHaveBeenCalledTimes(1)

    // Conditional hit from edge cache -> 304
    const third = await app.fetch(
      new Request("https://alook.ai/api/public/spotlights", { headers: { "if-none-match": etag } }),
      env,
    )
    expect(third.status).toBe(304)

    // Mismatched host bypasses caches.default and logs exactly one terminal host_mismatch telemetry event
    writeDataPoint.mockClear()
    const bypass = await app.fetch(new Request("https://staging.alook.ai/api/public/spotlights"), env)
    expect(bypass.status).toBe(200)
    expect(q.communityFeatureSpotlight.listActiveFeatureSpotlights).toHaveBeenCalledTimes(2)
    const bypassEvents = writeDataPoint.mock.calls
      .map((c) => (c[0] as { blobs: string[] }).blobs)
      .filter((b) => b[1] === "spotlight.catalog_read")
    expect(bypassEvents).toHaveLength(1)
    expect(bypassEvents[0]![7]).toBe("cache_bypass")
    expect(bypassEvents[0]![8]).toBe("error")
    expect(bypassEvents[0]![9]).toBe("host_mismatch")
  })

  it("handles edge cache match/put errors and D1 read errors gracefully", async () => {
    ;(globalThis as { caches?: unknown }).caches = {
      default: {
        match: vi.fn(async () => {
          throw new Error("cache-read-boom")
        }),
        put: vi.fn(async () => {
          throw new Error("cache-put-boom")
        }),
      },
    }
    const env = { ...makeApiEnv("pub-secret"), ALOOK_PUBLIC_URL: "https://alook.ai" }
    q.communityFeatureSpotlight.listActiveFeatureSpotlights.mockResolvedValueOnce([])
    const okRes = await app.fetch(new Request("https://alook.ai/api/public/spotlights"), env)
    expect(okRes.status).toBe(200)
    await expect(okRes.json()).resolves.toEqual({
      schemaVersion: 1,
      activeSpotlights: [],
      latestSpotlight: null,
    })

    q.communityFeatureSpotlight.listActiveFeatureSpotlights.mockRejectedValueOnce(new Error("d1-down"))
    const errRes = await app.fetch(new Request("https://alook.ai/api/public/spotlights"), env)
    expect(errRes.status).toBe(500)
  })

  it("streams verified raster R2 assets, supports 304/HEAD, and rejects invalid paths/magic bytes", async () => {
    const bucket = makeFakeR2Bucket({
      "spotlights/rel-2612/0123456789abcdef.png": {
        bytes: VALID_PNG,
        contentType: "image/png",
        etag: '"etag-png-1"',
      },
      "spotlights/rel-2612/fedcba9876543210.webp": {
        bytes: VALID_WEBP,
        contentType: "image/webp",
        etag: '"etag-webp-1"',
      },
      "spotlights/rel-2612/aaaaaaaaaaaaaaaa.png": {
        bytes: FAKE_SVG,
        contentType: "image/png",
        etag: '"etag-bad-1"',
      },
      "spotlights/rel-2612/bbbbbbbbbbbbbbbb.png": {
        bytes: (() => {
          const big = new Uint8Array(MAX_FEATURE_SPOTLIGHT_ASSET_BYTES + 1)
          big.set(VALID_PNG, 0)
          return big
        })(),
        contentType: "image/png",
        etag: '"etag-big-1"',
      },
    })
    const writeDataPoint = vi.fn()
    const env = {
      ...makeApiEnv("pub-secret"),
      COMMUNITY_MEDIA: bucket,
      ANALYTICS: { writeDataPoint } as unknown as AnalyticsEngineDataset,
    }

    // Invalid path -> 400
    const badPath = await app.fetch(
      new Request("https://alook.ai/api/public/spotlights/assets/rel-2612/bad.svg"),
      env,
    )
    expect(badPath.status).toBe(400)

    // Missing R2 key -> 404
    const missing = await app.fetch(
      new Request("https://alook.ai/api/public/spotlights/assets/rel-2612/1111111111111111.png"),
      env,
    )
    expect(missing.status).toBe(404)

    // Valid raster stream -> 200 with sandbox CSP & immutable cache
    const valid = await app.fetch(
      new Request("https://alook.ai/api/public/spotlights/assets/rel-2612/0123456789abcdef.png"),
      env,
    )
    expect(valid.status).toBe(200)
    expect(valid.headers.get("Content-Type")).toBe("image/png")
    expect(valid.headers.get("Content-Security-Policy")).toBe("sandbox; default-src 'none'")
    expect(valid.headers.get("X-Content-Type-Options")).toBe("nosniff")
    expect(new Uint8Array(await valid.arrayBuffer())).toEqual(VALID_PNG)

    // Conditional 304 + HEAD
    const notMod = await app.fetch(
      new Request("https://alook.ai/api/public/spotlights/assets/rel-2612/fedcba9876543210.webp", {
        headers: { "if-none-match": '"etag-webp-1"' },
      }),
      env,
    )
    expect(notMod.status).toBe(304)

    const head = await app.fetch(
      new Request("https://alook.ai/api/public/spotlights/assets/rel-2612/fedcba9876543210.webp", {
        method: "HEAD",
      }),
      env,
    )
    expect(head.status).toBe(200)
    expect(head.headers.get("Content-Type")).toBe("image/webp")

    // Forged SVG disguised as .png -> 500 invalid magic bytes
    const forged = await app.fetch(
      new Request("https://alook.ai/api/public/spotlights/assets/rel-2612/aaaaaaaaaaaaaaaa.png"),
      env,
    )
    expect(forged.status).toBe(500)

    // Oversized R2 asset (> 256 KiB) rejected before streaming with asset_too_large telemetry
    writeDataPoint.mockClear()
    const tooBig = await app.fetch(
      new Request("https://alook.ai/api/public/spotlights/assets/rel-2612/bbbbbbbbbbbbbbbb.png"),
      env,
    )
    expect(tooBig.status).toBe(500)
    expect(writeDataPoint.mock.calls.map((c) => (c[0] as { blobs: string[] }).blobs[9])).toContain(
      "asset_too_large",
    )

    // R2 read error -> 500
    const brokenEnv = {
      ...makeApiEnv("pub-secret"),
      COMMUNITY_MEDIA: {
        get: vi.fn(async () => {
          throw new Error("r2-down")
        }),
      } as unknown as R2Bucket,
    }
    const r2Err = await app.fetch(
      new Request("https://alook.ai/api/public/spotlights/assets/rel-2612/0123456789abcdef.png"),
      brokenEnv,
    )
    expect(r2Err.status).toBe(500)
  })

  it(
    "streams validated .html scene bundles as text/plain attachment and rejects unsafe or oversized scenes",
    async () => {
    const validSceneBytes = new TextEncoder().encode('<style>.stage{opacity:1}</style><div class="stage"></div>')
    const xssSceneBytes = new TextEncoder().encode("<div><script>alert(1)</script></div>")
    const oversizedSceneBytes = new TextEncoder().encode(`<div>${"a".repeat(MAX_SPOTLIGHT_SCENE_BYTES)}</div>`)
    const bucket = makeFakeR2Bucket({
      "spotlights/rel-2612/1111111111111111.html": {
        bytes: validSceneBytes,
        contentType: "text/html",
        etag: '"etag-scene-1"',
      },
      "spotlights/rel-2612/2222222222222222.html": {
        bytes: xssSceneBytes,
        contentType: "text/plain; charset=utf-8",
        etag: '"etag-scene-xss"',
      },
      "spotlights/rel-2612/3333333333333333.html": {
        bytes: oversizedSceneBytes,
        contentType: "text/plain; charset=utf-8",
        etag: '"etag-scene-big"',
      },
    })
    const writeDataPoint = vi.fn()
    const env = {
      ...makeApiEnv("pub-secret"),
      COMMUNITY_MEDIA: bucket,
      ANALYTICS: { writeDataPoint } as unknown as AnalyticsEngineDataset,
    }

    const okRes = await app.fetch(
      new Request("https://alook.ai/api/public/spotlights/assets/rel-2612/1111111111111111.html"),
      env,
    )
    expect(okRes.status).toBe(200)
    expect(okRes.headers.get("Content-Type")).toBe(SPOTLIGHT_SCENE_ASSET_CONTENT_TYPE)
    expect(okRes.headers.get("Content-Disposition")).toBe("attachment")
    expect(okRes.headers.get("Cache-Control")).toBe(SPOTLIGHT_SCENE_ASSET_CACHE_CONTROL)
    expect(okRes.headers.get("X-Content-Type-Options")).toBe("nosniff")
    expect(okRes.headers.get("Content-Security-Policy")).toBe("sandbox; default-src 'none'")
    expect(await okRes.text()).toBe('<style>.stage{opacity:1}</style><div class="stage"></div>')

    const headRes = await app.fetch(
      new Request("https://alook.ai/api/public/spotlights/assets/rel-2612/1111111111111111.html", {
        method: "HEAD",
      }),
      env,
    )
    expect(headRes.status).toBe(200)
    expect(headRes.headers.get("Content-Type")).toBe(SPOTLIGHT_SCENE_ASSET_CONTENT_TYPE)
    expect(headRes.headers.get("Content-Disposition")).toBe("attachment")

    const notModRes = await app.fetch(
      new Request("https://alook.ai/api/public/spotlights/assets/rel-2612/1111111111111111.html", {
        headers: { "if-none-match": '"etag-scene-1"' },
      }),
      env,
    )
    expect(notModRes.status).toBe(304)
    expect(notModRes.headers.get("Content-Disposition")).toBe("attachment")

    const xssRes = await app.fetch(
      new Request("https://alook.ai/api/public/spotlights/assets/rel-2612/2222222222222222.html"),
      env,
    )
    expect(xssRes.status).toBe(500)
    expect(writeDataPoint.mock.calls.map((c) => (c[0] as { blobs: string[] }).blobs[9])).toContain(
      "invalid_scene_bundle",
    )

    const bigRes = await app.fetch(
      new Request("https://alook.ai/api/public/spotlights/assets/rel-2612/3333333333333333.html"),
      env,
    )
    expect(bigRes.status).toBe(500)

    // Mismatched R2 metadata size (reports small size, streams > 64 KiB) fails closed
    const streamOverflowBucket = {
      get: vi.fn(async () => ({
        size: 16,
        httpEtag: '"etag-trick"',
        httpMetadata: { contentType: "text/plain" },
        body: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array(0))
            controller.enqueue(oversizedSceneBytes)
            controller.close()
          },
        }),
      })),
    } as unknown as R2Bucket
    const streamOverflowRes = await app.fetch(
      new Request("https://alook.ai/api/public/spotlights/assets/rel-2612/1111111111111111.html"),
      { ...env, COMMUNITY_MEDIA: streamOverflowBucket },
    )
    expect(streamOverflowRes.status).toBe(500)

    // Stream read error propagates cleanly to 500
    const brokenStreamBucket = {
      get: vi.fn(async () => ({
        size: 16,
        httpEtag: '"etag-err"',
        httpMetadata: { contentType: "text/plain" },
        body: new ReadableStream<Uint8Array>({
          pull() {
            throw new Error("stream-failed")
          },
        }),
      })),
    } as unknown as R2Bucket
    const streamErrRes = await app.fetch(
      new Request("https://alook.ai/api/public/spotlights/assets/rel-2612/1111111111111111.html"),
      { ...env, COMMUNITY_MEDIA: brokenStreamBucket },
    )
    expect(streamErrRes.status).toBe(500)
  })
})
