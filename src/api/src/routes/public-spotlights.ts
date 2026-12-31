import { createHash } from "node:crypto"
import { createLogger } from "@alook/shared"
import { queries, withD1Retry, type FeatureSpotlightRow } from "@alook/shared/db"
import { matchesIfNoneMatch, normalizeDocEtag } from "@alook/shared/doc-storage"
import {
  FEATURE_SPOTLIGHT_ID_RE,
  MAX_FEATURE_SPOTLIGHT_ASSET_BYTES,
  parseFeatureSpotlightPayload,
  SPOTLIGHT_ASSET_FILENAME_RE,
  type FeatureSpotlightCatalogEntry,
  type SpotlightRasterFormat,
} from "@alook/shared/feature-spotlight"
import { Hono } from "hono"
import { handleRouteInternalError } from "../middleware/error-handler"
import { recordAnalyticsEvent } from "../services/analytics"
import { getDb } from "../services/db"
import { resolveCanonicalEdgeCacheOriginDetailed } from "../services/edge-cache-origin"
import { getConditionalMediaResponse, peekAndVerifyRasterStream } from "../services/r2-conditional-media"
import type { AppEnv } from "../types"
import { tryGetExecutionCtx } from "./route-helpers"

const log = createLogger({ service: "api-public-spotlights" })
const EDGE_CACHE_KEY_VERSION = "v1"
const CATALOG_CACHE_CONTROL = "public, max-age=300, s-maxage=300, stale-while-revalidate=3600"
const ASSET_CACHE_CONTROL = "public, max-age=31536000, immutable"
const ASSET_CONTENT_TYPES: Readonly<Record<SpotlightRasterFormat, string>> = {
  webp: "image/webp",
  png: "image/png",
  avif: "image/avif",
}

function recordPublicMetric(
  env: AppEnv["Bindings"],
  kind: "catalog" | "asset",
  target: string,
  startedAt: number,
  errorCode?: string,
): void {
  recordAnalyticsEvent(env, {
    kind: "operation",
    name: kind === "catalog" ? "spotlight.catalog_read" : "spotlight.asset_read",
    surface: kind === "catalog" ? "public_spotlights" : "public_spotlights_asset",
    target,
    outcome: errorCode ? "error" : "ok",
    ...(errorCode ? { errorCode } : {}),
    durationMs: Math.max(0, Date.now() - startedAt),
  })
}

function resolveEdgeCacheTarget(
  originResult: ReturnType<typeof resolveCanonicalEdgeCacheOriginDetailed>,
): { cache: Cache; key: Request } | null {
  const cache = originResult.ok ? ((globalThis as { caches?: { default?: Cache } }).caches?.default ?? null) : null
  if (!originResult.ok || !cache) return null
  const url = `${originResult.origin}/api/public/spotlights?cache_v=${EDGE_CACHE_KEY_VERSION}`
  return { cache, key: new Request(url, { method: "GET" }) }
}

function buildCatalogEtagToken(
  active: readonly FeatureSpotlightCatalogEntry[],
  latest: FeatureSpotlightCatalogEntry | null,
): string {
  const activePart = active.map((e) => `${e.id}:${e.version}:${e.updatedAt}`).join("|")
  const latestPart = latest ? `${latest.id}:${latest.version}:${latest.updatedAt}` : "none"
  return createHash("sha256").update(`${activePart}#${latestPart}`).digest("hex").slice(0, 24)
}

function toCatalogEntry(
  row: FeatureSpotlightRow,
): { readonly entry: FeatureSpotlightCatalogEntry | null; readonly corrupt: boolean } {
  if (row.status !== "active") return { entry: null, corrupt: false }
  const parsed = parseFeatureSpotlightPayload(row.payloadJson, row.id)
  if (!parsed.success) {
    log.warn("feature_spotlight_corrupt_payload", { spotlightId: row.id, error: parsed.error })
    return { entry: null, corrupt: true }
  }
  return {
    corrupt: false,
    entry: {
      id: row.id, releaseVersion: row.releaseVersion, status: row.status, priority: row.priority,
      schemaVersion: 1, publishedAt: row.publishedAt, expiresAt: row.expiresAt,
      version: row.version, updatedAt: row.updatedAt, payload: parsed.data,
    },
  }
}

