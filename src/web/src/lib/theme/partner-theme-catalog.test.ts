import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { IMMUTABLE_THEME_TOKENS } from "@alook/shared/server-theme"
import type { PartnerThemeCatalogEntry } from "@alook/shared/partner-theme-pack"
import {
  ensurePartnerThemePackLoaded,
  revalidatePartnerThemePack,
} from "./partner-theme-catalog"
import {
  getDynamicPartnerThemePack,
  getLoadedThemePackDecorations,
  registerPartnerThemePacks,
} from "./pack-registry-runtime"
import {
  clearPartnerThemeTokenCache,
  getPartnerThemeTokenCacheBytes,
  hydratePartnerThemeTokenCache,
  writePartnerThemeTokenCache,
} from "./partner-theme-token-cache"
import { ensureThemePackLoaded } from "./theme-styles"

function makeCatalogEntry(
  id: string,
  overrides?: Partial<PartnerThemeCatalogEntry>,
): PartnerThemeCatalogEntry {
  return {
    id,
    label: "Acme Lab",
    description: "Partner theme for Acme Lab.",
    status: "active",
    sortOrder: 40,
    schemaVersion: 1,
    version: 1,
    updatedAt: "2026-12-30T00:00:00.000Z",
    config: {
      schemaVersion: 1,
      tokens: {
        light: {
          "--background": "#faf8f5",
          "--foreground": "#17161a",
          "--primary": "#b83227",
          "--primary-foreground": "#ffffff",
        },
        dark: {
          "--background": "#111115",
          "--foreground": "#f4f1ec",
          "--primary": "#ff6b57",
          "--primary-foreground": "#111115",
        },
      },
      swatch: {
        light: {
          background: "#faf8f5",
          sidebar: "#f3efe7",
          primary: "#b83227",
          accent: "#3b82f6",
          foreground: "#17161a",
        },
        dark: {
          background: "#111115",
          sidebar: "#0d0d11",
          primary: "#ff6b57",
          accent: "#60a5fa",
          foreground: "#f4f1ec",
        },
      },
      decoration: {
        sidebar: { type: "none" },
        conversation: {
          type: "diagonal-spectrum",
          angleDeg: 135,
          stopsLight: ["#b83227", "#3b82f6"],
          stopsDark: ["#ff6b57", "#60a5fa"],
          opacityLight: 0.2,
          opacityDark: 0.25,
          bandWidthPx: 96,
          anchor: "bottom-right",
        },
        invite: {
          type: "r2-image",
          assetKeyLight: `${id}/0123456789abcdef.webp`,
          assetKeyDark: `${id}/fedcba9876543210.avif`,
          anchor: "top-right",
          maxWidthPx: 200,
          opacityLight: 0.2,
          opacityDark: 0.24,
        },
      },
    },
    ...overrides,
  }
}

