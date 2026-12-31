import { createHash, randomBytes } from "node:crypto"
import {
  ALOOK_DOC_MAX_BYTES,
  AlookDocUpdateSchema,
  AlookPagePublicTokenSchema,
  AlookPageSharePatchSchema,
  AlookPageSourceSchema,
  deriveDocTitle,
  pageCoverContentType,
  readBoundedJsonRequest,
  PageTypeSchema,
  type AlookDocPageKind,
} from "@alook/shared"
import { queries } from "@alook/shared/db"
import { Hono } from "hono"
import { z } from "zod"
import { requireCommunityActor, requireHumanAuth } from "../middleware/auth"
import { recordAnalyticsEvent } from "../services/analytics"
import { resolveCanonicalEdgeCacheOrigin } from "../services/edge-cache-origin"
import { resolveLoopbackForwardedUrl } from "../services/html-preview-token"
import { getDb, getPrimaryDb } from "../services/db"
import {
  extractDocHeadings,
  markdownToDocJson,
  stripLeadingMatchingTitleHeading,
} from "@alook/shared/doc-markdown"
import {
  authorizeHouseholdBotPageMutation,
  buildDashboardCompositeEtag,
  buildSlideCompositeEtag,
  deleteDocFromR2,
  deletePageAssetsFromR2,
  headDocMetadataFromR2,
  headPageThemeCssFromR2,
  isDocBackedPageType,
  matchesIfNoneMatch,
  normalizeDocEtag,
  PAGE_ASSET_MAX_BYTES,
  pageAssetKey,
  purgePublicDocEdgeCache,
  readDocFromR2,
  readPageAssetFromR2,
  readPageCoverFromR2,
  readPageThemeCssFromR2,
  resolveDocAccess,
  SLIDES_MAX_ASSETS,
  writeDocToR2,
  writePageAssetToR2,
  writePageThemeCssToR2,
  type DocStorageEnv,
} from "@alook/shared/doc-storage"
import { sniffStickerImage } from "@alook/shared/community-meme"
import { pageCoverKey, readPageCoverBody } from "@alook/shared/page-cover"
import {
  registerDocBackedAttachment,
  registerPageArchive,
  updatePageArchive,
} from "@alook/shared/page-publish"
import { isSafeSlideAssetName } from "@alook/shared/slide-markdown"
import { SLIDE_THEME_CSS_MAX_BYTES } from "@alook/shared/slide-theme-css"
import {
  buildPublicShareUrl,
  fetchPageHost,
  invalidatePageHostAccess,
  issuePageViewer,
  pageHostOrigin,
  pageServiceAuthorized,
  syncPageHostPublicShare,
} from "@alook/shared/page-viewer"
import { checkRateLimit } from "../services/rate-limit"
import type { ApiCommunityActor, AppEnv } from "../types"
import { pagesInteractiveRoutes } from "./pages-interactive"
import { rateLimitExceededResponse, requireBotActor } from "./route-helpers"

function parsePageQuery<T>(
  reqUrl: string,
  schema: { safeParse: (input: unknown) => { success: true; data: T } | { success: false } },
  error: string,
  headers?: HeadersInit,
): [T, null] | [null, Response] {
  const parsed = schema.safeParse(Object.fromEntries(new URL(reqUrl).searchParams))
  return parsed.success ? [parsed.data, null] : [null, Response.json({ error }, { status: 400, headers })]
}

async function parsePageJsonBody<T>(
  req: Request,
  maxBytes: number,
  schema: { safeParse: (input: unknown) => { success: true; data: T } | { success: false } },
  error: string,
  headers?: HeadersInit,
  invalidBodyError?: string,
): Promise<[T, null] | [null, Response]> {
  const raw = await readBoundedJsonRequest(req, maxBytes)
  if (!raw.ok) return [null, Response.json({ error: invalidBodyError ?? error }, { status: 400, headers })]
  const parsed = schema.safeParse(raw.value)
  return parsed.success ? [parsed.data, null] : [null, Response.json({ error }, { status: 400, headers })]
}

const createPageBodySchema = z.strictObject({
  archiveAttachmentId: z.string().min(1).max(128),
  type: PageTypeSchema.optional(),
  title: z.string().trim().min(1).max(256).optional(),
})

const updatePageBodySchema = createPageBodySchema.omit({ type: true })

const ASSET_EXT_BY_MIME: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
}

const listPagesQuerySchema = z.strictObject({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  cursor: z.string().max(512).optional(),
})

const pageCursorSchema = z.strictObject({
  createdAt: z.string().min(1).max(64),
  id: z.string().min(1).max(128),
})

const publicResolveBodySchema = z.strictObject({
  token: AlookPagePublicTokenSchema,
})

function computeDocHttpEtag(type: string, etag: string, title: string, themeHash?: string | null): string {
  if (type === "slides") return buildSlideCompositeEtag(etag, themeHash)
  if (type === "dashboard") return buildDashboardCompositeEtag(etag, title)
  return etag
}

const PRIVATE_NO_STORE_HEADERS = { "Cache-Control": "private, no-store" }
const DOC_NO_CACHE_HEADERS = {
  "Cache-Control": "private, no-cache",
  "X-Content-Type-Options": "nosniff",
}

function buildHumanDocAst(
  actor: Pick<ApiCommunityActor, "kind">,
  markdown: string,
  title: string,
) {
  if (actor.kind !== "human") return {}
  const doc = stripLeadingMatchingTitleHeading(markdownToDocJson(markdown), title)
  return {
    doc,
    headings: extractDocHeadings(doc),
  }
}

