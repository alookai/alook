"use client"

import { useQuery } from "@tanstack/react-query"
import {
  IMMUTABLE_THEME_TOKENS,
  SERVER_THEME_PACK_ID_RE,
} from "@alook/shared/server-theme"
import type {
  PartnerThemeCatalogEntry,
  PartnerThemeDecoration,
  PartnerThemeDecorationAnchor,
  PartnerThemePackConfigV1,
  PartnerThemePackStatus,
  PartnerThemeTokenMap,
} from "@alook/shared/partner-theme-pack"
import {
  getDynamicPartnerThemePack,
  registerPartnerThemePacks,
} from "./pack-registry-runtime"
import { isThemePackId, type ThemePackSwatchSpec } from "./registry"

const PUBLIC_THEME_PACKS_ENDPOINT = "/api/public/theme-packs"
const CATALOG_STALE_TIME_MS = 5 * 60_000
const CATALOG_GC_TIME_MS = 30 * 60_000
const NEGATIVE_CACHE_TTL_MS = 60_000
const MAX_NEGATIVE_CACHE_ENTRIES = 64
const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/
const R2_RASTER_ASSET_KEY_RE =
  /^[a-z0-9][a-z0-9_-]{0,63}\/[a-f0-9]{16}\.(?:webp|png|avif)$/
const FORBIDDEN_CSS_RE = new RegExp(
  [
    String.raw`[\u0000-\u001f\u007f;{}@\\<>"']`,
    String.raw`\/\*|\*\/`,
    String.raw`\b(?:url|expression|var)\s*\(`,
    String.raw`\b(?:javascript|data)\s*:`,
    String.raw`-moz-binding|behavior\s*:`,
  ].join("|"),
  "i",
)
const IMMUTABLE_TOKEN_SET: ReadonlySet<string> = new Set(IMMUTABLE_THEME_TOKENS)
const VALID_STATUSES: ReadonlySet<string> = new Set(["draft", "active", "archived"])
const VALID_ANCHORS: ReadonlySet<string> = new Set([
  "top-right",
  "bottom-right",
  "bottom-left",
])

const failedPartnerPackSlugs = new Map<string, number>()
const inFlightSlugs = new Map<string, Promise<PartnerThemeCatalogEntry | null>>()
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

function isHexColor(value: unknown): value is string {
  return typeof value === "string" && HEX_COLOR_RE.test(value)
}

function parseTokenMapClient(raw: unknown): PartnerThemeTokenMap | null {
  if (!isPlainRecord(raw)) return null
  const out: Record<string, string> = {}
  let count = 0
  for (const [key, value] of Object.entries(raw)) {
    if (!key.startsWith("--") || IMMUTABLE_TOKEN_SET.has(key)) continue
    if (typeof value !== "string") return null
    const trimmed = value.trim()
    if (!trimmed || trimmed.length > 128 || FORBIDDEN_CSS_RE.test(trimmed)) return null
    out[key] = trimmed
    count += 1
  }
  return count > 0 ? (out as PartnerThemeTokenMap) : null
}

function parseSwatchModeClient(raw: unknown) {
  if (!isPlainRecord(raw)) return null
  const { background, sidebar, primary, accent, foreground } = raw
  if (
    !isHexColor(background)
    || !isHexColor(sidebar)
    || !isHexColor(primary)
    || !isHexColor(accent)
    || !isHexColor(foreground)
  ) {
    return null
  }
  return { background, sidebar, primary, accent, foreground }
}

function isValidOpacity(value: unknown): value is number {
  return typeof value === "number" && value >= 0 && value <= 0.35
}

function isValidStops(value: unknown): value is string[] {
  return (
    Array.isArray(value)
    && value.length >= 2
    && value.length <= 6
    && value.every(isHexColor)
  )
}