describe("partner-theme-catalog runtime fetcher", () => {
  const fetchMock = vi.fn<typeof fetch>()

  beforeEach(() => {
    vi.useFakeTimers()
    fetchMock.mockReset()
    vi.stubGlobal("fetch", fetchMock)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  it("performs zero fetches for built-in pack IDs and invalid slugs, while loading migrated partner packs dynamically", async () => {
    expect(await ensurePartnerThemePackLoaded("technostalgia")).toBeNull()
    expect(await ensurePartnerThemePackLoaded("studio")).toBeNull()
    expect(await ensurePartnerThemePackLoaded("festive-lights")).toBeNull()
    expect(await ensurePartnerThemePackLoaded("../evil")).toBeNull()
    expect(await ensurePartnerThemePackLoaded("UPPERCASE")).toBeNull()
    expect(await ensurePartnerThemePackLoaded("")).toBeNull()
    expect(fetchMock).not.toHaveBeenCalled()

    const berlinEntry = makeCatalogEntry("ai-agents-berlin", { label: "AI Agents Berlin" })
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ packs: [berlinEntry] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    )
    const loaded = await ensurePartnerThemePackLoaded("ai-agents-berlin")
    expect(loaded?.id).toBe("ai-agents-berlin")
    expect(loaded?.label).toBe("AI Agents Berlin")
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/public/theme-packs?pack=ai-agents-berlin",
      { method: "GET", headers: { Accept: "application/json" } },
    )
  })

  it("deduplicates concurrent single-flight fetches and serves subsequent hits from store", async () => {
    const entry = makeCatalogEntry("single-flight-pack")
    let resolveFetch!: (res: Response) => void
    fetchMock.mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          resolveFetch = resolve
        }),
    )

    const p1 = ensurePartnerThemePackLoaded("single-flight-pack")
    const p2 = ensurePartnerThemePackLoaded("single-flight-pack")
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/public/theme-packs?pack=single-flight-pack",
      { method: "GET", headers: { Accept: "application/json" } },
    )

    resolveFetch(
      new Response(JSON.stringify({ packs: [entry] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    )

    const [r1, r2] = await Promise.all([p1, p2])
    expect(r1?.id).toBe("single-flight-pack")
    expect(r2).toEqual(r1)
    expect(getDynamicPartnerThemePack("single-flight-pack")?.label).toBe("Acme Lab")

    const r3 = await ensurePartnerThemePackLoaded("single-flight-pack")
    expect(r3).toEqual(r1)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it("negatively caches 404/network misses for 60s and retries after TTL expires", async () => {
    fetchMock.mockResolvedValueOnce(new Response("Not found", { status: 404 }))
    expect(await ensurePartnerThemePackLoaded("missing-pack")).toBeNull()
    expect(fetchMock).toHaveBeenCalledTimes(1)

    // Still negatively cached inside TTL
    expect(await ensurePartnerThemePackLoaded("missing-pack")).toBeNull()
    expect(fetchMock).toHaveBeenCalledTimes(1)

    // Advance past 60s TTL -> retries and succeeds
    vi.advanceTimersByTime(60_001)
    const entry = makeCatalogEntry("missing-pack")
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ packs: [entry] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    )
    const loaded = await ensurePartnerThemePackLoaded("missing-pack")
    expect(loaded?.id).toBe("missing-pack")
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it("handles network rejections and evicts oldest negative-cache entry past 64 slugs", async () => {
    fetchMock.mockRejectedValue(new Error("offline"))
    for (let i = 0; i < 65; i += 1) {
      expect(await ensurePartnerThemePackLoaded(`miss-cap-${i}`)).toBeNull()
    }
    expect(fetchMock).toHaveBeenCalledTimes(65)

    // Entry 0 was evicted when entry 64 was inserted, so it retries immediately
    expect(await ensurePartnerThemePackLoaded("miss-cap-0")).toBeNull()
    expect(fetchMock).toHaveBeenCalledTimes(66)
  })

  it("strips all 9 IMMUTABLE_THEME_TOKENS from server responses while preserving safe tokens", async () => {
    const poisoned = makeCatalogEntry("strip-immutable-pack")
    const lightWithImmutable: Record<string, string> = {
      ...poisoned.config.tokens.light,
    }
    for (const token of IMMUTABLE_THEME_TOKENS) {
      lightWithImmutable[token] = "#00ff00"
    }
    const payload = {
      packs: [
        {
          ...poisoned,
          config: {
            ...poisoned.config,
            tokens: {
              light: lightWithImmutable,
              dark: poisoned.config.tokens.dark,
            },
          },
        },
      ],
    }
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify(payload), { status: 200 }),
    )

    const loaded = await ensurePartnerThemePackLoaded("strip-immutable-pack")
    expect(loaded).not.toBeNull()
    for (const token of IMMUTABLE_THEME_TOKENS) {
      expect(
        (loaded!.config.tokens.light as Record<string, unknown>)[token],
      ).toBeUndefined()
    }
    expect(loaded!.config.tokens.light["--primary"]).toBe("#b83227")
  })

  it("rejects malformed payloads, CSS injection, and SVG/external r2-image keys", async () => {
    const cases: Array<{ slug: string; body: unknown }> = [
      { slug: "bad-payload", body: { notPacks: true } },
      { slug: "bad-non-object-pack", body: { packs: [null, { id: "bad-non-object-pack", config: null }] } },
      {
        slug: "bad-non-object-tokens",
        body: {
          packs: [
            {
              ...makeCatalogEntry("bad-non-object-tokens"),
              config: {
                ...makeCatalogEntry("bad-non-object-tokens").config,
                tokens: { light: null, dark: {} },
              },
            },
          ],
        },
      },
      { slug: "bad-slug-mismatch", body: { packs: [makeCatalogEntry("other-slug")] } },
      {
        slug: "bad-css-url",
        body: {
          packs: [
            {
              ...makeCatalogEntry("bad-css-url"),
              config: {
                ...makeCatalogEntry("bad-css-url").config,
                tokens: {
                  light: { "--background": "url(https://evil.example/x.png)" },
                  dark: { "--background": "#111115" },
                },
              },
            },
          ],
        },
      },
      {
        slug: "bad-swatch",
        body: {
          packs: [
            {
              ...makeCatalogEntry("bad-swatch"),
              config: {
                ...makeCatalogEntry("bad-swatch").config,
                swatch: {
                  light: {
                    background: "not-hex",
                    sidebar: "#f3efe7",
                    primary: "#b83227",
                    accent: "#3b82f6",
                    foreground: "#17161a",
                  },
                  dark: makeCatalogEntry("bad-swatch").config.swatch.dark,
                },
              },
            },
          ],
        },
      },
      {
        slug: "bad-svg-asset",
        body: {
          packs: [
            {
              ...makeCatalogEntry("bad-svg-asset"),
              config: {
                ...makeCatalogEntry("bad-svg-asset").config,
                decoration: {
                  conversation: {
                    type: "r2-image",
                    assetKeyLight: "bad-svg-asset/0123456789abcdef.svg",
                    assetKeyDark: "bad-svg-asset/0123456789abcdef.png",
                    anchor: "bottom-right",
                    maxWidthPx: 180,
                    opacityLight: 0.2,
                    opacityDark: 0.2,
                  },
                },
              },
            },
          ],
        },
      },
      {
        slug: "bad-spectrum-bounds",
        body: {
          packs: [
            {
              ...makeCatalogEntry("bad-spectrum-bounds"),
              config: {
                ...makeCatalogEntry("bad-spectrum-bounds").config,
                decoration: {
                  conversation: {
                    type: "diagonal-spectrum",
                    angleDeg: 360,
                    stopsLight: ["#b83227", "#3b82f6"],
                    stopsDark: ["#ff6b57", "#60a5fa"],
                    opacityLight: 0.2,
                    opacityDark: 0.2,
                  },
                },
              },
            },
          ],
        },
      },
      {
        slug: "bad-spectrum-band",
        body: {
          packs: [
            {
              ...makeCatalogEntry("bad-spectrum-band"),
              config: {
                ...makeCatalogEntry("bad-spectrum-band").config,
                decoration: {
                  conversation: {
                    type: "diagonal-spectrum",
                    angleDeg: 45,
                    stopsLight: ["#b83227", "#3b82f6"],
                    stopsDark: ["#ff6b57", "#60a5fa"],
                    opacityLight: 0.2,
                    opacityDark: 0.2,
                    bandWidthPx: 999,
                  },
                },
              },
            },
          ],
        },
      },
      {
        slug: "bad-spectrum-anchor",
        body: {
          packs: [
            {
              ...makeCatalogEntry("bad-spectrum-anchor"),
              config: {
                ...makeCatalogEntry("bad-spectrum-anchor").config,
                decoration: {
                  conversation: {
                    type: "diagonal-spectrum",
                    angleDeg: 45,
                    stopsLight: ["#b83227", "#3b82f6"],
                    stopsDark: ["#ff6b57", "#60a5fa"],
                    opacityLight: 0.2,
                    opacityDark: 0.2,
                    anchor: "center",
                  },
                },
              },
            },
          ],
        },
      },
      {
        slug: "bad-deco-type",
        body: {
          packs: [
            {
              ...makeCatalogEntry("bad-deco-type"),
              config: {
                ...makeCatalogEntry("bad-deco-type").config,
                decoration: {
                  conversation: { type: "raw-svg" },
                },
              },
            },
          ],
        },
      },
    ]

    for (const testCase of cases) {
      fetchMock.mockResolvedValueOnce(
        new Response(JSON.stringify(testCase.body), { status: 200 }),
      )
      expect(await ensurePartnerThemePackLoaded(testCase.slug)).toBeNull()
    }
  })

  it("updates registered pack entries only when version, updatedAt, or status changes", () => {
    const v1 = makeCatalogEntry("store-update-pack", { version: 1 })
    registerPartnerThemePacks([v1])
    expect(getDynamicPartnerThemePack("store-update-pack")?.version).toBe(1)
    expect(getDynamicPartnerThemePack(null)).toBeNull()

    registerPartnerThemePacks([v1])
    const v2 = makeCatalogEntry("store-update-pack", { version: 2, label: "Acme Lab v2" })
    registerPartnerThemePacks([v2])
    expect(getDynamicPartnerThemePack("store-update-pack")?.label).toBe("Acme Lab v2")
  })

  it("revalidates cached partner packs in background SWR, updates decorations on version bump, and evicts removed packs", async () => {
    const store = new Map<string, string>()
    vi.stubGlobal("window", {
      localStorage: {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => {
          store.set(key, value)
        },
        removeItem: (key: string) => {
          store.delete(key)
        },
      },
    })
    clearPartnerThemeTokenCache()

    // Built-in / invalid / uncached slugs skip SWR fetch cleanly
    expect(await revalidatePartnerThemePack("technostalgia")).toBeNull()
    expect(await revalidatePartnerThemePack("../bad")).toBeNull()
    expect(await revalidatePartnerThemePack("uncached-pack")).toBeNull()
    expect(fetchMock).not.toHaveBeenCalled()

    // Seed v1 into localStorage LRU and hydrate synchronously
    const v1 = makeCatalogEntry("swr-pack", { version: 1, label: "SWR v1" })
    writePartnerThemeTokenCache([v1])
    expect(getPartnerThemeTokenCacheBytes()).toBeGreaterThan(0)
    expect(hydratePartnerThemeTokenCache().map((e) => e.id)).toEqual(["swr-pack"])

    // Offline / non-OK response keeps cached v1 intact and deduplicates concurrent SWR calls
    let resolveSlow!: (res: Response) => void
    fetchMock.mockImplementationOnce(
      () => new Promise<Response>((resolve) => { resolveSlow = resolve }),
    )
    const pSlow1 = revalidatePartnerThemePack("swr-pack")
    const pSlow2 = revalidatePartnerThemePack("swr-pack")
    expect(pSlow1).toBe(pSlow2)
    resolveSlow(new Response("err", { status: 503 }))
    expect((await pSlow1)?.version).toBe(1)

    fetchMock.mockRejectedValueOnce(new Error("offline"))
    expect((await revalidatePartnerThemePack("swr-pack"))?.version).toBe(1)

    // ensureThemePackLoaded on pre-hydrated pack attaches v1 decorations immediately and triggers SWR -> v2
    const v2 = makeCatalogEntry("swr-pack", {
      version: 2,
      label: "SWR v2",
      updatedAt: "2026-12-30T01:00:00.000Z",
    })
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ packs: [v2] }), { status: 200 }),
    )
    const bundle = await ensureThemePackLoaded("swr-pack")
    expect(bundle).not.toBeNull()
    await vi.waitFor(() => {
      expect(getDynamicPartnerThemePack("swr-pack")?.version).toBe(2)
    })
    expect(getLoadedThemePackDecorations("swr-pack")).not.toBeNull()

    // Within 5m SWR TTL, repeated revalidation skips network fetch
    const callsAfterV2 = fetchMock.mock.calls.length
    expect((await revalidatePartnerThemePack("swr-pack"))?.version).toBe(2)
    expect(fetchMock.mock.calls.length).toBe(callsAfterV2)

    // After 5m TTL, empty server response evicts deleted/draft pack from runtime and localStorage
    vi.advanceTimersByTime(5 * 60_000 + 1)
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ packs: [] }), { status: 200 }),
    )
    expect(await revalidatePartnerThemePack("swr-pack")).toBeNull()
    expect(getDynamicPartnerThemePack("swr-pack")).toBeNull()
    expect(getPartnerThemeTokenCacheBytes()).toBe(0)

    clearPartnerThemeTokenCache()
  })
})
