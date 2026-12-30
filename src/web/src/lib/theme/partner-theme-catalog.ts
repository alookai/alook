"use client"

import { useQuery } from "@tanstack/react-query"
import { SERVER_THEME_PACK_ID_RE } from "@alook/shared/server-theme"
import {
  parsePartnerThemeCatalogEntry,
  stripImmutableThemeTokens,
  type PartnerThemeCatalogEntry,
} from "@alook/shared/partner-theme-pack"
import {
  getDynamicPartnerThemePack,
  registerLoadedThemePack,
  registerPartnerThemePacks,
} from "./pack-registry-runtime"
import {
  evictPartnerThemeTokenCacheEntry,
  getPartnerThemeTokenCacheEpoch,
  writePartnerThemeTokenCache,
} from "./partner-theme-token-cache"
import { isThemePackId, type ThemePackSwatchSpec } from "./registry"

const PUBLIC_THEME_PACKS_ENDPOINT = "/api/public/theme-packs"
const CATALOG_STALE_TIME_MS = 5 * 60_000
const CATALOG_GC_TIME_MS = 30 * 60_000
const NEGATIVE_CACHE_TTL_MS = 60_000
const MAX_NEGATIVE_CACHE_ENTRIES = 64

const failedPartnerPackSlugs = new Map<string, number>()
const inFlightSlugs = new Map<string, Promise<PartnerThemeCatalogEntry | null>>()
const swrValidatedSlugs = new Map<string, { readonly ts: number; readonly epoch: number }>()
let inFlightCatalog: Promise<readonly PartnerThemeCatalogEntry[]> | null = null

function markPartnerThemePackNotFound(slug: string): void {
  if (failedPartnerPackSlugs.size >= MAX_NEGATIVE_CACHE_ENTRIES) {
    const oldest = failedPartnerPackSlugs.keys().next().value
    if (oldest !== undefined) failedPartnerPackSlugs.delete(oldest)
  }
  failedPartnerPackSlugs.set(slug, Date.now())
}

