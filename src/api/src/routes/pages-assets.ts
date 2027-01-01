import { createHash } from "node:crypto"
import {
  AlookPageSourceSchema,
  detectRasterImageMime,
  PAGE_BUNDLE_POLICIES,
  type AlookDocPageKind,
  type AlookPageAssetItem,
  type PageBundlePolicy,
} from "@alook/shared"
import { contentDisposition } from "@alook/shared/content-disposition"
import { sniffStickerImage } from "@alook/shared/community-meme"
import {
  buildBundleCompositeEtag,
  deletePageAssetFromR2,
  listPageAssetsFromR2,
  matchesIfNoneMatch,
  pageAssetKey,
  purgePublicDocEdgeCache,
  readDocFromR2,
  readPageAssetFromR2,
  resolveDocAccess,
  writePageAssetToR2,
  type DocStorageEnv,
} from "@alook/shared/doc-storage"
import { readPageCoverBody } from "@alook/shared/page-cover"
import {
  encodeAssetPathSegments,
  isSafeInlineRasterMime,
  isSafePageAssetPath,
  resolveSafePageAssetMime,
  SAFE_INLINE_RASTER_MIMES,
  skillAssetBasename,
} from "@alook/shared/skill-markdown"
import { isSafeSlideAssetName } from "@alook/shared/slide-markdown"
import { Hono, type Context } from "hono"
import { requireCommunityActor } from "../middleware/auth"
import { recordAnalyticsEvent } from "../services/analytics"
import { apiErrorResponse } from "../services/api-error"
import { getDb, getPrimaryDb } from "../services/db"
import { resolveCanonicalEdgeCacheOrigin } from "../services/edge-cache-origin"
import { checkRateLimit } from "../services/rate-limit"
import { ApiUploadTooLargeError, readBoundedFormData } from "../services/server-icon-upload"
import type { ApiCommunityActor, AppEnv } from "../types"

export const PRIVATE_NO_STORE = { "Cache-Control": "private, no-store" }
export const DOC_NO_CACHE = { "Cache-Control": "private, no-cache", "X-Content-Type-Options": "nosniff" }
export const actorOwnerId = (actor: ApiCommunityActor) => (actor.kind === "bot" ? actor.ownerUserId : actor.userId)
const SANDBOX_ASSET_CSP = "sandbox; default-src 'none'"
const ASSET_SUBPATH_RE = /^\/(?:(?:api\/community\/pages|p)\/)?[^/]+\/assets\/(.+)$/
const ASSET_EXT_BY_MIME: Record<string, string> = {
  "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif",
}
const SLIDES_ASSET_REF_RE = /(?:\.\/)?assets\/([A-Za-z0-9][A-Za-z0-9._-]{0,127}\.(?:png|jpe?g|webp|gif))/gi
const SLIDES_ORPHAN_GRACE_MS = 5 * 60 * 1000

export const pageErr = (status: number, code: string, error: string, headers: HeadersInit = DOC_NO_CACHE) =>
  apiErrorResponse(status, code, error, undefined, headers)
const noStorage = (h: HeadersInit = DOC_NO_CACHE) =>
  pageErr(503, "page_asset_storage_unavailable", "Page asset storage unavailable", h)
const readOnlyErr = (msg?: string, h: HeadersInit = DOC_NO_CACHE) =>
  pageErr(403, "page_read_only", msg ?? "Read-only access to this Page", h)
const assetLimitErr = (limit: number) => Response.json(
  { error: "Page reached maximum asset limit", code: "PAGE_ASSET_LIMIT_REACHED", limit },
  { status: 409, headers: DOC_NO_CACHE },
)

export const pageRateLimit = (
  retryAfterSec: number,
  code = "rate_limited",
  error = "rate limited",
  headers: Record<string, string> = PRIVATE_NO_STORE,
) => apiErrorResponse(429, code, error, undefined, { ...headers, "Retry-After": String(retryAfterSec) })

export function parsePageQuery<T>(
  reqUrl: string,
  schema: { safeParse: (input: unknown) => { success: true; data: T } | { success: false } },
  code: string,
  error: string,
  headers?: HeadersInit,
): [T, null] | [null, Response] {
  const parsed = schema.safeParse(Object.fromEntries(new URL(reqUrl).searchParams))
  return parsed.success ? [parsed.data, null] : [null, pageErr(400, code, error, headers)]
}