function pickLatestPublishedSpotlight(
  published: readonly FeatureSpotlightCatalogEntry[],
): FeatureSpotlightCatalogEntry | null {
  if (published.length === 0) return null
  let best = published[0]!
  let bestMs = Date.parse(best.publishedAt)
  for (let i = 1; i < published.length; i += 1) {
    const cur = published[i]!
    const curMs = Date.parse(cur.publishedAt)
    const isNewer = curMs > bestMs
      || (curMs === bestMs && (cur.priority > best.priority || (cur.priority === best.priority && cur.id < best.id)))
    if (isNewer) {
      best = cur
      bestMs = curMs
    }
  }
  return best
}

const makeNotModifiedResponse = (etag: string) =>
  new Response(null, {
    status: 304,
    headers: { "Cache-Control": CATALOG_CACHE_CONTROL, ETag: etag, "X-Content-Type-Options": "nosniff" },
  })

function applyAssetHeaders(headers: Headers, contentType?: string): void {
  if (contentType) headers.set("Content-Type", contentType)
  headers.set("Cache-Control", ASSET_CACHE_CONTROL)
  headers.set("Content-Disposition", "inline")
  headers.set("Content-Security-Policy", "sandbox; default-src 'none'")
  headers.set("X-Content-Type-Options", "nosniff")
}

