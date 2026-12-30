import { createHash } from "node:crypto"
import {
  canListPartnerThemePackInCatalog,
  canRenderServerThemePack,
  createLogger,
  parsePartnerThemeEligibleServerIds,
  parsePartnerThemePackConfig,
  SERVER_THEME_PACK_ID_RE,
  verifyRasterAssetMagicBytes,
  type PartnerThemeCatalogEntry,
  type PartnerThemeRasterExtension,
} from "@alook/shared"
import { queries, withD1Retry, type PartnerThemePackRow } from "@alook/shared/db"
import { matchesIfNoneMatch, normalizeDocEtag } from "@alook/shared/doc-storage"
import { Hono } from "hono"
import { handleRouteInternalError } from "../middleware/error-handler"
import { getDb } from "../services/db"
import { resolveCanonicalEdgeCacheOriginDetailed } from "../services/edge-cache-origin"
import { getConditionalMediaResponse } from "../services/r2-conditional-media"
import type { AppEnv } from "../types"
import { tryGetExecutionCtx } from "./route-helpers"

const log = createLogger({ service: "api-public-theme-packs" })

const EDGE_CACHE_KEY_VERSION = "v2"
const CATALOG_CACHE_CONTROL =
  "public, max-age=300, s-maxage=300, stale-while-revalidate=3600"
const ASSET_CACHE_CONTROL = "public, max-age=31536000, immutable"
const ASSET_FILENAME_RE = /^[a-f0-9]{16}\.(webp|png|avif)$/
const ASSET_CONTENT_TYPES: Readonly<Record<PartnerThemeRasterExtension, string>> = {
  webp: "image/webp",
  png: "image/png",
  avif: "image/avif",
}
const MAGIC_PEEK_MIN_BYTES = 16

async function peekAndVerifyRasterStream(
  res: Response,
  ext: PartnerThemeRasterExtension,
): Promise<{ readonly ok: true; readonly body: ReadableStream<Uint8Array> } | { readonly ok: false }> {
  if (!res.body) return { ok: false }
  const reader = res.body.getReader()
  const buffered: Uint8Array[] = []
  let collected = 0
  try {
    while (collected < MAGIC_PEEK_MIN_BYTES) {
      const step = await reader.read()
      if (step.done) break
      if (step.value && step.value.byteLength > 0) {
        buffered.push(step.value)
        collected += step.value.byteLength
      }
    }
  } catch (err) {
    void reader.cancel().catch(() => undefined)
    throw err
  }
  const head = new Uint8Array(collected)
  let offset = 0
  for (const chunk of buffered) {
    head.set(chunk, offset)
    offset += chunk.byteLength
  }
  if (!verifyRasterAssetMagicBytes(ext, head)) {
    void reader.cancel().catch(() => undefined)
    return { ok: false }
  }
  let idx = 0
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (idx < buffered.length) {
        controller.enqueue(buffered[idx++]!)
        return
      }
      const next = await reader.read()
      if (next.done) {
        controller.close()
      } else if (next.value) {
        controller.enqueue(next.value)
      }
    },
    cancel(reason) {
      return reader.cancel(reason)
    },
  })
  return { ok: true, body }
}

function getEdgeDefaultCache(): Cache | null {
  const holder = globalThis as { caches?: { default?: Cache } }
  return holder.caches?.default ?? null
}

function buildThemePacksCacheUrl(origin: string, packParam: string | undefined): string {
  const base = `${origin}/api/public/theme-packs?cache_v=${EDGE_CACHE_KEY_VERSION}`
  return packParam ? `${base}&pack=${encodeURIComponent(packParam)}` : base
}

function resolveEdgeCacheTarget(
  originResult: ReturnType<typeof resolveCanonicalEdgeCacheOriginDetailed>,
  packParam: string | undefined,
): { cache: Cache; key: Request } | null {
  if (!originResult.ok) return null
  const cache = getEdgeDefaultCache()
  if (!cache) return null
  return {
    cache,
    key: new Request(buildThemePacksCacheUrl(originResult.origin, packParam), { method: "GET" }),
  }
}