export const parsePageSource = (
  reqUrl: string,
  code = "invalid_page_source",
  error = "Invalid Page source",
) => parsePageQuery(reqUrl, AlookPageSourceSchema, code, error, DOC_NO_CACHE)

export function computeDocHttpEtag(
  type: AlookDocPageKind,
  etag: string,
  title: string,
  themeHash?: string | null,
  bundleAssets?: readonly AlookPageAssetItem[] | null,
): string {
  const policy = PAGE_BUNDLE_POLICIES[type]
  return buildBundleCompositeEtag(etag, {
    ...(type === "dashboard" ? { title } : {}),
    ...(policy.supportsThemeCss && themeHash ? { themeHash } : {}),
    ...(policy.supportsFiles && bundleAssets ? { assets: bundleAssets } : {}),
  })
}

export function extractSafeAssetSubpath(rawUrl: string): string | null {
  const match = ASSET_SUBPATH_RE.exec(new URL(rawUrl).pathname)
  const rawSubpath = match?.[1] ?? ""
  if (!rawSubpath) return null
  try {
    const segs = rawSubpath.split("/").map((seg) => (seg ? decodeURIComponent(seg) : ""))
    return segs.every((s) => s && !s.includes("/") && !s.includes("\\")) ? segs.join("/") : null
  } catch {
    return null
  }
}

function buildAssetHeaders(
  name: string,
  contentType: string,
  etag: string,
  allowInline: boolean,
): Record<string, string> {
  return {
    "Content-Type": contentType,
    "Cache-Control": "private, no-cache",
    "X-Content-Type-Options": "nosniff",
    ...(allowInline
      ? {}
      : {
          "Content-Disposition": contentDisposition("attachment", skillAssetBasename(name)),
          "Content-Security-Policy": SANDBOX_ASSET_CSP,
        }),
    ...(etag ? { ETag: `"${etag}"` } : {}),
  }
}

async function peekStreamHead(
  stream: ReadableStream<Uint8Array>,
  minBytes = 12,
): Promise<{ head: Uint8Array; body: ReadableStream<Uint8Array> }> {
  const reader = stream.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (total < minBytes) {
      const { done, value } = await reader.read()
      if (done) break
      if (value && value.byteLength > 0) {
        chunks.push(value)
        total += value.byteLength
      }
    }
  } catch (err) {
    reader.releaseLock()
    throw err
  }
  const head = new Uint8Array(Math.min(total, minBytes))
  let offset = 0
  for (const chunk of chunks) {
    const take = Math.min(chunk.byteLength, head.byteLength - offset)
    if (take > 0) {
      head.set(chunk.subarray(0, take), offset)
      offset += take
    }
  }
  let idx = 0
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (idx < chunks.length) {
        controller.enqueue(chunks[idx++]!)
        return
      }
      const { done, value } = await reader.read()
      if (done) controller.close()
      else if (value) controller.enqueue(value)
    },
    cancel(reason) {
      return reader.cancel(reason)
    },
  })
  return { head, body }
}

