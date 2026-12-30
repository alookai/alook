import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { IMMUTABLE_THEME_TOKENS } from "@alook/shared/server-theme"
import type { PartnerThemeCatalogEntry } from "@alook/shared/partner-theme-pack"
import {
  getDynamicPartnerThemePack,
  listDynamicPartnerThemePacks,
} from "./pack-registry-runtime"
import {
  MAX_CACHED_PARTNER_THEME_PACKS,
  MAX_PARTNER_THEME_TOKEN_CACHE_BYTES,
  PARTNER_THEME_TOKEN_CACHE_KEY,
  clearPartnerThemeTokenCache,
  evictPartnerThemeTokenCacheEntry,
  getPartnerThemeTokenCacheBytes,
  getPartnerThemeTokenCacheEpoch,
  hydratePartnerThemeTokenCache,
  writePartnerThemeTokenCache,
} from "./partner-theme-token-cache"

function makePack(
  id: string,
  overrides: Partial<PartnerThemeCatalogEntry> = {},
): PartnerThemeCatalogEntry {
  return {
    id,
    label: `Pack ${id}`,
    description: "Partner theme pack",
    status: "active",
    sortOrder: 10,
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
    },
    ...overrides,
  }
}

describe("partner-theme-token-cache localStorage LRU", () => {
  const store = new Map<string, string>()

  beforeEach(() => {
    store.clear()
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
  })

  afterEach(() => {
    clearPartnerThemeTokenCache()
    vi.unstubAllGlobals()
  })

  it("writes, measures, hydrates synchronously, evicts single packs, and clears cleanly", () => {
    expect(getPartnerThemeTokenCacheBytes()).toBe(0)
    expect(hydratePartnerThemeTokenCache()).toEqual([])

    const p1 = makePack("tokyo-lab", { version: 1 })
    const p2 = makePack("zurich-lab", { version: 2 })
    writePartnerThemeTokenCache([])
    writePartnerThemeTokenCache([makePack("draft-pack", { status: "draft" })])
    expect(getPartnerThemeTokenCacheBytes()).toBe(0)

    writePartnerThemeTokenCache([p1, p2], 1000)
    expect(getPartnerThemeTokenCacheBytes()).toBeGreaterThan(0)

    // Hydrate into a cleared runtime store synchronously
    clearPartnerThemeTokenCache()
    writePartnerThemeTokenCache([p1, p2], 1000)
    const hydrated = hydratePartnerThemeTokenCache()
    expect(hydrated.map((e) => e.id).sort()).toEqual(["tokyo-lab", "zurich-lab"])
    expect(getDynamicPartnerThemePack("tokyo-lab")?.version).toBe(1)

    // Evict one pack cleanly from both runtime and storage
    evictPartnerThemeTokenCacheEntry("tokyo-lab")
    expect(getDynamicPartnerThemePack("tokyo-lab")).toBeNull()
    expect(getDynamicPartnerThemePack("zurich-lab")?.version).toBe(2)

    const epochBefore = getPartnerThemeTokenCacheEpoch()
    clearPartnerThemeTokenCache()
    expect(getPartnerThemeTokenCacheEpoch()).toBe(epochBefore + 1)
    expect(listDynamicPartnerThemePacks()).toEqual([])
    expect(getPartnerThemeTokenCacheBytes()).toBe(0)
  })

  it("enforces max 16 packs and 64 KiB UTF-8 LRU caps while stripping immutable tokens", () => {
    // Write 18 distinct packs with ascending accessedAt -> oldest 2 evicted
    for (let i = 0; i < MAX_CACHED_PARTNER_THEME_PACKS + 2; i += 1) {
      writePartnerThemeTokenCache([makePack(`lru-pack-${i}`)], 1000 + i)
    }
    const hydrated = hydratePartnerThemeTokenCache()
    expect(hydrated).toHaveLength(MAX_CACHED_PARTNER_THEME_PACKS)
    expect(hydrated.some((e) => e.id === "lru-pack-0")).toBe(false)
    expect(hydrated.some((e) => e.id === "lru-pack-1")).toBe(false)
    expect(hydrated.some((e) => e.id === "lru-pack-17")).toBe(true)

    // Strip all 9 immutable tokens on read/write
    clearPartnerThemeTokenCache()
    const poisoned = makePack("strip-pack")
    const lightWithImmutable: Record<string, string> = { ...poisoned.config.tokens.light }
    for (const token of IMMUTABLE_THEME_TOKENS) lightWithImmutable[token] = "#00ff00"
    writePartnerThemeTokenCache([
      {
        ...poisoned,
        config: {
          ...poisoned.config,
          tokens: { light: lightWithImmutable, dark: poisoned.config.tokens.dark },
        },
      },
    ])
    const cleaned = hydratePartnerThemeTokenCache()[0]!
    for (const token of IMMUTABLE_THEME_TOKENS) {
      expect((cleaned.config.tokens.light as Record<string, unknown>)[token]).toBeUndefined()
    }

    // Enforce 64 KiB byte cap by writing large descriptions (200 chars + many tokens)
    clearPartnerThemeTokenCache()
    const heavyTokens: Record<string, string> = {
      "--background": "#faf8f5",
      "--foreground": "#17161a",
      "--primary": "#b83227",
      "--primary-foreground": "#ffffff",
      "--secondary": "#ede8df",
      "--secondary-foreground": "#17161a",
      "--muted": "#ede8df",
      "--muted-foreground": "#595560",
      "--accent": "#f3e6e2",
      "--accent-foreground": "#17161a",
      "--card": "#ffffff",
      "--card-foreground": "#17161a",
      "--popover": "#ffffff",
      "--popover-foreground": "#17161a",
      "--border": "#ddd6cb",
      "--input": "#ddd6cb",
      "--ring": "#b83227",
      "--link": "#a62b21",
      "--sidebar": "#f3efe7",
      "--sidebar-foreground": "#17161a",
      "--sidebar-primary": "#b83227",
      "--sidebar-primary-foreground": "#ffffff",
      "--sidebar-accent": "#ebe3d7",
      "--sidebar-accent-foreground": "#17161a",
      "--sidebar-border": "#ddd6cb",
      "--surface-base": "#f3efe7",
      "--surface-raised": "#ffffff",
      "--surface-recessed": "#ebe6dc",
      "--surface-hover": "#ebe3d7",
      "--surface-selected": "#f2dfda",
    }
    for (let i = 0; i < 40; i += 1) {
      writePartnerThemeTokenCache(
        [
          makePack(`heavy-${i}`, {
            description: "x".repeat(200),
            config: {
              ...makePack(`heavy-${i}`).config,
              tokens: { light: heavyTokens, dark: heavyTokens },
            },
          }),
        ],
        2000 + i,
      )
    }
    expect(getPartnerThemeTokenCacheBytes()).toBeLessThanOrEqual(
      MAX_PARTNER_THEME_TOKEN_CACHE_BYTES,
    )
  })

  it("discards corrupt, oversized, schema-mismatched, and malformed payloads fail-closed", () => {
    const badPayloads = [
      "{not-json",
      "null",
      JSON.stringify({ v: 2, entries: [] }),
      JSON.stringify({ v: 1, entries: "not-array" }),
      JSON.stringify({ v: 1, entries: [{ entry: null, accessedAt: 1 }] }),
      JSON.stringify({ v: 1, entries: [{ entry: makePack("a"), accessedAt: "bad" }] }),
      JSON.stringify({ v: 1, entries: [{ entry: makePack("a", { status: "draft" }), accessedAt: 1 }] }),
      JSON.stringify({
        v: 1,
        entries: [
          { entry: makePack("dup"), accessedAt: 1 },
          { entry: makePack("dup"), accessedAt: 2 },
        ],
      }),
      JSON.stringify({ v: 1, entries: [{ entry: { id: "bad", config: { tokens: { light: null } } }, accessedAt: 1 }] }),
      "a".repeat(MAX_PARTNER_THEME_TOKEN_CACHE_BYTES + 10),
    ]
    for (const payload of badPayloads) {
      store.set(PARTNER_THEME_TOKEN_CACHE_KEY, payload)
      expect(hydratePartnerThemeTokenCache()).toEqual([])
      expect(store.has(PARTNER_THEME_TOKEN_CACHE_KEY)).toBe(false)
    }

    // Evicting the sole cached pack removes the storage key cleanly
    writePartnerThemeTokenCache([makePack("solo-pack")])
    expect(store.has(PARTNER_THEME_TOKEN_CACHE_KEY)).toBe(true)
    evictPartnerThemeTokenCacheEntry("solo-pack")
    expect(store.has(PARTNER_THEME_TOKEN_CACHE_KEY)).toBe(false)

    // Invalid entry passed to writePartnerThemeTokenCache is ignored
    writePartnerThemeTokenCache([{ ...makePack("bad-id"), id: "BAD ID" }])
    expect(getPartnerThemeTokenCacheBytes()).toBe(0)
  })

  it("degrades silently when localStorage throws QuotaExceededError or is unavailable", () => {
    vi.stubGlobal("window", {
      localStorage: {
        getItem: () => {
          throw new Error("SecurityError")
        },
        setItem: () => {
          throw new DOMException("Quota exceeded", "QuotaExceededError")
        },
        removeItem: () => {
          throw new Error("SecurityError")
        },
      },
    })
    expect(hydratePartnerThemeTokenCache()).toEqual([])
    expect(getPartnerThemeTokenCacheBytes()).toBe(0)
    expect(() => writePartnerThemeTokenCache([makePack("quota-pack")])).not.toThrow()
    expect(() => evictPartnerThemeTokenCacheEntry("quota-pack")).not.toThrow()
    expect(() => clearPartnerThemeTokenCache()).not.toThrow()

    // Window getter throwing (restricted iframe)
    vi.stubGlobal("window", undefined)
    expect(hydratePartnerThemeTokenCache()).toEqual([])
    expect(getPartnerThemeTokenCacheBytes()).toBe(0)
    expect(() => writePartnerThemeTokenCache([makePack("ssr-pack")])).not.toThrow()
    expect(() => evictPartnerThemeTokenCacheEntry("ssr-pack")).not.toThrow()
    expect(() => clearPartnerThemeTokenCache()).not.toThrow()
  })
})