export const publicSpotlightsRoutes = new Hono<AppEnv>()
  .get("/", async (c) => {
    const startedAt = Date.now()
    const cacheOrigin = resolveCanonicalEdgeCacheOriginDetailed(c.env, {
      requestUrl: c.req.url,
      requireRequestHostMatch: true,
    })
    const originBypassError =
      !cacheOrigin.ok && cacheOrigin.reason !== "unconfigured" ? cacheOrigin.reason : undefined
    if (originBypassError) {
      log.warn("public_spotlights_cache_origin_bypass", { reason: originBypassError })
    }

    const edgeCache = resolveEdgeCacheTarget(cacheOrigin)
    const ifNoneMatch = c.req.header("if-none-match")
    if (edgeCache) {
      try {
        const cached = await edgeCache.cache.match(edgeCache.key)
        if (cached) {
          const cachedEtag = cached.headers.get("ETag")
          if (cachedEtag && matchesIfNoneMatch(ifNoneMatch, normalizeDocEtag(cachedEtag))) {
            void cached.body?.cancel().catch(() => undefined)
            recordPublicMetric(c.env, "catalog", "not_modified", startedAt)
            return makeNotModifiedResponse(cachedEtag)
          }
          recordPublicMetric(c.env, "catalog", "cache_hit", startedAt)
          return new Response(cached.body, { status: cached.status, headers: cached.headers })
        }
      } catch (err) {
        log.warn("public_spotlights_cache_match_failed", { error: err instanceof Error ? err.message : String(err) })
      }
    }

    try {
      const db = getDb(c.env.DB)
      const rows = await withD1Retry(
        () => queries.communityFeatureSpotlight.listActiveFeatureSpotlights(db),
        { route: "public/spotlights:list" },
      )
      const nowMs = Date.now()
      const published: FeatureSpotlightCatalogEntry[] = []
      const activeSpotlights: FeatureSpotlightCatalogEntry[] = []
      let hadCorruptPayload = false
      for (const row of rows) {
        const { entry, corrupt } = toCatalogEntry(row)
        if (corrupt) hadCorruptPayload = true
        if (!entry) continue
        const publishedMs = Date.parse(entry.publishedAt)
        const expiresMs = Date.parse(entry.expiresAt)
        if (!Number.isFinite(publishedMs) || !Number.isFinite(expiresMs) || publishedMs > nowMs) continue
        published.push(entry)
        if (nowMs < expiresMs) activeSpotlights.push(entry)
      }
      const latestSpotlight = pickLatestPublishedSpotlight(published)
      const etagToken = buildCatalogEtagToken(activeSpotlights, latestSpotlight)
      const weakEtag = `W/"${etagToken}"`
      const response = Response.json(
        { schemaVersion: 1 as const, activeSpotlights, latestSpotlight },
        {
          status: 200,
          headers: { "Cache-Control": CATALOG_CACHE_CONTROL, ETag: weakEtag, "X-Content-Type-Options": "nosniff" },
        },
      )
      if (edgeCache) {
        const cloned = response.clone()
        const putPromise = edgeCache.cache.put(edgeCache.key, cloned).catch((err) => {
          void cloned.body?.cancel().catch(() => undefined)
          log.warn("public_spotlights_cache_put_failed", { error: err instanceof Error ? err.message : String(err) })
        })
        const execCtx = tryGetExecutionCtx(c)
        if (execCtx) execCtx.waitUntil(putPromise)
        else void putPromise
      }
      const terminalError = originBypassError ?? (hadCorruptPayload ? "corrupt_payload" : undefined)
      const isNotMod = matchesIfNoneMatch(ifNoneMatch, etagToken)
      if (isNotMod) void response.body?.cancel().catch(() => undefined)
      const target = originBypassError ? "cache_bypass" : isNotMod ? "not_modified" : "cache_miss"
      recordPublicMetric(c.env, "catalog", target, startedAt, terminalError)
      return isNotMod ? makeNotModifiedResponse(weakEtag) : response
    } catch (err) {
      recordPublicMetric(c.env, "catalog", "cache_miss", startedAt, "d1_read_error")
      return handleRouteInternalError(c, log, "public_spotlights_read_failed", {}, err)
    }
  })
  .get("/assets/:spotlightId/:filename", async (c) => {
    const startedAt = Date.now()
    const spotlightId = c.req.param("spotlightId")
    const filename = c.req.param("filename")
    const filenameMatch = SPOTLIGHT_ASSET_FILENAME_RE.exec(filename)
    if (!FEATURE_SPOTLIGHT_ID_RE.test(spotlightId) || !filenameMatch) {
      recordPublicMetric(c.env, "asset", "invalid", startedAt, "invalid_path")
      return c.json({ error: "invalid spotlight asset path" }, 400, { "Cache-Control": "no-store" })
    }

    const ext = filenameMatch[1] as SpotlightRasterFormat
    const contentType = ASSET_CONTENT_TYPES[ext]
    const r2Key = `spotlights/${spotlightId}/${filename}`

    try {
      const res = await getConditionalMediaResponse(c.env.COMMUNITY_MEDIA, r2Key, c.req.raw, {
        cacheControl: ASSET_CACHE_CONTROL,
        defaultContentType: contentType,
        maxBytes: MAX_FEATURE_SPOTLIGHT_ASSET_BYTES,
      })
      if (!res) {
        recordPublicMetric(c.env, "asset", "not_found", startedAt)
        return c.json({ error: "spotlight asset not found" }, 404, { "Cache-Control": "no-store" })
      }
      if (res.status === 413) {
        log.warn("public_spotlight_asset_too_large", { spotlightId, filename })
        recordPublicMetric(c.env, "asset", "r2_hit", startedAt, "asset_too_large")
        return c.json({ error: "spotlight asset invalid" }, 500, { "Cache-Control": "no-store" })
      }
      if (res.status === 200 && c.req.method !== "HEAD" && res.body) {
        const verified = await peekAndVerifyRasterStream(res, ext)
        if (!verified.ok) {
          log.warn("public_spotlight_asset_invalid_magic", { spotlightId, filename, ext })
          recordPublicMetric(c.env, "asset", "r2_hit", startedAt, "invalid_magic_bytes")
          return c.json({ error: "spotlight asset invalid" }, 500, { "Cache-Control": "no-store" })
        }
        const headers = new Headers(res.headers)
        applyAssetHeaders(headers, contentType)
        recordPublicMetric(c.env, "asset", "r2_hit", startedAt)
        return new Response(verified.body, { status: 200, headers })
      }
      applyAssetHeaders(res.headers, res.status === 304 ? undefined : contentType)
      recordPublicMetric(c.env, "asset", res.status === 304 ? "not_modified" : "r2_hit", startedAt)
      return res
    } catch (err) {
      recordPublicMetric(c.env, "asset", "r2_hit", startedAt, "r2_read_error")
      return handleRouteInternalError(c, log, "public_spotlight_asset_read_failed", { spotlightId, filename }, err)
    }
  })