export async function servePageAssetResponse(
  req: Request,
  env: DocStorageEnv,
  pageId: string,
  name: string,
  notFoundResponse: () => Response,
  options?: { kind?: AlookDocPageKind },
): Promise<Response> {
  const kind = options?.kind ?? "slides"
  const ifNoneMatch = req.headers.get("if-none-match")
  const asset = await readPageAssetFromR2(env, pageId, name, ifNoneMatch, kind)
  if (!asset) return notFoundResponse()
  const declaredRaster = isSafeInlineRasterMime(asset.contentType)
  if (asset.notModified || matchesIfNoneMatch(ifNoneMatch, asset.etag)) {
    await asset.body?.cancel().catch(() => {})
    return new Response(null, {
      status: 304,
      headers: buildAssetHeaders(name, asset.contentType, asset.etag, declaredRaster),
    })
  }
  let sniffed: string | null
  let responseBody: ReadableStream<Uint8Array> | ArrayBuffer
  let byteLength: number | undefined = typeof asset.size === "number" ? asset.size : undefined
  if (asset.body) {
    const peeked = await peekStreamHead(asset.body, 12)
    sniffed = detectRasterImageMime(peeked.head)
    responseBody = peeked.body
  } else {
    const buffer = await asset.arrayBuffer()
    sniffed = detectRasterImageMime(new Uint8Array(buffer))
    responseBody = buffer
    byteLength ??= buffer.byteLength
  }
  const allowInline = declaredRaster && sniffed !== null && SAFE_INLINE_RASTER_MIMES.has(sniffed)
  const responseType = allowInline && sniffed
    ? sniffed
    : declaredRaster
      ? "application/octet-stream"
      : asset.contentType
  const headers = buildAssetHeaders(name, responseType, asset.etag, allowInline)
  if (byteLength !== undefined) headers["Content-Length"] = String(byteLength)
  return new Response(responseBody, { status: 200, headers })
}

async function pruneOrphanAssetsOnCap(
  env: AppEnv["Bindings"],
  pageId: string,
  assetPrefix: string,
  firstPage: R2Objects,
  maxAssets: number,
): Promise<number> {
  const bucket = env.COMMUNITY_MEDIA
  if (!bucket) return firstPage.objects.length
  const doc = await readDocFromR2(env, pageId)
  const referenced = new Set<string>()
  for (const match of doc?.markdown?.matchAll(SLIDES_ASSET_REF_RE) ?? []) {
    if (match[1] && isSafeSlideAssetName(match[1])) referenced.add(match[1])
  }
  const allObjects = [...firstPage.objects]
  let cursor = firstPage.truncated ? firstPage.cursor : undefined
  for (let page = 0; cursor && page < 5; page += 1) {
    const next = await bucket.list({ prefix: assetPrefix, limit: 200, cursor })
    allObjects.push(...next.objects)
    cursor = next.truncated ? next.cursor : undefined
  }
  const cutoffMs = Date.now() - SLIDES_ORPHAN_GRACE_MS
  const orphanKeys = allObjects
    .filter((obj) => !referenced.has(obj.key.slice(assetPrefix.length))
      && !(obj.uploaded instanceof Date && obj.uploaded.getTime() > cutoffMs))
    .map((obj) => obj.key)
  for (let i = 0; i < orphanKeys.length; i += 1000) await bucket.delete(orphanKeys.slice(i, i + 1000))
  return allObjects.length - orphanKeys.length + (cursor ? maxAssets : 0)
}

export function purgeShareCache(c: Context<AppEnv>, token: string | null | undefined) {
  if (!token) return Promise.resolve()
  return purgePublicDocEdgeCache(resolveCanonicalEdgeCacheOrigin(c.env, { requestUrl: c.req.url }), token)
}

function recordAssetOp(
  env: AppEnv["Bindings"],
  name: "page.asset_upload" | "page.asset_delete",
  surface: AlookDocPageKind,
  actorId: string,
  startedAt: number,
  errorCode?: string,
) {
  recordAnalyticsEvent(env, {
    kind: "operation", name, actorId, surface, target: "page_asset",
    outcome: errorCode ? "error" : "ok", ...(errorCode ? { errorCode } : {}),
    durationMs: Date.now() - startedAt,
  })
}

async function resolveBundleRouteAccess(
  c: Context<AppEnv>,
  db: ReturnType<typeof getDb>,
  opts: {
    write: boolean
    notFoundCode?: string
    notFoundMsg?: string
    unsupportedError?: Response
    headers?: HeadersInit
  },
): Promise<
  | {
      ok: true
      access: NonNullable<Awaited<ReturnType<typeof resolveDocAccess>>>
      docType: AlookDocPageKind
      policy: PageBundlePolicy
    }
  | { ok: false; response: Response }
