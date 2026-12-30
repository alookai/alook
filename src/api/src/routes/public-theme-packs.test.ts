import type { PartnerThemePackRow } from "@alook/shared/db"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  makeApiEnv,
  makeFakeR2Bucket,
  makeMockDbServices,
  mockSharedDbQueries,
} from "./route-test-helpers"

vi.mock("../services/db", () => makeMockDbServices())

const q = vi.hoisted(() => ({
  communityPartnerThemePack: {
    listCatalogPartnerThemePacks: vi.fn(),
    getPartnerThemePackById: vi.fn(),
  },
}))

vi.mock("@alook/shared/db", () => mockSharedDbQueries(q))

import { app } from "../app"

const VALID_CONFIG = {
  schemaVersion: 1 as const,
  tokens: {
    light: {
      "--background": "#f4f3ef",
      "--foreground": "#0b0f2a",
      "--primary": "#2d2de6",
      "--primary-foreground": "#ffffff",
    },
    dark: {
      "--background": "#090b12",
      "--foreground": "#f4f5fb",
      "--primary": "#6372ff",
      "--primary-foreground": "#080a14",
    },
  },
  swatch: {
    light: {
      background: "#f4f3ef",
      sidebar: "#eae8e2",
      primary: "#2d2de6",
      accent: "#e4e3f6",
      foreground: "#0b0f2a",
    },
    dark: {
      background: "#090b12",
      sidebar: "#101322",
      primary: "#6372ff",
      accent: "#1c2240",
      foreground: "#f4f5fb",
    },
  },
  decoration: {
    sidebar: { type: "none" as const },
  },
}

const VALID_CONFIG_JSON = JSON.stringify(VALID_CONFIG)

function makeRow(overrides: Partial<PartnerThemePackRow> = {}): PartnerThemePackRow {
  return {
    id: "partner-berlin",
    label: "Berlin Partner",
    description: "Official Berlin pack",
    status: "active",
    sortOrder: 10,
    schemaVersion: 1,
    configJson: VALID_CONFIG_JSON,
    eligibleServerIdsJson: null,
    version: 2,
    createdAt: "2026-12-30T00:00:00.000Z",
    updatedAt: "2026-12-30T01:00:00.000Z",
    ...overrides,
  }
}