function buildCatalogEtagToken(entries: readonly PartnerThemeCatalogEntry[]): string {
  const fingerprint = entries
    .map((entry) => `${entry.id}:${entry.version}:${entry.updatedAt}`)
    .join("|")
  return createHash("sha256").update(fingerprint).digest("hex").slice(0, 24)
}

function toCatalogEntry(row: PartnerThemePackRow): PartnerThemeCatalogEntry | null {
  const parsed = parsePartnerThemePackConfig(row.configJson)
  if (!parsed.success) {
    log.warn("partner_theme_pack_corrupt_config", {
      packId: row.id,
      error: parsed.error,
    })
    return null
  }
  return {
    id: row.id,
    label: row.label,
    description: row.description,
    status: row.status,
    sortOrder: row.sortOrder,
    schemaVersion: 1,
    config: parsed.data,
    version: row.version,
    updatedAt: row.updatedAt,
  }
}

function makeNotModifiedResponse(etag: string): Response {
  return new Response(null, {
    status: 304,
    headers: {
      "Cache-Control": CATALOG_CACHE_CONTROL,
      ETag: etag,
      "X-Content-Type-Options": "nosniff",
    },
  })
}

export const publicThemePacksRoutes = new Hono<AppEnv>()
  .get("/", async (c) => {
    const packParam = c.req.query("pack")
    if (packParam !== undefined && !SERVER_THEME_PACK_ID_RE.test(packParam)) {
      return c.json(
        { error: "invalid theme pack id" },
        400,
        { "Cache-Control": "no-store" },
      )
    }

    const cacheOrigin = resolveCanonicalEdgeCacheOriginDetailed(c.env, {
      requestUrl: c.req.url,
      requireRequestHostMatch: true,
    })
    if (!cacheOrigin.ok && cacheOrigin.reason !== "unconfigured") {
      log.warn("public_theme_packs_cache_origin_bypass", { reason: cacheOrigin.reason })
    }
    const edgeCache = resolveEdgeCacheTarget(cacheOrigin, packParam)
    const ifNoneMatch = c.req.header("if-none-match")

    if (edgeCache) {
      try {
        const cached = await edgeCache.cache.match(edgeCache.key)
        if (cached) {
          const cachedEtag = cached.headers.get("ETag")
          if (cachedEtag && matchesIfNoneMatch(ifNoneMatch, normalizeDocEtag(cachedEtag))) {
            void cached.body?.cancel().catch(() => undefined)
            return makeNotModifiedResponse(cachedEtag)
          }
          return new Response(cached.body, {
            status: cached.status,
            headers: cached.headers,
          })
        }
      } catch (err) {
        log.warn("public_theme_packs_cache_match_failed", {
          error: err instanceof Error ? err.message : String(err),
        })
      }
    }

    try {
      const db = getDb(c.env.DB)
      let rows: PartnerThemePackRow[]
      if (packParam) {
        const row = await withD1Retry(
          () => queries.communityPartnerThemePack.getPartnerThemePackById(db, packParam),
          { route: "public/theme-packs:get" },
        )
        const canRender = row
          ? canRenderServerThemePack({
              packId: packParam,
              dynamicPack: { id: row.id, status: row.status, eligibleServerIds: null },
            })
          : false
        rows = row && canRender ? [row] : []
      } else {
        const listed = await withD1Retry(
          () => queries.communityPartnerThemePack.listCatalogPartnerThemePacks(db),
          { route: "public/theme-packs:list" },
        )
        rows = listed.filter((row) => {
          const eligible = parsePartnerThemeEligibleServerIds(row.eligibleServerIdsJson)
          if (!eligible.success) return false
          return canListPartnerThemePackInCatalog(
            { id: row.id, status: row.status, eligibleServerIds: eligible.data },
            {},
          )
        })
      }

      const packs: PartnerThemeCatalogEntry[] = []
      for (const row of rows) {
        const entry = toCatalogEntry(row)
        if (entry) packs.push(entry)
      }

      const etagToken = buildCatalogEtagToken(packs)
      const weakEtag = `W/"${etagToken}"`
      const response = Response.json(
        { schemaVersion: 1 as const, packs },
        {
          status: 200,
          headers: {
            "Cache-Control": CATALOG_CACHE_CONTROL,
            ETag: weakEtag,
            "X-Content-Type-Options": "nosniff",
          },
        },
      )

      if (edgeCache && (!packParam || packs.length > 0)) {
        const cloned = response.clone()
        const putPromise = edgeCache.cache.put(edgeCache.key, cloned).catch((err) => {
          void cloned.body?.cancel().catch(() => undefined)
          log.warn("public_theme_packs_cache_put_failed", {
            error: err instanceof Error ? err.message : String(err),
          })
        })
        const execCtx = tryGetExecutionCtx(c)
        if (execCtx) {
          execCtx.waitUntil(putPromise)
        } else {
          void putPromise
        }
      }

      if (matchesIfNoneMatch(ifNoneMatch, etagToken)) {
        void response.body?.cancel().catch(() => undefined)
        return makeNotModifiedResponse(weakEtag)
      }

      return response
    } catch (err) {
      return handleRouteInternalError(
        c,
        log,
        "public_theme_packs_read_failed",
        { pack: packParam ?? "all" },
        err,
      )
    }
  })
  .get("/assets/:packId/:filename", async (c) => {
    const packId = c.req.param("packId")
    const filename = c.req.param("filename")
    const filenameMatch = ASSET_FILENAME_RE.exec(filename)
    if (!SERVER_THEME_PACK_ID_RE.test(packId) || !filenameMatch) {
      return c.json(
        { error: "invalid theme pack asset path" },
        400,
        { "Cache-Control": "no-store" },
      )
    }

    const ext = filenameMatch[1] as PartnerThemeRasterExtension
    const contentType = ASSET_CONTENT_TYPES[ext]
    const r2Key = `theme-packs/${packId}/${filename}`

    try {
      const res = await getConditionalMediaResponse(
        c.env.COMMUNITY_MEDIA,
        r2Key,
        c.req.raw,
        {
          cacheControl: ASSET_CACHE_CONTROL,
          defaultContentType: contentType,
        },
      )
      if (!res) {
        return c.json(
          { error: "theme pack asset not found" },
          404,
          { "Cache-Control": "no-store" },
        )
      }
      if (res.status === 200 && c.req.method !== "HEAD" && res.body) {
        const verified = await peekAndVerifyRasterStream(res, ext)
        if (!verified.ok) {
          log.warn("public_theme_pack_asset_invalid_magic", { packId, filename, ext })
          return c.json(
            { error: "theme pack asset invalid" },
            500,
            { "Cache-Control": "no-store" },
          )
        }
        const headers = new Headers(res.headers)
        headers.set("Content-Type", contentType)
        headers.set("Cache-Control", ASSET_CACHE_CONTROL)
        headers.set("Content-Disposition", "inline")
        headers.set("Content-Security-Policy", "sandbox; default-src 'none'")
        headers.set("X-Content-Type-Options", "nosniff")
        return new Response(verified.body, { status: 200, headers })
      }
      if (res.status !== 304) {
        res.headers.set("Content-Type", contentType)
      }
      res.headers.set("Cache-Control", ASSET_CACHE_CONTROL)
      res.headers.set("Content-Disposition", "inline")
      res.headers.set("Content-Security-Policy", "sandbox; default-src 'none'")
      res.headers.set("X-Content-Type-Options", "nosniff")
      return res
    } catch (err) {
      return handleRouteInternalError(
        c,
        log,
        "public_theme_pack_asset_read_failed",
        { packId, filename },
        err,
      )
    }
  })