> {
  const [source, sourceErr] = parsePageSource(c.req.url)
  if (sourceErr) return { ok: false, response: sourceErr }
  const actor = c.get("actor")!
  const pageId = c.req.param("id")!
  const access = opts.write
    ? await resolveDocAccess(db, pageId, actor, source.sourceMessageId)
    : await resolveDocAccess(db, pageId, actor, source.sourceMessageId, getPrimaryDb(c.env.DB))
  const headers = opts.headers ?? DOC_NO_CACHE
  if (!access) {
    return {
      ok: false,
      response: pageErr(404, opts.notFoundCode ?? "page_not_found", opts.notFoundMsg ?? "Page not found", headers),
    }
  }
  const docType = access.page.type as AlookDocPageKind
  const policy = PAGE_BUNDLE_POLICIES[docType]
  if (!policy.supportsFiles) {
    return {
      ok: false,
      response: opts.unsupportedError
        ?? pageErr(404, opts.notFoundCode ?? "page_not_found", opts.notFoundMsg ?? "Page not found", headers),
    }
  }
  if (opts.write && !access.canEdit) {
    return { ok: false, response: readOnlyErr(access.writeDeniedError, headers) }
  }
  return { ok: true, access, docType, policy }
}

async function parseAssetUploadInput(
  c: Context<AppEnv>,
  docType: AlookDocPageKind,
): Promise<
  | {
      ok: true
      relPath: string
      bytes: Uint8Array
      contentType: string
      ifMatch?: string
      legacySlidesRaw: boolean
    }
  | { ok: false; response: Response }
> {
  const policy = PAGE_BUNDLE_POLICIES[docType]
  const maxMiB = Math.round(policy.maxAssetBytes / (1024 * 1024))
  const tooLarge = () => apiErrorResponse(
    413, "page_asset_too_large", `Asset must be at most ${maxMiB} MiB`, { maxMiB }, DOC_NO_CACHE,
  )
  const isMultipart = (c.req.header("content-type")?.toLowerCase() ?? "").startsWith("multipart/form-data")
  if (isMultipart) {
    let form: FormData
    try {
      ({ formData: form } = await readBoundedFormData(c.req.raw, policy.maxAssetBytes + 256 * 1024))
    } catch (error) {
      return {
        ok: false,
        response: error instanceof ApiUploadTooLargeError
          ? tooLarge()
          : pageErr(400, "invalid_asset_upload", "Invalid multipart form data"),
      }
    }
    const fileEntry = form.get("file")
    if (!fileEntry || typeof fileEntry !== "object" || typeof fileEntry.arrayBuffer !== "function") {
      return { ok: false, response: pageErr(400, "invalid_asset_upload", "Missing file field") }
    }
    const hasPathField = form.has("path")
    const pathField = hasPathField ? form.get("path") : null
    if (hasPathField && typeof pathField !== "string") {
      return { ok: false, response: pageErr(400, "invalid_asset_path", "Invalid page asset path") }
    }
    const fallbackName = "name" in fileEntry && typeof fileEntry.name === "string" ? fileEntry.name : ""
    const relPath = typeof pathField === "string" && pathField.trim() ? pathField.trim() : fallbackName.trim()
    if (!isSafePageAssetPath(relPath, policy.entryFileName)) {
      return { ok: false, response: pageErr(400, "invalid_asset_path", "Invalid page asset path") }
    }
    const bytes = new Uint8Array(await fileEntry.arrayBuffer())
    if (bytes.byteLength > policy.maxAssetBytes) return { ok: false, response: tooLarge() }
    const hasIfMatchField = form.has("ifMatch")
    const ifMatchField = hasIfMatchField ? form.get("ifMatch") : null
    if (hasIfMatchField && typeof ifMatchField !== "string") {
      return { ok: false, response: pageErr(400, "invalid_asset_upload", "Invalid ifMatch field") }
    }
    const headerIfMatch = c.req.header("if-match")
    const ifMatch = typeof ifMatchField === "string"
      ? ifMatchField.trim()
      : headerIfMatch !== undefined
        ? headerIfMatch.trim()
        : undefined
    return {
      ok: true,
      relPath,
      bytes,
      contentType: resolveSafePageAssetMime(relPath, bytes, fileEntry.type),
      ...(ifMatch !== undefined ? { ifMatch } : {}),
      legacySlidesRaw: false,
    }
  }
  if (!policy.pruneOrphansOnCap) {
    return {
      ok: false,
      response: pageErr(400, "invalid_asset_upload", "Asset upload requires multipart/form-data"),
    }
  }
  const body = await readPageCoverBody(c.req.raw, policy.maxAssetBytes)
  if (!body.ok) {
    return {
      ok: false,
      response: body.status === 413
        ? tooLarge()
        : pageErr(body.status, "invalid_asset_upload", "Invalid asset upload body"),
    }
  }
  const sniffed = sniffStickerImage(body.bytes)
  if (!sniffed) {
    return {
      ok: false,
      response: pageErr(415, "page_asset_invalid_type", "A PNG, JPEG, WebP, or GIF image is required"),
    }
  }
  const hash = createHash("sha256").update(body.bytes).digest("hex").slice(0, 16)
  const relPath = `${hash}.${ASSET_EXT_BY_MIME[sniffed.contentType] ?? "png"}`
  return {
    ok: true,
    relPath,
    bytes: body.bytes,
    contentType: sniffed.contentType,
    legacySlidesRaw: true,
  }
}