describe("public partner theme pack catalog & R2 raster asset routes", () => {
  const originalCaches = (globalThis as { caches?: unknown }).caches

  beforeEach(() => {
    vi.clearAllMocks()
    delete (globalThis as { caches?: unknown }).caches
  })

  afterEach(() => {
    if (originalCaches === undefined) {
      delete (globalThis as { caches?: unknown }).caches
    } else {
      ;(globalThis as { caches?: unknown }).caches = originalCaches
    }
  })

  it(
    "lists only public active packs, excludes archived/private/draft/corrupt rows, and supports weak ETag 304",
    async () => {
    q.communityPartnerThemePack.listCatalogPartnerThemePacks.mockResolvedValue([
      makeRow({ id: "pack-active", status: "active", sortOrder: 10 }),
      makeRow({ id: "pack-archived", status: "archived", sortOrder: 20, version: 3 }),
      makeRow({ id: "pack-private", eligibleServerIdsJson: '["srv_secret"]' }),
      makeRow({ id: "pack-draft", status: "draft" }),
      makeRow({ id: "pack-corrupt", configJson: "{bad-json" }),
    ])

    const env = makeApiEnv("pub-secret")
    const res = await app.fetch(new Request("https://alook.ai/api/public/theme-packs"), env)
    expect(res.status).toBe(200)
    expect(res.headers.get("Cache-Control")).toBe(
      "public, max-age=300, s-maxage=300, stale-while-revalidate=3600",
    )
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff")
    expect(res.headers.get("Set-Cookie")).toBeNull()

    const etag = res.headers.get("ETag")
    expect(etag).toMatch(/^W\/"[a-f0-9]{24}"$/)

    const body = (await res.json()) as { schemaVersion: number; packs: Array<Record<string, unknown>> }
    expect(body.schemaVersion).toBe(1)
    expect(body.packs.map((p) => p.id)).toEqual(["pack-active"])
    expect(body.packs[0]).not.toHaveProperty("eligibleServerIds")
    expect(body.packs[0]).not.toHaveProperty("eligibleServerIdsJson")

    const notModified = await app.fetch(
      new Request("https://alook.ai/api/public/theme-packs", {
        headers: { "If-None-Match": etag! },
      }),
      env,
    )
    expect(notModified.status).toBe(304)
    expect(notModified.headers.get("ETag")).toBe(etag)
    expect(notModified.headers.get("Cache-Control")).toBe(
      "public, max-age=300, s-maxage=300, stale-while-revalidate=3600",
    )
  })

  it(
    "supports ?pack=<slug> lookup omitting eligibleServerIds, hides draft/missing, and rejects invalid slugs",
    async () => {
    const env = makeApiEnv("pub-secret")

    const badSlug = await app.fetch(
      new Request("https://alook.ai/api/public/theme-packs?pack=../etc"),
      env,
    )
    expect(badSlug.status).toBe(400)
    expect(q.communityPartnerThemePack.getPartnerThemePackById).not.toHaveBeenCalled()

    q.communityPartnerThemePack.getPartnerThemePackById.mockResolvedValueOnce(
      makeRow({
        id: "partner-exclusive",
        status: "archived",
        eligibleServerIdsJson: '["srv_vip"]',
      }),
    )
    const okRes = await app.fetch(
      new Request("https://alook.ai/api/public/theme-packs?pack=partner-exclusive"),
      env,
    )
    expect(okRes.status).toBe(200)
    const okBody = (await okRes.json()) as { schemaVersion: number; packs: Array<Record<string, unknown>> }
    expect(okBody.packs).toHaveLength(1)
    expect(okBody.packs[0]?.id).toBe("partner-exclusive")
    expect(okBody.packs[0]).not.toHaveProperty("eligibleServerIds")
    expect(okBody.packs[0]).not.toHaveProperty("eligibleServerIdsJson")

    q.communityPartnerThemePack.getPartnerThemePackById.mockResolvedValueOnce(
      makeRow({ id: "partner-draft", status: "draft" }),
    )
    const draftRes = await app.fetch(
      new Request("https://alook.ai/api/public/theme-packs?pack=partner-draft"),
      env,
    )
    expect(draftRes.status).toBe(200)
    expect(await draftRes.json()).toEqual({ schemaVersion: 1, packs: [] })

    q.communityPartnerThemePack.getPartnerThemePackById.mockResolvedValueOnce(null)
    const missingRes = await app.fetch(
      new Request("https://alook.ai/api/public/theme-packs?pack=missing-pack"),
      env,
    )
    expect(missingRes.status).toBe(200)
    expect(await missingRes.json()).toEqual({ schemaVersion: 1, packs: [] })
  })

  it(
    "uses Cloudflare caches.default to skip D1 on cache hits, handles 304 hits, and degrades on cache errors",
    async () => {
    const store = new Map<string, Response>()
    const match = vi.fn(async (req: Request) => store.get(req.url)?.clone())
    const put = vi.fn(async (req: Request, res: Response) => {
      store.set(req.url, res)
    })
    ;(globalThis as { caches?: unknown }).caches = { default: { match, put } }

    q.communityPartnerThemePack.listCatalogPartnerThemePacks.mockResolvedValue([makeRow()])
    const env = makeApiEnv("pub-secret", {
      overrides: { BETTER_AUTH_URL: "https://alook.ai" },
    })
    const waitUntil = vi.fn((promise: Promise<unknown>) => promise)
    const execCtx = { waitUntil, passThroughOnException: () => undefined } as unknown as ExecutionContext

    // Cold request populates edge cache under versioned v2 key
    const first = await app.fetch(
      new Request("https://alook.ai/api/public/theme-packs"),
      env,
      execCtx,
    )
    expect(first.status).toBe(200)
    expect(q.communityPartnerThemePack.listCatalogPartnerThemePacks).toHaveBeenCalledTimes(1)
    expect(put).toHaveBeenCalledTimes(1)
    await Promise.all(waitUntil.mock.results.map((r) => r.value))
    expect([...store.keys()]).toEqual(["https://alook.ai/api/public/theme-packs?cache_v=v2"])

    // Warm hit skips D1 completely
    const second = await app.fetch(
      new Request("https://alook.ai/api/public/theme-packs"),
      env,
      execCtx,
    )
    expect(second.status).toBe(200)
    expect(q.communityPartnerThemePack.listCatalogPartnerThemePacks).toHaveBeenCalledTimes(1)
    const cachedEtag = second.headers.get("ETag")!

    // Warm hit + matching If-None-Match returns 304 with 0 D1 calls
    const third = await app.fetch(
      new Request("https://alook.ai/api/public/theme-packs", {
        headers: { "If-None-Match": cachedEtag },
      }),
      env,
      execCtx,
    )
    expect(third.status).toBe(304)
    expect(q.communityPartnerThemePack.listCatalogPartnerThemePacks).toHaveBeenCalledTimes(1)

    // Cache errors degrade gracefully to D1 without 500
    ;(globalThis as { caches?: unknown }).caches = {
      default: {
        match: vi.fn(async () => {
          throw new Error("cache match unavailable")
        }),
        put: vi.fn(async () => {
          throw new Error("cache put unavailable")
        }),
      },
    }
    const fallback = await app.fetch(
      new Request("https://alook.ai/api/public/theme-packs"),
      env,
    )
    expect(fallback.status).toBe(200)
    expect(q.communityPartnerThemePack.listCatalogPartnerThemePacks).toHaveBeenCalledTimes(2)
  })

  it("isolates staging vs prod caches.default keys, uses v2 keys, and bypasses unknown or misconfigured hosts", async () => {
    const store = new Map<string, Response>()
    const match = vi.fn(async (req: Request) => store.get(req.url)?.clone())
    const put = vi.fn(async (req: Request, res: Response) => {
      store.set(req.url, res)
    })
    ;(globalThis as { caches?: unknown }).caches = { default: { match, put } }

    const stagingEnv = makeApiEnv("pub-secret", {
      overrides: { BETTER_AUTH_URL: "https://staging.alook.ai" },
    })
    const prodEnv = makeApiEnv("pub-secret", {
      overrides: { BETTER_AUTH_URL: "https://alook.ai" },
    })
    const unconfiguredEnv = makeApiEnv("pub-secret")
    const waitUntil = vi.fn((promise: Promise<unknown>) => promise)
    const execCtx = { waitUntil, passThroughOnException: () => undefined } as unknown as ExecutionContext

    // Pre-populate a legacy v1 poisoned key; v2 key must ignore it completely
    store.set(
      "https://alook.ai/api/public/theme-packs",
      Response.json({ schemaVersion: 1, packs: [{ id: "poisoned-v1" }] }),
    )

    // Staging writes under staging.alook.ai v2 key
    q.communityPartnerThemePack.listCatalogPartnerThemePacks.mockResolvedValueOnce([
      makeRow({ id: "staging-pack", label: "Staging Pack" }),
    ])
    const stagingRes = await app.fetch(
      new Request("https://staging.alook.ai/api/public/theme-packs"),
      stagingEnv,
      execCtx,
    )
    expect(stagingRes.status).toBe(200)
    await Promise.all(waitUntil.mock.results.map((r) => r.value))

    // Prod must miss staging & legacy v1 keys and load prod D1 rows under alook.ai v2 key
    q.communityPartnerThemePack.listCatalogPartnerThemePacks.mockResolvedValueOnce([
      makeRow({ id: "prod-pack", label: "Prod Pack" }),
    ])
    const prodRes = await app.fetch(
      new Request("https://alook.ai/api/public/theme-packs"),
      prodEnv,
      execCtx,
    )
    expect(prodRes.status).toBe(200)
    expect(((await prodRes.json()) as { packs: Array<{ id: string }> }).packs.map((p) => p.id)).toEqual([
      "prod-pack",
    ])
    await Promise.all(waitUntil.mock.results.map((r) => r.value))

    // Single-pack query uses versioned v2 key with pack param
    q.communityPartnerThemePack.getPartnerThemePackById.mockResolvedValueOnce(
      makeRow({ id: "prod-pack", label: "Prod Pack" }),
    )
    const singleRes = await app.fetch(
      new Request("https://alook.ai/api/public/theme-packs?pack=prod-pack"),
      prodEnv,
      execCtx,
    )
    expect(singleRes.status).toBe(200)
    await Promise.all(waitUntil.mock.results.map((r) => r.value))

    expect([...store.keys()]).toEqual([
      "https://alook.ai/api/public/theme-packs",
      "https://staging.alook.ai/api/public/theme-packs?cache_v=v2",
      "https://alook.ai/api/public/theme-packs?cache_v=v2",
      "https://alook.ai/api/public/theme-packs?cache_v=v2&pack=prod-pack",
    ])

    // Unknown spoofed Host, staging-host + prod-env mismatch, and unconfigured env all skip caches.default
    match.mockClear()
    put.mockClear()
    q.communityPartnerThemePack.listCatalogPartnerThemePacks.mockResolvedValue([makeRow()])
    for (const [reqUrl, env] of [
      ["https://spoofed.invalid/api/public/theme-packs", prodEnv],
      ["https://staging.alook.ai/api/public/theme-packs", prodEnv],
      ["https://alook.ai/api/public/theme-packs", unconfiguredEnv],
    ] as const) {
      const res = await app.fetch(new Request(reqUrl), env, execCtx)
      expect(res.status).toBe(200)
    }
    expect(match).not.toHaveBeenCalled()
    expect(put).not.toHaveBeenCalled()
  })

  it("returns 500 when catalog D1 query fails", async () => {
    q.communityPartnerThemePack.listCatalogPartnerThemePacks.mockRejectedValueOnce(
      new Error("D1 unavailable"),
    )
    const res = await app.fetch(
      new Request("https://alook.ai/api/public/theme-packs"),
      makeApiEnv("pub-secret"),
    )
    expect(res.status).toBe(500)
  })

  it("serves raster R2 assets with magic-byte validation, sandbox CSP, immutable cache, and 304", async () => {
    const webpBytes = new Uint8Array([
      0x52, 0x49, 0x46, 0x46, 0x18, 0x00, 0x00, 0x00,
      0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20, 0x0a, 0x0b,
    ])
    const pngBytes = new Uint8Array([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
      0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52, 0x01, 0x02,
    ])
    const avifBytes = new Uint8Array([
      0x00, 0x00, 0x00, 0x1c, 0x66, 0x74, 0x79, 0x70,
      0x61, 0x76, 0x69, 0x66, 0x00, 0x00, 0x00, 0x00, 0x03, 0x04,
    ])
    const fakeSvgPayload = new TextEncoder().encode(
      "<svg xmlns='http://www.w3.org/2000/svg'><script>alert(1)</script></svg>",
    )
    const fakeR2 = makeFakeR2Bucket({
      "theme-packs/partner-berlin/0123456789abcdef.webp": {
        bytes: webpBytes,
        contentType: "image/svg+xml",
        etag: '"etag-webp"',
      },
      "theme-packs/partner-berlin/abcdef0123456789.png": {
        bytes: pngBytes,
        contentType: "image/png",
        etag: '"etag-png"',
      },
      "theme-packs/partner-berlin/fedcba9876543210.avif": {
        bytes: avifBytes,
        contentType: "application/octet-stream",
        etag: '"etag-avif"',
      },
      "theme-packs/partner-berlin/2222222222222222.webp": {
        bytes: fakeSvgPayload,
        contentType: "image/webp",
        etag: '"etag-svg-spoof"',
      },
    })
    const env = makeApiEnv("pub-secret", { overrides: { COMMUNITY_MEDIA: fakeR2.bucket } })

    const cases = [
      ["0123456789abcdef.webp", "image/webp", '"etag-webp"', webpBytes],
      ["abcdef0123456789.png", "image/png", '"etag-png"', pngBytes],
      ["fedcba9876543210.avif", "image/avif", '"etag-avif"', avifBytes],
    ] as const

    for (const [filename, expectedMime, expectedEtag, expectedBytes] of cases) {
      const res = await app.fetch(
        new Request(`https://alook.ai/api/public/theme-packs/assets/partner-berlin/${filename}`),
        env,
      )
      expect(res.status).toBe(200)
      expect(res.headers.get("Content-Type")).toBe(expectedMime)
      expect(res.headers.get("Cache-Control")).toBe("public, max-age=31536000, immutable")
      expect(res.headers.get("Content-Disposition")).toBe("inline")
      expect(res.headers.get("Content-Security-Policy")).toBe("sandbox; default-src 'none'")
      expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff")
      expect(res.headers.get("ETag")).toBe(expectedEtag)
      expect(new Uint8Array(await res.arrayBuffer())).toEqual(expectedBytes)
    }

    // SVG bytes masquerading as .webp fail closed with no-store
    const spoofed = await app.fetch(
      new Request("https://alook.ai/api/public/theme-packs/assets/partner-berlin/2222222222222222.webp"),
      env,
    )
    expect(spoofed.status).toBe(500)
    expect(spoofed.headers.get("Cache-Control")).toBe("no-store")

    // Conditional 304 via If-None-Match
    const res304 = await app.fetch(
      new Request("https://alook.ai/api/public/theme-packs/assets/partner-berlin/0123456789abcdef.webp", {
        headers: { "If-None-Match": '"etag-webp"' },
      }),
      env,
    )
    expect(res304.status).toBe(304)
    expect(res304.headers.get("Cache-Control")).toBe("public, max-age=31536000, immutable")
    expect(res304.headers.get("X-Content-Type-Options")).toBe("nosniff")

    // Missing asset returns 404
    const missing = await app.fetch(
      new Request("https://alook.ai/api/public/theme-packs/assets/partner-berlin/1111111111111111.webp"),
      env,
    )
    expect(missing.status).toBe(404)

    // Invalid paths (.svg, traversal, uppercase, short hash) return 400 with 0 R2 calls
    const beforeCalls = fakeR2.get.mock.calls.length
    const badPaths = [
      "/api/public/theme-packs/assets/partner-berlin/0123456789abcdef.svg",
      "/api/public/theme-packs/assets/partner-berlin/0123456789ABCDEF.webp",
      "/api/public/theme-packs/assets/partner-berlin/0123456789abcde.png",
      "/api/public/theme-packs/assets/BAD_PACK/0123456789abcdef.webp",
      "/api/public/theme-packs/assets/..%2Fsecret/0123456789abcdef.webp",
    ]
    for (const path of badPaths) {
      const res = await app.fetch(new Request(`https://alook.ai${path}`), env)
      expect(res.status, `expected 400 for ${path}`).toBe(400)
    }
    expect(fakeR2.get.mock.calls.length).toBe(beforeCalls)

    // R2 internal error returns 500
    const brokenR2 = {
      get: vi.fn(async () => {
        throw new Error("R2 down")
      }),
    } as unknown as R2Bucket
    const errRes = await app.fetch(
      new Request("https://alook.ai/api/public/theme-packs/assets/partner-berlin/0123456789abcdef.webp"),
      makeApiEnv("pub-secret", { overrides: { COMMUNITY_MEDIA: brokenR2 } }),
    )
    expect(errRes.status).toBe(500)
  })

  it("streams multi-chunk raster R2 bodies, forwards cancellation, and handles mid-peek stream errors", async () => {
    const chunk1 = new Uint8Array([
      0x52, 0x49, 0x46, 0x46, 0x20, 0x00, 0x00, 0x00,
      0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20,
    ])
    const chunk2 = new Uint8Array([0x0a, 0x0b, 0x0c, 0x0d])
    const expectedCombined = new Uint8Array([...chunk1, ...chunk2])

    const makeMultiChunkR2 = (onCancel?: (reason: unknown) => void) =>
      ({
        get: vi.fn(async () => {
          let emitted = 0
          const body = new ReadableStream<Uint8Array>({
            pull(controller) {
              if (emitted === 0) {
                emitted += 1
                controller.enqueue(chunk1)
              } else if (emitted === 1) {
                emitted += 1
                controller.enqueue(chunk2)
              } else {
                controller.close()
              }
            },
            cancel(reason) {
              onCancel?.(reason)
            },
          })
          return {
            body,
            httpEtag: '"etag-multi"',
            size: expectedCombined.byteLength,
            httpMetadata: { contentType: "image/webp" },
            writeHttpMetadata(headers: Headers) {
              headers.set("content-type", "image/webp")
            },
          }
        }),
      }) as unknown as R2Bucket

    // Multi-chunk stream delivers full body (peeked head + remaining chunks)
    const multiRes = await app.fetch(
      new Request("https://alook.ai/api/public/theme-packs/assets/partner-berlin/0123456789abcdef.webp"),
      makeApiEnv("pub-secret", { overrides: { COMMUNITY_MEDIA: makeMultiChunkR2() } }),
    )
    expect(multiRes.status).toBe(200)
    expect(new Uint8Array(await multiRes.arrayBuffer())).toEqual(expectedCombined)

    // Cancelling the response stream forwards cancellation to the underlying R2 reader
    const cancelSpy = vi.fn()
    const cancelRes = await app.fetch(
      new Request("https://alook.ai/api/public/theme-packs/assets/partner-berlin/0123456789abcdef.webp"),
      makeApiEnv("pub-secret", { overrides: { COMMUNITY_MEDIA: makeMultiChunkR2(cancelSpy) } }),
    )
    expect(cancelRes.status).toBe(200)
    await cancelRes.body?.cancel("client-abort")
    expect(cancelSpy).toHaveBeenCalledWith("client-abort")

    // Mid-peek read failure cancels underlying reader and returns 500
    const failingStreamR2 = {
      get: vi.fn(async () => ({
        body: new ReadableStream<Uint8Array>({
          pull() {
            return Promise.reject(new Error("stream read failed"))
          },
        }),
        httpEtag: '"etag-err"',
        size: 32,
        httpMetadata: { contentType: "image/webp" },
        writeHttpMetadata(headers: Headers) {
          headers.set("content-type", "image/webp")
        },
      })),
    } as unknown as R2Bucket
    const streamErrRes = await app.fetch(
      new Request("https://alook.ai/api/public/theme-packs/assets/partner-berlin/0123456789abcdef.webp"),
      makeApiEnv("pub-secret", { overrides: { COMMUNITY_MEDIA: failingStreamR2 } }),
    )
    expect(streamErrRes.status).toBe(500)
  })
})