function isPartnerThemePackNegativelyCached(slug: string): boolean {
  const ts = failedPartnerPackSlugs.get(slug)
  if (ts === undefined) return false
  if (Date.now() - ts >= NEGATIVE_CACHE_TTL_MS) {
    failedPartnerPackSlugs.delete(slug)
    return false
  }
  return true
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function sanitizeIncomingEntry(raw: unknown): unknown {
  if (!isPlainRecord(raw) || !isPlainRecord(raw.config) || !isPlainRecord(raw.config.tokens)) {
    return raw
  }
  const lightRaw = raw.config.tokens.light
  const darkRaw = raw.config.tokens.dark
  if (!isPlainRecord(lightRaw) || !isPlainRecord(darkRaw)) return raw
  return {
    ...raw,
    config: {
      ...raw.config,
      tokens: {
        light: stripImmutableThemeTokens(lightRaw as Record<string, string>),
        dark: stripImmutableThemeTokens(darkRaw as Record<string, string>),
      },
    },
  }
}

function parseCatalogResponsePayload(payload: unknown): PartnerThemeCatalogEntry[] {
  if (!isPlainRecord(payload) || !Array.isArray(payload.packs)) return []
  const valid: PartnerThemeCatalogEntry[] = []
  for (const item of payload.packs) {
    const parsed = parsePartnerThemeCatalogEntry(sanitizeIncomingEntry(item))
    if (parsed.success) valid.push(parsed.data)
  }
  return valid
}

function markSwrValidated(slug: string): void {
  swrValidatedSlugs.set(slug, { ts: Date.now(), epoch: getPartnerThemeTokenCacheEpoch() })
}

function isSwrFresh(slug: string): boolean {
  const record = swrValidatedSlugs.get(slug)
  if (!record || record.epoch !== getPartnerThemeTokenCacheEpoch()) return false
  return Date.now() - record.ts < CATALOG_STALE_TIME_MS
}

export function ensurePartnerThemePackLoaded(
  slug: string,
): Promise<PartnerThemeCatalogEntry | null> {
  if (!SERVER_THEME_PACK_ID_RE.test(slug) || isThemePackId(slug)) {
    return Promise.resolve(null)
  }
  const existing = getDynamicPartnerThemePack(slug)
  if (existing) return Promise.resolve(existing)
  if (isPartnerThemePackNegativelyCached(slug)) return Promise.resolve(null)

  const inFlight = inFlightSlugs.get(slug)
  if (inFlight) return inFlight

  const url = `${PUBLIC_THEME_PACKS_ENDPOINT}?pack=${encodeURIComponent(slug)}`
  const promise = fetch(url, {
    method: "GET",
    headers: { Accept: "application/json" },
  })
    .then(async (response) => {
      if (!response.ok) {
        markPartnerThemePackNotFound(slug)
        return null
      }
      const payload = (await response.json()) as unknown
      const valid = parseCatalogResponsePayload(payload)
      const matched = valid.find((entry) => entry.id === slug) ?? null
      if (matched) {
        failedPartnerPackSlugs.delete(slug)
        markSwrValidated(slug)
        registerPartnerThemePacks([matched])
        writePartnerThemeTokenCache([matched])
        return matched
      }
      markPartnerThemePackNotFound(slug)
      return null
    })
    .catch(() => {
      markPartnerThemePackNotFound(slug)
      return null
    })
    .finally(() => {
      inFlightSlugs.delete(slug)
    })

  inFlightSlugs.set(slug, promise)
  return promise
}

export function revalidatePartnerThemePack(
  slug: string,
): Promise<PartnerThemeCatalogEntry | null> {
  if (!SERVER_THEME_PACK_ID_RE.test(slug) || isThemePackId(slug)) {
    return Promise.resolve(null)
  }
  const existing = getDynamicPartnerThemePack(slug)
  if (!existing || isSwrFresh(slug)) return Promise.resolve(existing)

  const inFlight = inFlightSlugs.get(slug)
  if (inFlight) return inFlight

  const url = `${PUBLIC_THEME_PACKS_ENDPOINT}?pack=${encodeURIComponent(slug)}`
  const promise = fetch(url, {
    method: "GET",
    headers: { Accept: "application/json" },
  })
    .then(async (response) => {
      if (!response.ok) return existing
      const payload = (await response.json()) as unknown
      const valid = parseCatalogResponsePayload(payload)
      const matched = valid.find((entry) => entry.id === slug) ?? null
      markSwrValidated(slug)
      if (!matched) {
        evictPartnerThemeTokenCacheEntry(slug)
        return null
      }
      const changed =
        matched.version !== existing.version
        || matched.updatedAt !== existing.updatedAt
        || matched.status !== existing.status
      registerPartnerThemePacks([matched])
      writePartnerThemeTokenCache([matched])
      if (changed) {
        const { createDynamicPartnerDecorations } = await import("./packs/dynamic-partner-decorations")
        registerLoadedThemePack(slug, {
          bodyClass: "",
          decorations: createDynamicPartnerDecorations(matched),
        })
      }
      return matched
    })
    .catch(() => existing)
    .finally(() => {
      inFlightSlugs.delete(slug)
    })

  inFlightSlugs.set(slug, promise)
  return promise
}

function fetchPartnerThemeCatalog(
  signal?: AbortSignal,
): Promise<readonly PartnerThemeCatalogEntry[]> {
  if (inFlightCatalog) return inFlightCatalog
  const promise = fetch(PUBLIC_THEME_PACKS_ENDPOINT, {
    method: "GET",
    headers: { Accept: "application/json" },
    ...(signal ? { signal } : {}),
  })
    .then(async (response) => {
      if (!response.ok) return []
      const payload = (await response.json()) as unknown
      const valid = parseCatalogResponsePayload(payload)
      if (valid.length > 0) {
        for (const entry of valid) markSwrValidated(entry.id)
        registerPartnerThemePacks(valid)
        writePartnerThemeTokenCache(valid)
      }
      return valid
    })
    .catch(() => [])
    .finally(() => {
      inFlightCatalog = null
    })
  inFlightCatalog = promise
  return promise
}

export function buildDynamicPartnerSwatch(
  swatchMode: PartnerThemeCatalogEntry["config"]["swatch"]["light"],
  isDark: boolean,
): ThemePackSwatchSpec {
  const borderAlpha = isDark ? "22%" : "18%"
  const mutedAlpha = isDark ? "24%" : "16%"
  const fg = swatchMode.foreground
  const pri = swatchMode.primary
  const activeMix = isDark ? "24%" : "16%"
  return {
    bg: swatchMode.background,
    border: `1px solid color-mix(in oklab, ${fg} ${borderAlpha}, transparent)`,
    barBg: swatchMode.sidebar,
    barBorder: `1px solid color-mix(in oklab, ${fg} 12%, transparent)`,
    barJustify: "start",
    dots: [
      { color: pri },
      { color: swatchMode.accent },
      { color: `color-mix(in oklab, ${fg} 28%, transparent)` },
    ],
    active: `color-mix(in oklab, ${pri} ${activeMix}, transparent)`,
    activeShadow: `inset 2px 0 0 ${pri}`,
    muted: `color-mix(in oklab, ${fg} ${mutedAlpha}, transparent)`,
    linePrimary: `color-mix(in oklab, ${fg} 82%, transparent)`,
    lineSecondary: `color-mix(in oklab, ${pri} 74%, transparent)`,
    cta: pri,
    ctaRadius: "3px",
  }
}

export function usePartnerThemeCatalog({
  enabled = true,
}: {
  enabled?: boolean
} = {}) {
  return useQuery({
    queryKey: ["public-partner-theme-packs"] as const,
    queryFn: ({ signal }) => fetchPartnerThemeCatalog(signal),
    enabled,
    staleTime: CATALOG_STALE_TIME_MS,
    gcTime: CATALOG_GC_TIME_MS,
    refetchOnWindowFocus: false,
    retry: false,
  })
}