export const pagesAssetRoutes = new Hono<AppEnv>()
  .get("/:id/assets", requireCommunityActor(), async (c) => {
    const resolved = await resolveBundleRouteAccess(c, getDb(c.env.DB), { write: false })
    if (!resolved.ok) return resolved.response
    if (!c.env.COMMUNITY_MEDIA) return noStorage()
    return Response.json(
      await listPageAssetsFromR2(c.env, resolved.access.page.id, resolved.docType),
      { headers: DOC_NO_CACHE },
    )
  })
  .post("/:id/assets", requireCommunityActor(), async (c) => {
    const ownerRateKey = actorOwnerId(c.get("actor")!)
    const rate = await checkRateLimit(c.env, "community:upload", ownerRateKey)
    if (!rate.allowed) return pageRateLimit(rate.retryAfterSec, "rate_limited", "rate limited", DOC_NO_CACHE)
    const startedAt = Date.now()
    const resolved = await resolveBundleRouteAccess(c, getPrimaryDb(c.env.DB), {
      write: true,
      unsupportedError: pageErr(400, "page_assets_unsupported", "Assets are not supported for this Page type"),
    })
    if (!resolved.ok) return resolved.response
    const { access, docType, policy } = resolved
    if (!c.env.COMMUNITY_MEDIA) return noStorage()

    const parsed = await parseAssetUploadInput(c, docType)
    if (!parsed.ok) return parsed.response
    const { relPath, bytes, contentType, ifMatch, legacySlidesRaw } = parsed
    const bucket = c.env.COMMUNITY_MEDIA
    const prefix = `pages/${access.page.id}/assets/`
    const key = pageAssetKey(access.page.id, relPath)
    let savedEtag: string | undefined

    if (legacySlidesRaw) {
      const existingHead = await bucket.head(key)
      if (existingHead) savedEtag = existingHead.customMetadata?.sha256 || undefined
    }
    if (savedEtag === undefined) {
      const listed = await bucket.list({ prefix, limit: policy.maxAssets + 1 })
      const lowerRel = relPath.toLowerCase()
      const existingPaths = listed.objects.map((o) => o.key.slice(prefix.length))
      if (existingPaths.some((p) => p !== relPath && p.toLowerCase() === lowerRel)) {
        return pageErr(409, "duplicate_asset_path", "Asset path conflicts with an existing asset")
      }
      const isUpdate = existingPaths.includes(relPath)
      if (!isUpdate && (listed.objects.length >= policy.maxAssets || listed.truncated)) {
        const remaining = policy.pruneOrphansOnCap
          ? await pruneOrphanAssetsOnCap(c.env, access.page.id, prefix, listed, policy.maxAssets)
          : policy.maxAssets
        if (remaining >= policy.maxAssets) return assetLimitErr(policy.maxAssets)
      }
      const saved = await writePageAssetToR2(c.env, {
        pageId: access.page.id,
        ownerUserId: access.page.ownerUserId,
        name: relPath,
        bytes,
        contentType,
        kind: docType,
        ...(ifMatch !== undefined ? { ifMatch } : {}),
      })
      if (!saved.ok) {
        recordAssetOp(c.env, "page.asset_upload", docType, ownerRateKey, startedAt, `http_${saved.status}`)
        if (saved.status === 409) {
          return Response.json(
            {
              error: saved.error,
              code: "asset_etag_conflict" as const,
              ...(saved.currentEtag ? { etag: saved.currentEtag } : {}),
            },
            { status: 409, headers: DOC_NO_CACHE },
          )
        }
        return pageErr(saved.status, "page_asset_save_failed", saved.error)
      }
      savedEtag = saved.etag
      if (!isUpdate && !legacySlidesRaw) {
        const postList = await bucket.list({ prefix, limit: policy.maxAssets + 1 })
        if (postList.objects.length > policy.maxAssets || postList.truncated) {
          await bucket.delete(key)
          return assetLimitErr(policy.maxAssets)
        }
      }
      await purgeShareCache(c, access.page.publicShareToken)
      recordAssetOp(c.env, "page.asset_upload", docType, ownerRateKey, startedAt)
    }

    const encodedPath = encodeAssetPathSegments(relPath)
    return Response.json(
      {
        path: legacySlidesRaw ? `./assets/${relPath}` : relPath,
        name: skillAssetBasename(relPath),
        contentType,
        size: bytes.byteLength,
        ...(savedEtag ? { etag: savedEtag } : {}),
        url: `/api/community/pages/${encodeURIComponent(access.page.id)}/assets/${encodedPath}`,
      },
      { status: 201, headers: PRIVATE_NO_STORE },
    )
  })
  .get("/:id/assets/*", requireCommunityActor(), async (c) => {
    const assetPath = extractSafeAssetSubpath(c.req.url)
    if (!assetPath || !isSafePageAssetPath(assetPath)) {
      return pageErr(400, "invalid_asset_name", "Invalid asset name")
    }
    const resolved = await resolveBundleRouteAccess(c, getDb(c.env.DB), {
      write: false,
      notFoundCode: "page_asset_not_found",
      notFoundMsg: "Page asset not found",
    })
    if (!resolved.ok) return resolved.response
    if (!isSafePageAssetPath(assetPath, resolved.policy.entryFileName)) {
      return pageErr(400, "invalid_asset_name", "Invalid asset name")
    }
    return servePageAssetResponse(
      c.req.raw,
      c.env,
      resolved.access.page.id,
      assetPath,
      () => pageErr(404, "page_asset_not_found", "Page asset not found"),
      { kind: resolved.docType },
    )
  })
  .delete("/:id/assets/*", requireCommunityActor(), async (c) => {
    const ownerRateKey = actorOwnerId(c.get("actor")!)
    const rate = await checkRateLimit(c.env, "community:pageStateWrite", ownerRateKey)
    if (!rate.allowed) return pageRateLimit(rate.retryAfterSec)
    const startedAt = Date.now()
    const assetPath = extractSafeAssetSubpath(c.req.url)
    if (!assetPath || !isSafePageAssetPath(assetPath)) {
      return pageErr(400, "invalid_asset_path", "Invalid page asset path", PRIVATE_NO_STORE)
    }
    const resolved = await resolveBundleRouteAccess(c, getPrimaryDb(c.env.DB), {
      write: true,
      headers: PRIVATE_NO_STORE,
    })
    if (!resolved.ok) return resolved.response
    if (!isSafePageAssetPath(assetPath, resolved.policy.entryFileName)) {
      return pageErr(400, "invalid_asset_path", "Invalid page asset path", PRIVATE_NO_STORE)
    }
    if (!c.env.COMMUNITY_MEDIA) return noStorage(PRIVATE_NO_STORE)
    if (!(await deletePageAssetFromR2(c.env, resolved.access.page.id, assetPath, resolved.docType))) {
      return pageErr(404, "page_asset_not_found", "Page asset not found", PRIVATE_NO_STORE)
    }
    await purgeShareCache(c, resolved.access.page.publicShareToken)
    recordAssetOp(c.env, "page.asset_delete", resolved.docType, ownerRateKey, startedAt)
    return Response.json({ deleted: true, path: assetPath }, { headers: PRIVATE_NO_STORE })
  })
