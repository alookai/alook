"use client"

import {
  parsePartnerThemeCatalogEntry,
  stripImmutableThemeTokens,
  type PartnerThemeCatalogEntry,
} from "@alook/shared/partner-theme-pack"
import {
  clearDynamicPartnerThemeRuntime,
  registerPartnerThemePacks,
  removeDynamicPartnerThemePack,
} from "./pack-registry-runtime"

export const PARTNER_THEME_TOKEN_CACHE_KEY = "alook:partner-theme-cache:v1"
export const MAX_CACHED_PARTNER_THEME_PACKS = 16
export const MAX_PARTNER_THEME_TOKEN_CACHE_BYTES = 64 * 1024

const CACHE_SCHEMA_VERSION = 1

interface CachedPartnerThemeRecord {
  readonly entry: PartnerThemeCatalogEntry
  readonly accessedAt: number
}

interface PartnerThemeTokenCacheEnvelope {
  readonly v: typeof CACHE_SCHEMA_VERSION
  readonly entries: readonly CachedPartnerThemeRecord[]
}

const utf8Encoder = new TextEncoder()
let tokenCacheEpoch = 0

export function getPartnerThemeTokenCacheEpoch(): number {
  return tokenCacheEpoch
}

function byteLengthUtf8(value: string): number {
  return utf8Encoder.encode(value).byteLength
}

function getLocalStorage(): Storage | null {
  try {
    if (typeof window === "undefined" || typeof window.localStorage === "undefined") return null
    return window.localStorage
  } catch {
    return null
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function sanitizeCachedEntry(raw: unknown): unknown {
  if (!isPlainRecord(raw) || !isPlainRecord(raw.config) || !isPlainRecord(raw.config.tokens)) {
    return raw
  }
  const light = raw.config.tokens.light
  const dark = raw.config.tokens.dark
  if (!isPlainRecord(light) || !isPlainRecord(dark)) return raw
  return {
    ...raw,
    config: {
      ...raw.config,
      tokens: {
        light: stripImmutableThemeTokens(light as Record<string, string>),
        dark: stripImmutableThemeTokens(dark as Record<string, string>),
      },
    },
  }
}

function removeCorruptStorage(storage: Storage): void {
  try {
    storage.removeItem(PARTNER_THEME_TOKEN_CACHE_KEY)
  } catch {
    // Ignore storage removal failures in private/restricted browsers.
  }
}

function readRecordsFromStorage(storage: Storage): CachedPartnerThemeRecord[] {
  let raw: string | null
  try {
    raw = storage.getItem(PARTNER_THEME_TOKEN_CACHE_KEY)
  } catch {
    return []
  }
  if (!raw) return []
  if (byteLengthUtf8(raw) > MAX_PARTNER_THEME_TOKEN_CACHE_BYTES) {
    removeCorruptStorage(storage)
    return []
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw) as unknown
  } catch {
    removeCorruptStorage(storage)
    return []
  }
  if (
    !isPlainRecord(parsed)
    || parsed.v !== CACHE_SCHEMA_VERSION
    || !Array.isArray(parsed.entries)
  ) {
    removeCorruptStorage(storage)
    return []
  }
  const valid: CachedPartnerThemeRecord[] = []
  const seen = new Set<string>()
  for (const item of parsed.entries) {
    if (!isPlainRecord(item) || typeof item.accessedAt !== "number" || !Number.isFinite(item.accessedAt)) {
      removeCorruptStorage(storage)
      return []
    }
    const result = parsePartnerThemeCatalogEntry(sanitizeCachedEntry(item.entry))
    if (!result.success || result.data.status === "draft" || seen.has(result.data.id)) {
      removeCorruptStorage(storage)
      return []
    }
    seen.add(result.data.id)
    valid.push({ entry: result.data, accessedAt: item.accessedAt })
  }
  return valid
}

function persistRecords(storage: Storage, records: readonly CachedPartnerThemeRecord[]): void {
  const ordered = [...records]
    .sort((a, b) => b.accessedAt - a.accessedAt || a.entry.id.localeCompare(b.entry.id))
    .slice(0, MAX_CACHED_PARTNER_THEME_PACKS)

  while (ordered.length > 0) {
    const payload: PartnerThemeTokenCacheEnvelope = { v: CACHE_SCHEMA_VERSION, entries: ordered }
    const serialized = JSON.stringify(payload)
    if (byteLengthUtf8(serialized) <= MAX_PARTNER_THEME_TOKEN_CACHE_BYTES) {
      try {
        storage.setItem(PARTNER_THEME_TOKEN_CACHE_KEY, serialized)
      } catch {
        // Silently degrade to memory-only on QuotaExceededError or private mode.
      }
      return
    }
    ordered.pop()
  }
  removeCorruptStorage(storage)
}

export function hydratePartnerThemeTokenCache(): readonly PartnerThemeCatalogEntry[] {
  const storage = getLocalStorage()
  if (!storage) return []
  const records = readRecordsFromStorage(storage)
  if (records.length === 0) return []
  const entries = records.map((record) => record.entry)
  registerPartnerThemePacks(entries)
  return entries
}

export function writePartnerThemeTokenCache(
  entries: readonly PartnerThemeCatalogEntry[],
  now = Date.now(),
): void {
  if (entries.length === 0) return
  const storage = getLocalStorage()
  if (!storage) return
  const byId = new Map<string, CachedPartnerThemeRecord>()
  for (const record of readRecordsFromStorage(storage)) {
    byId.set(record.entry.id, record)
  }
  let updated = false
  for (const entry of entries) {
    if (entry.status === "draft") continue
    const parsed = parsePartnerThemeCatalogEntry(sanitizeCachedEntry(entry))
    if (!parsed.success) continue
    byId.set(parsed.data.id, { entry: parsed.data, accessedAt: now })
    updated = true
  }
  if (!updated) return
  persistRecords(storage, Array.from(byId.values()))
}

export function evictPartnerThemeTokenCacheEntry(slug: string): void {
  removeDynamicPartnerThemePack(slug)
  const storage = getLocalStorage()
  if (!storage) return
  const existing = readRecordsFromStorage(storage)
  const next = existing.filter((record) => record.entry.id !== slug)
  if (next.length !== existing.length) {
    persistRecords(storage, next)
  }
}

export function getPartnerThemeTokenCacheBytes(): number {
  const storage = getLocalStorage()
  if (!storage) return 0
  try {
    const raw = storage.getItem(PARTNER_THEME_TOKEN_CACHE_KEY)
    return raw ? byteLengthUtf8(raw) : 0
  } catch {
    return 0
  }
}

export function clearPartnerThemeTokenCache(): void {
  tokenCacheEpoch += 1
  clearDynamicPartnerThemeRuntime()
  const storage = getLocalStorage()
  if (!storage) return
  removeCorruptStorage(storage)
}