function sharePayload(
  configuredOrigin: string | undefined,
  reqUrl: string,
  token: string | null,
  headers?: Headers,
) {
  return {
    canManage: true as const,
    publicAccess: token !== null,
    shareUrl: token
      ? buildPublicShareUrl(configuredOrigin, resolveLoopbackForwardedUrl(reqUrl, headers), token)
      : null,
  }
}

export async function servePageAssetResponse(
  req: Request,
  env: DocStorageEnv,
  pageId: string,
  name: string,
  cacheControl: string,
  notFoundResponse: () => Response,
): Promise<Response> {
  const ifNoneMatch = req.headers.get("if-none-match")
  const asset = await readPageAssetFromR2(env, pageId, name, ifNoneMatch)
  if (!asset) return notFoundResponse()
  const headers: Record<string, string> = {
    "Content-Type": asset.contentType,
    "Cache-Control": cacheControl,
    "X-Content-Type-Options": "nosniff",
    ...(asset.etag ? { ETag: `"${asset.etag}"` } : {}),
  }
  if (asset.notModified || matchesIfNoneMatch(ifNoneMatch, asset.etag)) {
    await asset.body?.cancel().catch(() => {})
    return new Response(null, { status: 304, headers })
  }
  if (typeof asset.size === "number") {
    headers["Content-Length"] = String(asset.size)
  }
  if (asset.body) {
    return new Response(asset.body, { status: 200, headers })
  }
  const buffer = await asset.arrayBuffer()
  if (!headers["Content-Length"]) {
    headers["Content-Length"] = String(buffer.byteLength)
  }
  return new Response(buffer, { status: 200, headers })
}

const SLIDES_ASSET_REF_RE = /(?:\.\/)?assets\/([A-Za-z0-9][A-Za-z0-9._-]{0,127}\.(?:png|jpe?g|webp|gif))/gi
const SLIDES_ORPHAN_GRACE_MS = 5 * 60 * 1000

async function pruneOrphanSlidesAssetsOnCap(
  env: AppEnv["Bindings"],
  pageId: string,
  assetPrefix: string,
  firstPage: R2Objects,
): Promise<number> {
  const bucket = env.COMMUNITY_MEDIA
  if (!bucket) return firstPage.objects.length
  const doc = await readDocFromR2(env, pageId)
  const referenced = new Set<string>()
  if (doc?.markdown) {
    for (const match of doc.markdown.matchAll(SLIDES_ASSET_REF_RE)) {
      const name = match[1]
      if (name && isSafeSlideAssetName(name)) referenced.add(name)
    }
  }
  const allObjects = [...firstPage.objects]
  let cursor = firstPage.truncated ? firstPage.cursor : undefined
  for (let page = 0; cursor && page < 5; page += 1) {
    const next = await bucket.list({ prefix: assetPrefix, limit: 200, cursor })
    allObjects.push(...next.objects)
    cursor = next.truncated ? next.cursor : undefined
  }
  const cutoffMs = Date.now() - SLIDES_ORPHAN_GRACE_MS
  const orphanKeys: string[] = []
  for (const obj of allObjects) {
    const name = obj.key.slice(assetPrefix.length)
    if (referenced.has(name)) continue
    if (obj.uploaded instanceof Date && obj.uploaded.getTime() > cutoffMs) continue
    orphanKeys.push(obj.key)
  }
  if (orphanKeys.length > 0) {
    for (let i = 0; i < orphanKeys.length; i += 1000) {
      await bucket.delete(orphanKeys.slice(i, i + 1000))
    }
  }
  return allObjects.length - orphanKeys.length + (cursor ? SLIDES_MAX_ASSETS : 0)
}