function parseDecorationClient(raw: unknown): PartnerThemeDecoration | null {
  if (!isPlainRecord(raw) || typeof raw.type !== "string") return null
  if (raw.type === "none") return { type: "none" }
  if (raw.type === "diagonal-spectrum") {
    const {
      angleDeg,
      stopsLight,
      stopsDark,
      opacityLight,
      opacityDark,
      bandWidthPx,
      anchor,
    } = raw
    if (
      typeof angleDeg !== "number"
      || !Number.isInteger(angleDeg)
      || angleDeg < -180
      || angleDeg > 180
      || !isValidStops(stopsLight)
      || !isValidStops(stopsDark)
      || !isValidOpacity(opacityLight)
      || !isValidOpacity(opacityDark)
    ) {
      return null
    }
    if (
      bandWidthPx !== undefined
      && (typeof bandWidthPx !== "number"
        || !Number.isInteger(bandWidthPx)
        || bandWidthPx < 24
        || bandWidthPx > 140)
    ) {
      return null
    }
    if (anchor !== undefined && (typeof anchor !== "string" || !VALID_ANCHORS.has(anchor))) {
      return null
    }
    return {
      type: "diagonal-spectrum",
      angleDeg,
      stopsLight,
      stopsDark,
      opacityLight,
      opacityDark,
      ...(bandWidthPx !== undefined ? { bandWidthPx } : {}),
      ...(anchor !== undefined ? { anchor: anchor as PartnerThemeDecorationAnchor } : {}),
    }
  }
  if (raw.type === "r2-image") {
    const { assetKeyLight, assetKeyDark, anchor, maxWidthPx, opacityLight, opacityDark } = raw
    if (
      typeof assetKeyLight !== "string"
      || !R2_RASTER_ASSET_KEY_RE.test(assetKeyLight)
      || typeof assetKeyDark !== "string"
      || !R2_RASTER_ASSET_KEY_RE.test(assetKeyDark)
      || typeof anchor !== "string"
      || !VALID_ANCHORS.has(anchor)
      || typeof maxWidthPx !== "number"
      || !Number.isInteger(maxWidthPx)
      || maxWidthPx < 64
      || maxWidthPx > 280
      || !isValidOpacity(opacityLight)
      || !isValidOpacity(opacityDark)
    ) {
      return null
    }
    return {
      type: "r2-image",
      assetKeyLight,
      assetKeyDark,
      anchor: anchor as PartnerThemeDecorationAnchor,
      maxWidthPx,
      opacityLight,
      opacityDark,
    }
  }
  return null
}

function parsePartnerThemeCatalogEntryClient(
  raw: unknown,
): PartnerThemeCatalogEntry | null {
  if (!isPlainRecord(raw)) return null
  if (
    typeof raw.id !== "string"
    || !SERVER_THEME_PACK_ID_RE.test(raw.id)
    || typeof raw.label !== "string"
    || raw.label.trim().length === 0
    || raw.label.length > 64
    || typeof raw.description !== "string"
    || raw.description.length > 200
    || typeof raw.status !== "string"
    || !VALID_STATUSES.has(raw.status)
    || typeof raw.sortOrder !== "number"
    || !Number.isInteger(raw.sortOrder)
    || raw.schemaVersion !== 1
    || typeof raw.version !== "number"
    || !Number.isInteger(raw.version)
    || raw.version < 1
    || typeof raw.updatedAt !== "string"
    || raw.updatedAt.length === 0
    || !isPlainRecord(raw.config)
  ) {
    return null
  }

  const rawConfig = raw.config
  if (
    rawConfig.schemaVersion !== 1
    || !isPlainRecord(rawConfig.tokens)
    || !isPlainRecord(rawConfig.swatch)
  ) {
    return null
  }

  const lightTokens = parseTokenMapClient(rawConfig.tokens.light)
  const darkTokens = parseTokenMapClient(rawConfig.tokens.dark)
  const lightSwatch = parseSwatchModeClient(rawConfig.swatch.light)
  const darkSwatch = parseSwatchModeClient(rawConfig.swatch.dark)
  if (!lightTokens || !darkTokens || !lightSwatch || !darkSwatch) return null

  let decoration: PartnerThemePackConfigV1["decoration"]
  if (rawConfig.decoration !== undefined) {
    if (!isPlainRecord(rawConfig.decoration)) return null
    const parsedSlots: NonNullable<PartnerThemePackConfigV1["decoration"]> = {}
    for (const slot of ["sidebar", "conversation", "invite"] as const) {
      if (rawConfig.decoration[slot] !== undefined) {
        const parsedSlot = parseDecorationClient(rawConfig.decoration[slot])
        if (!parsedSlot) return null
        parsedSlots[slot] = parsedSlot
      }
    }
    decoration = parsedSlots
  }

  return {
    id: raw.id,
    label: raw.label.trim(),
    description: raw.description,
    status: raw.status as PartnerThemePackStatus,
    sortOrder: raw.sortOrder,
    schemaVersion: 1,
    config: {
      schemaVersion: 1,
      tokens: { light: lightTokens, dark: darkTokens },
      swatch: { light: lightSwatch, dark: darkSwatch },
      ...(decoration ? { decoration } : {}),
    },
    version: raw.version,
    updatedAt: raw.updatedAt,
  }
}

function parseCatalogResponsePayload(payload: unknown): PartnerThemeCatalogEntry[] {
  if (!isPlainRecord(payload) || !Array.isArray(payload.packs)) return []
  const valid: PartnerThemeCatalogEntry[] = []
  for (const item of payload.packs) {
    const parsed = parsePartnerThemeCatalogEntryClient(item)
    if (parsed) valid.push(parsed)
  }
  return valid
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
        registerPartnerThemePacks([matched])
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
      if (valid.length > 0) registerPartnerThemePacks(valid)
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