export const pagesRoutes = new Hono<AppEnv>()
  .get("/", requireCommunityActor(), async (c) => {
    const actor = c.get("actor")!
    const ownerUserId = actor.kind === "bot" ? actor.ownerUserId : actor.userId
    const [params, paramsErr] = parsePageQuery(c.req.url, listPagesQuerySchema, "Invalid Page list query")
    if (paramsErr) return paramsErr
    let cursor: z.infer<typeof pageCursorSchema> | undefined
    if (params.cursor) {
      try {
        cursor = pageCursorSchema.parse(
          JSON.parse(Buffer.from(params.cursor, "base64url").toString("utf8")),
        )
      } catch {
        return Response.json({ error: "Invalid Page cursor" }, { status: 400 })
      }
    }
    const result = await queries.communityPage.listOwnedPages(getDb(c.env.DB), ownerUserId, {
      limit: params.limit,
      cursor,
    })
    return Response.json(
      {
        ...result,
        ...(result.nextCursor
          ? { nextCursor: Buffer.from(JSON.stringify(result.nextCursor)).toString("base64url") }
          : {}),
      },
      { headers: PRIVATE_NO_STORE_HEADERS },
    )
  })
  .post("/", requireCommunityActor(), async (c) => {
    const gate = requireBotActor(c.get("actor")!)
    if (!gate.ok) return gate.response
    const agent = gate.bot
    const rate = await checkRateLimit(c.env, "community:upload", agent.ownerUserId)
    if (!rate.allowed) return rateLimitExceededResponse(rate.retryAfterSec, "rate limited", PRIVATE_NO_STORE_HEADERS)
    const [body, bodyErr] = await parsePageJsonBody(c.req.raw, 2048, createPageBodySchema, "Invalid Page archive")
    if (bodyErr) return bodyErr
    const db = getPrimaryDb(c.env.DB)
    const startedAt = Date.now()
    const pubOpts = { requiredUploadScope: "bot" as const }
    const result = body.type && isDocBackedPageType(body.type)
      ? await registerDocBackedAttachment(
          db, c.env, agent.ownerUserId, agent.userId, body.archiveAttachmentId, body.type, body.title, pubOpts,
        )
      : await registerPageArchive(
          db,
          c.env,
          agent.ownerUserId,
          agent.userId,
          body.archiveAttachmentId,
          body.title,
          { ...pubOpts, ...(body.type ? { type: body.type } : {}) },
        )
    const responseHeaders: Record<string, string> = { ...PRIVATE_NO_STORE_HEADERS }
    if (result.ok && "etag" in result && result.etag) {
      responseHeaders.ETag = `"${result.etag}"`
    }
    if (result.ok) {
      recordAnalyticsEvent(c.env, {
        kind: "operation",
        name: "page.upload",
        actorId: agent.ownerUserId,
        surface: result.page.type,
        target: "page_upload",
        outcome: "ok",
        durationMs: Date.now() - startedAt,
      })
    } else {
      const errorCode = "code" in result && typeof result.code === "string" && result.code
        ? result.code.toLowerCase()
        : `http_${result.status}`
      recordAnalyticsEvent(c.env, {
        kind: "operation",
        name: "page.upload",
        actorId: agent.ownerUserId,
        surface: body.type ?? "page",
        target: "page_upload",
        outcome: "error",
        errorCode,
        durationMs: Date.now() - startedAt,
      })
    }
    return Response.json(
      result.ok
        ? result.page
        : {
            error: result.error,
            ...("code" in result && result.code ? { code: result.code } : {}),
            ...("hint" in result && result.hint ? { hint: result.hint } : {}),
            ...("limit" in result && result.limit !== undefined ? { limit: result.limit } : {}),
            ...("ownedCount" in result && result.ownedCount !== undefined
              ? { ownedCount: result.ownedCount }
              : {}),
          },
      { status: result.ok ? 201 : result.status, headers: responseHeaders },
    )
  })
  .put("/:id", requireCommunityActor(), async (c) => {
    const gate = requireBotActor(c.get("actor")!)
    if (!gate.ok) return gate.response
    const agent = gate.bot
    const rate = await checkRateLimit(c.env, "community:upload", agent.ownerUserId)
    if (!rate.allowed) return rateLimitExceededResponse(rate.retryAfterSec, "rate limited", PRIVATE_NO_STORE_HEADERS)
    const [body, bodyErr] = await parsePageJsonBody(c.req.raw, 2048, updatePageBodySchema, "Invalid Page archive", PRIVATE_NO_STORE_HEADERS)
    if (bodyErr) return bodyErr
    const db = getPrimaryDb(c.env.DB)
    const result = await updatePageArchive(
      db,
      c.env,
      agent.ownerUserId,
      agent.userId,
      c.req.param("id"),
      body.archiveAttachmentId,
      body.title,
      { requiredUploadScope: "bot" },
    )
    return Response.json(
      result.ok
        ? result.page
        : {
            error: result.error,
            ...("code" in result && result.code ? { code: result.code } : {}),
            ...("hint" in result && result.hint ? { hint: result.hint } : {}),
          },
      { status: result.ok ? 200 : result.status, headers: PRIVATE_NO_STORE_HEADERS },
    )
  })
  .post("/public-resolve", async (c) => {
    if (!pageServiceAuthorized(c.req.raw, c.env.ALOOK_PAGE_SERVICE_KEY)) {
      return Response.json({ error: "Unauthorized" }, { status: 401, headers: PRIVATE_NO_STORE_HEADERS })
    }
    const [body, bodyErr] = await parsePageJsonBody(c.req.raw, 2048, publicResolveBodySchema, "Invalid public share token", PRIVATE_NO_STORE_HEADERS)
    if (bodyErr) return bodyErr
    const readDb = getDb(c.env.DB)
    const primaryDb = getPrimaryDb(c.env.DB)
    let page = await queries.communityPage.getPageByPublicShareToken(readDb, body.token)
    if ((!page || !page.publicShareToken) && primaryDb !== readDb) {
      page = await queries.communityPage.getPageByPublicShareToken(primaryDb, body.token)
    }
    if (!page || !page.publicShareToken) {
      return Response.json(
        { error: "Page not found" },
        { status: 404, headers: PRIVATE_NO_STORE_HEADERS },
      )
    }
    const publicTokenHash = await queries.communityPage.publicShareTokenHash(page.publicShareToken)
    return Response.json(
      {
        artifactId: page.artifactId,
        title: page.title,
        type: page.type,
        publicTokenHash,
      },
      { headers: PRIVATE_NO_STORE_HEADERS },
    )
  })
  .delete("/:id", requireCommunityActor(), async (c) => {
    const actor = c.get("actor")!
    const pageId = c.req.param("id")
    const ownerUserId = actor.kind === "bot" ? actor.ownerUserId : actor.userId
    const rate = await checkRateLimit(c.env, "community:pageStateWrite", ownerUserId)
    if (!rate.allowed) return rateLimitExceededResponse(rate.retryAfterSec, "rate limited", PRIVATE_NO_STORE_HEADERS)
    const db = getPrimaryDb(c.env.DB)
    const page = await queries.communityPage.getOwnedPage(db, pageId, ownerUserId)
    if (!page) {
      const cover = await c.env.COMMUNITY_MEDIA?.head(pageCoverKey(pageId))
      const coverOwner = cover?.customMetadata?.ownerId
      const ownsCover =
        coverOwner === ownerUserId || (actor.kind === "bot" && coverOwner === actor.userId)
      if (!ownsCover) {
        return Response.json({ error: "Page not found" }, { status: 404 })
      }
      await c.env.COMMUNITY_MEDIA!.delete(pageCoverKey(pageId))
      return Response.json({ deleted: true }, { headers: PRIVATE_NO_STORE_HEADERS })
    }
    if (actor.kind === "bot") {
      const mutAuth = await authorizeHouseholdBotPageMutation(db, page.id, actor.userId)
      if (!mutAuth.ok) {
        return Response.json({ error: mutAuth.error }, { status: 403, headers: PRIVATE_NO_STORE_HEADERS })
      }
    }
    if (!c.env.COMMUNITY_MEDIA) {
      return Response.json({ error: "Page cover storage unavailable" }, { status: 503 })
    }
    if (isDocBackedPageType(page.type)) {
      try {
        await deleteDocFromR2(c.env, page.id)
        await c.env.COMMUNITY_MEDIA.delete(pageCoverKey(page.id))
        if (page.type === "slides") {
          await deletePageAssetsFromR2(c.env, page.id)
        }
        const cacheOrigin = resolveCanonicalEdgeCacheOrigin(c.env, { requestUrl: c.req.url })
        await purgePublicDocEdgeCache(cacheOrigin, page.publicShareToken)
        await queries.communityBotPrivateInbox.deletePendingPrivateInboxEventsForSource(db, "page", page.id)
        await queries.communityPage.deleteOwnedPage(db, page.id, ownerUserId)
        return Response.json({ deleted: true }, { headers: PRIVATE_NO_STORE_HEADERS })
      } catch {
        return Response.json({ error: "Doc deletion failed; retry" }, { status: 503 })
      }
    }
    const origin = pageHostOrigin(c.env.ALOOK_PAGE_ORIGIN)
    if (
      !origin
      || !c.env.ALOOK_PAGE_HOST
      || !c.env.ALOOK_PAGE_SERVICE_KEY
      || Buffer.byteLength(c.env.ALOOK_PAGE_SERVICE_KEY) < 32
    ) {
      return Response.json({ error: "Page host unavailable" }, { status: 503 })
    }
    try {
      const headers: Record<string, string> = {
        authorization: `Bearer ${c.env.ALOOK_PAGE_SERVICE_KEY}`,
        "x-alook-subject": page.ownerUserId,
        ...(page.botId && page.botId !== page.ownerUserId
          ? { "x-alook-legacy-subject": page.botId }
          : {}),
      }
      const response = await fetchPageHost(
        c.env.ALOOK_PAGE_HOST,
        origin,
        `/alook/resources/${page.artifactId}`,
        {
          method: "DELETE",
          headers,
          signal: AbortSignal.timeout(30_000),
        },
        c.env.NODE_ENV,
      )
      await response.body?.cancel()
      if (!response.ok) {
        return Response.json({ error: "Page deletion failed; retry" }, { status: 503 })
      }
      await c.env.COMMUNITY_MEDIA.delete(pageCoverKey(page.id))
      await queries.communityBotPrivateInbox.deletePendingPrivateInboxEventsForSource(db, "page", page.id)
      await queries.communityPage.deleteOwnedPage(db, page.id, ownerUserId)
      await c.env.COMMUNITY_MEDIA.delete(pageCoverKey(page.id))
      return Response.json({ deleted: true }, { headers: PRIVATE_NO_STORE_HEADERS })
    } catch {
      return Response.json({ error: "Page deletion failed; retry" }, { status: 503 })
    }
  })
  .get("/:id/doc", requireCommunityActor(), async (c) => {
    const actor = c.get("actor")!
    const pageId = c.req.param("id")
    const [source, sourceErr] = parsePageQuery(c.req.url, AlookPageSourceSchema, "Invalid Doc source", DOC_NO_CACHE_HEADERS)
    if (sourceErr) return sourceErr
    const readDb = getDb(c.env.DB)
    const primaryDb = getPrimaryDb(c.env.DB)
    const access = await resolveDocAccess(
      readDb,
      pageId,
      actor,
      source.sourceMessageId,
      primaryDb,
    )
    if (!access) {
      return Response.json({ error: "Doc not found" }, { status: 404, headers: DOC_NO_CACHE_HEADERS })
    }
    if (!c.env.COMMUNITY_MEDIA) {
      return Response.json({ error: "Doc storage unavailable" }, { status: 503, headers: DOC_NO_CACHE_HEADERS })
    }
    const ifNoneMatch = c.req.header("if-none-match")
    let themeHead: { sha256: string } | null = null
    if (ifNoneMatch) {
      const [head, th] = await Promise.all([
        headDocMetadataFromR2(c.env, access.page.id),
        access.page.type === "slides" ? headPageThemeCssFromR2(c.env, access.page.id) : Promise.resolve(null),
      ])
      if (!head) {
        return Response.json({ error: "Doc content not found" }, { status: 404, headers: DOC_NO_CACHE_HEADERS })
      }
      themeHead = th
      const headEtag = computeDocHttpEtag(access.page.type, head.etag, access.page.title, themeHead?.sha256)
      if (matchesIfNoneMatch(ifNoneMatch, headEtag)) {
        return new Response(null, { status: 304, headers: { ...DOC_NO_CACHE_HEADERS, ETag: `"${headEtag}"` } })
      }
    }
    const [stored, fetchedThemeHead] = await Promise.all([
      readDocFromR2(c.env, access.page.id),
      access.page.type === "slides" && !ifNoneMatch
        ? headPageThemeCssFromR2(c.env, access.page.id)
        : Promise.resolve(themeHead),
    ])
    if (!stored) {
      return Response.json({ error: "Doc content not found" }, { status: 404, headers: DOC_NO_CACHE_HEADERS })
    }
    themeHead = fetchedThemeHead
    const httpEtag = computeDocHttpEtag(access.page.type, stored.etag, access.page.title, themeHead?.sha256)
    const quotedEtag = `"${httpEtag}"`
    if (ifNoneMatch && matchesIfNoneMatch(ifNoneMatch, httpEtag)) {
      return new Response(null, { status: 304, headers: { ...DOC_NO_CACHE_HEADERS, ETag: quotedEtag } })
    }
    const themeCss = access.page.type === "slides" && themeHead
      ? await readPageThemeCssFromR2(c.env, access.page.id)
      : null
    return Response.json(
      {
        id: access.page.id,
        type: access.page.type as AlookDocPageKind,
        title: access.page.title,
        markdown: stored.markdown,
        ...(access.page.type === "docs" ? buildHumanDocAst(actor, stored.markdown, access.page.title) : {}),
        ...(themeCss ? { themeCss } : {}),
        etag: access.page.type === "dashboard" ? httpEtag : stored.etag,
        ...(stored.excerpt ? { excerpt: stored.excerpt } : {}),
        updatedAt: stored.updatedAt ?? access.page.createdAt,
        ...(stored.updatedBy ? { updatedBy: stored.updatedBy } : {}),
        canEdit: access.canEdit,
        canManageShare: access.canManageShare,
      },
      { headers: { ...DOC_NO_CACHE_HEADERS, ETag: quotedEtag } },
    )
  })
  .put("/:id/doc", requireCommunityActor(), async (c) => {
    const actor = c.get("actor")!
    const ownerRateKey = actor.kind === "human" ? actor.userId : actor.ownerUserId
    const rate = await checkRateLimit(c.env, "community:pageStateWrite", ownerRateKey)
    if (!rate.allowed) return rateLimitExceededResponse(rate.retryAfterSec, "rate limited", DOC_NO_CACHE_HEADERS)
    const pageId = c.req.param("id")
    const [source, sourceErr] = parsePageQuery(c.req.url, AlookPageSourceSchema, "Invalid Doc source", DOC_NO_CACHE_HEADERS)
    if (sourceErr) return sourceErr
    const [body, bodyErr] = await parsePageJsonBody(
      c.req.raw,
      ALOOK_DOC_MAX_BYTES + 80 * 1024,
      AlookDocUpdateSchema,
      "Invalid Doc update payload",
      DOC_NO_CACHE_HEADERS,
      "Doc payload too large or invalid",
    )
    if (bodyErr) return bodyErr
    const primaryDb = getPrimaryDb(c.env.DB)
    const access = await resolveDocAccess(
      primaryDb,
      pageId,
      actor,
      source.sourceMessageId,
    )
    if (!access) {
      return Response.json({ error: "Doc not found" }, { status: 404, headers: DOC_NO_CACHE_HEADERS })
    }
    if (!access.canEdit) {
      return Response.json(
        { error: access.writeDeniedError ?? "Read-only access to this Doc" },
        { status: 403, headers: DOC_NO_CACHE_HEADERS },
      )
    }
    if (access.page.type === "dashboard" && body.themeCss !== undefined) {
      return Response.json(
        { error: "themeCss is only supported for Slides" },
        { status: 400, headers: DOC_NO_CACHE_HEADERS },
      )
    }
    if (access.page.type === "slides" && typeof body.themeCss === "string") {
      if (new TextEncoder().encode(body.themeCss).byteLength > SLIDE_THEME_CSS_MAX_BYTES) {
        return Response.json({ error: "theme.css exceeds 64 KiB limit" }, { status: 400, headers: DOC_NO_CACHE_HEADERS })
      }
    }
    const docType = access.page.type as AlookDocPageKind
    const nextTitle = docType === "dashboard"
      ? (body.title ?? access.page.title)
      : (body.title ?? deriveDocTitle(body.markdown, access.page.title))
    const rawIfMatch = normalizeDocEtag(body.ifMatch)
    const dashTitleSuffix = buildDashboardCompositeEtag("", access.page.title)
    const effectiveIfMatch = docType === "dashboard"
      && rawIfMatch.length > dashTitleSuffix.length
      && rawIfMatch.endsWith(dashTitleSuffix)
      ? rawIfMatch.slice(0, -dashTitleSuffix.length)
      : body.ifMatch
    const written = await writeDocToR2(c.env, {
      pageId: access.page.id,
      ownerUserId: access.page.ownerUserId,
      markdown: body.markdown,
      title: nextTitle,
      updatedBy: actor.userId,
      ifMatch: effectiveIfMatch,
      type: docType,
    })
    if (!written.ok) {
      if (written.status === 409) {
        const currentThemeCss = access.page.type === "slides" && written.current
          ? await readPageThemeCssFromR2(c.env, access.page.id)
          : null
        return Response.json(
          {
            error: written.error,
            code: "DOC_ETAG_CONFLICT" as const,
            ...(written.current
              ? {
                  current: {
                    title: written.current.title ?? access.page.title,
                    markdown: written.current.markdown,
                    ...(access.page.type === "docs"
                      ? buildHumanDocAst(
                          actor,
                          written.current.markdown,
                          written.current.title ?? access.page.title,
                        )
                      : {}),
                    ...(currentThemeCss ? { themeCss: currentThemeCss } : {}),
                    etag: access.page.type === "dashboard"
                      ? buildDashboardCompositeEtag(written.current.etag, written.current.title ?? access.page.title)
                      : written.current.etag,
                    updatedAt: written.current.updatedAt ?? access.page.createdAt,
                    ...(written.current.updatedBy ? { updatedBy: written.current.updatedBy } : {}),
                  },
                }
              : {}),
          },
          { status: 409, headers: DOC_NO_CACHE_HEADERS },
        )
      }
      return Response.json(
        { error: written.error },
        { status: written.status, headers: DOC_NO_CACHE_HEADERS },
      )
    }

    let resolvedThemeCss: string | null = null
    let themeSha256: string | null = null
    if (access.page.type === "slides") {
      if (body.themeCss !== undefined) {
        const themeSaved = await writePageThemeCssToR2(c.env, {
          pageId: access.page.id,
          ownerUserId: access.page.ownerUserId,
          css: body.themeCss,
        })
        if (!themeSaved.ok) {
          return Response.json({ error: themeSaved.error }, { status: themeSaved.status, headers: DOC_NO_CACHE_HEADERS })
        }
        resolvedThemeCss = body.themeCss || null
        themeSha256 = themeSaved.sha256
      } else {
        const [css, head] = await Promise.all([
          readPageThemeCssFromR2(c.env, access.page.id),
          headPageThemeCssFromR2(c.env, access.page.id),
        ])
        resolvedThemeCss = css
        themeSha256 = head?.sha256 ?? null
      }
    }

    let publicShareToken = access.page.publicShareToken
    if (written.title !== access.page.title) {
      const updatedRow = await queries.communityPage.updatePageTitle(primaryDb, access.page.id, written.title)
      if (updatedRow) {
        publicShareToken = updatedRow.publicShareToken
      }
    }
    if (publicShareToken) {
      const cacheOrigin = resolveCanonicalEdgeCacheOrigin(c.env, { requestUrl: c.req.url })
      await purgePublicDocEdgeCache(cacheOrigin, publicShareToken)
    }
    const httpEtag = computeDocHttpEtag(docType, written.etag, written.title, themeSha256)

    return Response.json(
      {
        id: access.page.id,
        type: docType,
        title: written.title,
        markdown: body.markdown,
        ...(access.page.type === "docs" ? buildHumanDocAst(actor, body.markdown, written.title) : {}),
        ...(resolvedThemeCss ? { themeCss: resolvedThemeCss } : {}),
        etag: docType === "dashboard" ? httpEtag : written.etag,
        ...(written.excerpt ? { excerpt: written.excerpt } : {}),
        updatedAt: written.updatedAt,
        updatedBy: written.updatedBy,
        canEdit: access.canEdit,
        canManageShare: access.canManageShare,
      },
      { headers: { ...DOC_NO_CACHE_HEADERS, ETag: `"${httpEtag}"` } },
    )
  })
  .post("/:id/assets", requireCommunityActor(), async (c) => {
    const actor = c.get("actor")!
    const ownerRateKey = actor.kind === "human" ? actor.userId : actor.ownerUserId
    const rate = await checkRateLimit(c.env, "community:upload", ownerRateKey)
    if (!rate.allowed) return rateLimitExceededResponse(rate.retryAfterSec, "rate limited", DOC_NO_CACHE_HEADERS)
    const pageId = c.req.param("id")
    const [source, sourceErr] = parsePageQuery(c.req.url, AlookPageSourceSchema, "Invalid Page source", DOC_NO_CACHE_HEADERS)
    if (sourceErr) return sourceErr
    const access = await resolveDocAccess(getPrimaryDb(c.env.DB), pageId, actor, source.sourceMessageId)
    if (!access) return Response.json({ error: "Page not found" }, { status: 404, headers: DOC_NO_CACHE_HEADERS })
    if (access.page.type !== "slides") return Response.json({ error: "Assets are only supported for Slides" }, { status: 400, headers: DOC_NO_CACHE_HEADERS })
    if (!access.canEdit) {
      return Response.json(
        { error: access.writeDeniedError ?? "Read-only access to this Page" },
        { status: 403, headers: DOC_NO_CACHE_HEADERS },
      )
    }
    if (!c.env.COMMUNITY_MEDIA) return Response.json({ error: "Page asset storage unavailable" }, { status: 503, headers: DOC_NO_CACHE_HEADERS })
    const body = await readPageCoverBody(c.req.raw, PAGE_ASSET_MAX_BYTES)
    if (!body.ok) return Response.json({ error: "Asset must be at most 5 MiB" }, { status: body.status, headers: DOC_NO_CACHE_HEADERS })
    const sniffed = sniffStickerImage(body.bytes)
    if (!sniffed) return Response.json({ error: "A PNG, JPEG, WebP, or GIF image is required" }, { status: 415, headers: DOC_NO_CACHE_HEADERS })
    const hash = createHash("sha256").update(body.bytes).digest("hex").slice(0, 16)
    const name = `${hash}.${ASSET_EXT_BY_MIME[sniffed.contentType] ?? "png"}`
    const existing = await c.env.COMMUNITY_MEDIA.head(pageAssetKey(access.page.id, name))
    if (!existing) {
      const assetPrefix = `pages/${access.page.id}/assets/`
      const listed = await c.env.COMMUNITY_MEDIA.list({ prefix: assetPrefix, limit: SLIDES_MAX_ASSETS })
      if (listed.objects.length >= SLIDES_MAX_ASSETS || listed.truncated) {
        const remaining = await pruneOrphanSlidesAssetsOnCap(c.env, access.page.id, assetPrefix, listed)
        if (remaining >= SLIDES_MAX_ASSETS) {
          return Response.json(
            { error: "Slides deck reached maximum asset limit", code: "PAGE_ASSET_LIMIT_REACHED", limit: SLIDES_MAX_ASSETS },
            { status: 409, headers: DOC_NO_CACHE_HEADERS },
          )
        }
      }
      const saved = await writePageAssetToR2(c.env, {
        pageId: access.page.id,
        ownerUserId: access.page.ownerUserId,
        name,
        bytes: body.bytes,
        contentType: sniffed.contentType,
      })
      if (!saved.ok) return Response.json({ error: saved.error }, { status: saved.status, headers: DOC_NO_CACHE_HEADERS })
    }
    return Response.json(
      {
        path: `./assets/${name}`,
        name,
        contentType: sniffed.contentType,
        size: body.bytes.byteLength,
        url: `/api/community/pages/${encodeURIComponent(access.page.id)}/assets/${encodeURIComponent(name)}`,
      },
      { status: 201, headers: PRIVATE_NO_STORE_HEADERS },
    )
  })
  .get("/:id/assets/:name", requireCommunityActor(), async (c) => {
    const actor = c.get("actor")!
    const pageId = c.req.param("id")
    const name = c.req.param("name")
    if (!isSafeSlideAssetName(name)) return Response.json({ error: "Invalid asset name" }, { status: 400, headers: DOC_NO_CACHE_HEADERS })
    const [source, sourceErr] = parsePageQuery(c.req.url, AlookPageSourceSchema, "Invalid Page source", DOC_NO_CACHE_HEADERS)
    if (sourceErr) return sourceErr
    const access = await resolveDocAccess(getDb(c.env.DB), pageId, actor, source.sourceMessageId, getPrimaryDb(c.env.DB))
    if (!access || access.page.type !== "slides") return Response.json({ error: "Page asset not found" }, { status: 404, headers: DOC_NO_CACHE_HEADERS })
    return servePageAssetResponse(
      c.req.raw,
      c.env,
      access.page.id,
      name,
      "private, max-age=31536000, immutable",
      () => Response.json({ error: "Page asset not found" }, { status: 404, headers: DOC_NO_CACHE_HEADERS }),
    )
  })
  .get("/:id/cover", requireCommunityActor(), async (c) => {
    const actor = c.get("actor")!
    const pageId = c.req.param("id")
    const failure = (status: number, error: string) =>
      Response.json({ error }, { status, headers: DOC_NO_CACHE_HEADERS })
    const [source, sourceErr] = parsePageQuery(c.req.url, AlookPageSourceSchema, "Invalid Page source", DOC_NO_CACHE_HEADERS)
    if (sourceErr) return sourceErr
    const findPage = async (targetDb: ReturnType<typeof getDb>) =>
      source.sourceMessageId
        ? await queries.communityPage.getReadablePage(targetDb, pageId, actor.userId, source.sourceMessageId)
        : await queries.communityPage.getReadableResource(targetDb, pageId, actor.userId)
    const page = (await findPage(getDb(c.env.DB))) ?? (await findPage(getPrimaryDb(c.env.DB)))
    if (!page || page.type === "docs" || page.type === "dashboard") {
      return failure(404, "Page cover not found")
    }
    if (!c.env.COMMUNITY_MEDIA) return failure(503, "Page cover storage unavailable")
    const ifNoneMatch = c.req.header("if-none-match")
    const image = await readPageCoverFromR2(c.env, pageCoverKey(page.id), ifNoneMatch)
    if (!image) return failure(404, "Page cover not found")
    const headers: Record<string, string> = {
      ...DOC_NO_CACHE_HEADERS,
      "Content-Type": image.contentType,
      ...(image.etag ? { ETag: `"${image.etag}"` } : {}),
    }
    if (image.notModified || matchesIfNoneMatch(ifNoneMatch, image.etag)) {
      await image.body?.cancel().catch(() => undefined)
      return new Response(null, { status: 304, headers })
    }
    return new Response(image.body ?? (await image.arrayBuffer()), { headers })
  })
  .put("/:id/cover", requireCommunityActor(), async (c) => {
    const gate = requireBotActor(c.get("actor")!)
    if (!gate.ok) return gate.response
    const agent = gate.bot
    const rate = await checkRateLimit(c.env, "community:upload", agent.ownerUserId)
    if (!rate.allowed) return rateLimitExceededResponse(rate.retryAfterSec, "rate limited", DOC_NO_CACHE_HEADERS)
    const pageId = c.req.param("id")
    const failure = (status: number, error: string) =>
      Response.json({ error }, { status, headers: DOC_NO_CACHE_HEADERS })
    const db = getPrimaryDb(c.env.DB)
    const ownerUserId = agent.ownerUserId
    const page = await queries.communityPage.getOwnedPage(db, pageId, ownerUserId)
    if (!page) return failure(404, "Page not found")
    const mutAuth = await authorizeHouseholdBotPageMutation(db, page.id, agent.userId)
    if (!mutAuth.ok) return failure(403, mutAuth.error)
    if (page.type === "docs" || page.type === "dashboard") {
      const msg = page.type === "dashboard"
        ? "Covers are not supported for Dashboards"
        : "Covers are not supported for Markdown Docs"
      return failure(400, msg)
    }
    if (!c.env.COMMUNITY_MEDIA) return failure(503, "Page cover storage unavailable")
    const body = await readPageCoverBody(c.req.raw)
    if (!body.ok) return failure(body.status, "Page cover must be at most 2 MiB")
    const contentType = pageCoverContentType(body.bytes)
    if (
      !contentType
      || c.req.header("content-type")?.split(";")[0]?.trim().toLowerCase() !== contentType
    ) {
      return failure(415, "A PNG, JPEG or WebP Page cover is required")
    }
    const sha256 = createHash("sha256").update(body.bytes).digest("hex")
    await c.env.COMMUNITY_MEDIA.put(pageCoverKey(page.id), body.bytes, {
      httpMetadata: { contentType },
      customMetadata: { ownerId: ownerUserId, sha256 },
    })
    if (!(await queries.communityPage.getOwnedPage(db, page.id, ownerUserId))) {
      await c.env.COMMUNITY_MEDIA.delete(pageCoverKey(page.id))
      return failure(404, "Page not found")
    }
    return Response.json({ id: page.id, etag: `"${sha256}"` }, { headers: DOC_NO_CACHE_HEADERS })
  })
  .get("/:id/share", requireHumanAuth(), async (c) => {
    const human = c.get("humanAuth")!
    const pageId = c.req.param("id")
    const page = await queries.communityPage.getOwnedPage(getPrimaryDb(c.env.DB), pageId, human.userId)
    if (!page) {
      return Response.json({ error: "Page not found" }, { status: 404, headers: PRIVATE_NO_STORE_HEADERS })
    }
    return Response.json(
      sharePayload(
        c.env.ALOOK_PUBLIC_SHARE_ORIGIN,
        c.req.url,
        page.publicShareToken,
        c.req.raw.headers,
      ),
      { headers: PRIVATE_NO_STORE_HEADERS },
    )
  })
  .patch("/:id/share", requireHumanAuth(), async (c) => {
    const human = c.get("humanAuth")!
    const rate = await checkRateLimit(c.env, "community:pageStateWrite", human.userId)
    if (!rate.allowed) return rateLimitExceededResponse(rate.retryAfterSec, "rate limited", PRIVATE_NO_STORE_HEADERS)
    const pageId = c.req.param("id")
    const [body, bodyErr] = await parsePageJsonBody(c.req.raw, 1024, AlookPageSharePatchSchema, "Invalid Page share setting", PRIVATE_NO_STORE_HEADERS)
    if (bodyErr) return bodyErr
    const db = getPrimaryDb(c.env.DB)
    const existing = await queries.communityPage.getOwnedPage(db, pageId, human.userId)
    if (!existing) {
      return Response.json({ error: "Page not found" }, { status: 404, headers: PRIVATE_NO_STORE_HEADERS })
    }
    const revokingStaticShare = !body.publicAccess && !isDocBackedPageType(existing.type)
    const prevTokenHash =
      revokingStaticShare && existing.publicShareToken
        ? await queries.communityPage.publicShareTokenHash(existing.publicShareToken)
        : undefined
    const nextToken = body.publicAccess ? randomBytes(32).toString("base64url") : null
    const updated = await queries.communityPage.setPagePublicShareToken(db, pageId, human.userId, nextToken)
    if (!updated) {
      return Response.json({ error: "Page not found" }, { status: 404, headers: PRIVATE_NO_STORE_HEADERS })
    }
    if (revokingStaticShare) {
      const invalidated = await invalidatePageHostAccess(c.env, updated.artifactId, prevTokenHash)
      if (!invalidated) {
        if (existing.publicShareToken) {
          await queries.communityPage.setPagePublicShareToken(
            db,
            pageId,
            human.userId,
            existing.publicShareToken,
          )
        }
        return Response.json(
          { error: "Failed to revoke public share" },
          { status: 503, headers: PRIVATE_NO_STORE_HEADERS },
        )
      }
    } else if (isDocBackedPageType(existing.type)) {
      if (!body.publicAccess && existing.publicShareToken) {
        const cacheOrigin = resolveCanonicalEdgeCacheOrigin(c.env, { requestUrl: c.req.url })
        await purgePublicDocEdgeCache(cacheOrigin, existing.publicShareToken)
      }
    } else if (body.publicAccess && updated.publicShareToken) {
      const tokenHash = await queries.communityPage.publicShareTokenHash(updated.publicShareToken)
      const synced = await syncPageHostPublicShare(c.env, updated.artifactId, tokenHash)
      if (!synced) {
        await queries.communityPage.setPagePublicShareToken(db, pageId, human.userId, existing.publicShareToken)
        return Response.json(
          { error: "Failed to sync public share" },
          { status: 503, headers: PRIVATE_NO_STORE_HEADERS },
        )
      }
    }
    return Response.json(
      sharePayload(
        c.env.ALOOK_PUBLIC_SHARE_ORIGIN,
        c.req.url,
        updated.publicShareToken,
        c.req.raw.headers,
      ),
      { headers: PRIVATE_NO_STORE_HEADERS },
    )
  })
  .route("/", pagesInteractiveRoutes)
  .post("/:id/viewer-token", requireHumanAuth(), async (c) => {
    const human = c.get("humanAuth")!
    const pageId = c.req.param("id")
    const origin = pageHostOrigin(c.env.ALOOK_PAGE_ORIGIN)
    if (
      !origin
      || !c.env.ALOOK_PAGE_SERVICE_KEY
      || Buffer.byteLength(c.env.ALOOK_PAGE_SERVICE_KEY) < 32
    ) {
      return Response.json({ error: "Page host unavailable" }, { status: 503 })
    }
    const rate = await checkRateLimit(c.env, "community:pageOpen", human.userId)
    if (!rate.allowed) {
      return rateLimitExceededResponse(rate.retryAfterSec, "Too many Page opens")
    }
    const raw = await readBoundedJsonRequest(c.req.raw, 2048)
    const body = AlookPageSourceSchema.safeParse(raw.ok ? raw.value : null)
    if (!body.success) {
      return Response.json({ error: "Invalid Page source" }, { status: 400 })
    }
    const readDb = getDb(c.env.DB)
    const primaryDb = getPrimaryDb(c.env.DB)
    const result = await issuePageViewer(
      readDb,
      pageId,
      human.userId,
      origin,
      Date.now(),
      body.data.sourceMessageId,
      {
        serviceKey: c.env.ALOOK_PAGE_SERVICE_KEY,
        pageHost: c.env.ALOOK_PAGE_HOST,
        fallbackDb: primaryDb,
        nodeEnv: c.env.NODE_ENV,
      },
    )
    if (result && "unavailable" in result) {
      return Response.json(
        { error: "Page host unavailable" },
        { status: 503, headers: PRIVATE_NO_STORE_HEADERS },
      )
    }
    return Response.json(result ?? { error: "Page not found" }, {
      status: result ? 200 : 404,
      headers: PRIVATE_NO_STORE_HEADERS,
    })
  })
