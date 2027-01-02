import { createHash, randomBytes } from "node:crypto"
import {
  ALOOK_DOC_MAX_BYTES,
  AlookDocUpdateSchema,
  AlookPagePublicTokenSchema,
  AlookPageSharePatchSchema,
  AlookPageSourceSchema,
  mapWithConcurrency,
  PAGE_BUNDLE_POLICIES,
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
import { resolveLoopbackForwardedUrl } from "../services/html-preview-token"
import { getDb, getPrimaryDb } from "../services/db"
import {
  extractDocHeadings,
  markdownToDocJson,
  stripLeadingMatchingTitleHeading,
} from "@alook/shared/doc-markdown"
import {
  authorizeHouseholdBotPageMutation,
  buildBundleCompositeEtag,
  deleteDocFromR2,
  deletePageAssetsFromR2,
  headDocMetadataFromR2,
  headPageThemeCssFromR2,
  isDocBackedPageType,
  listPageAssetsFromR2,
  matchesIfNoneMatch,
  normalizeDocEtag,
  readDocAstFromR2,
  readDocFromR2,
  readPageCoverFromR2,
  readPageThemeCssFromR2,
  resolveDocAccess,
  type StoredDocAst,
  writeDocToR2,
  writePageThemeCssToR2,
} from "@alook/shared/doc-storage"
import { pageCoverKey, readPageCoverBody } from "@alook/shared/page-cover"
import {
  registerDocBackedAttachment,
  registerPageArchive,
  updatePageArchive,
} from "@alook/shared/page-publish"
import { deriveDocPageTitle, parseSkillFrontmatter } from "@alook/shared/skill-markdown"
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
import { apiErrorResponse } from "../services/api-error"
import { checkRateLimit } from "../services/rate-limit"
import type { ApiCommunityActor, AppEnv } from "../types"
import {
  actorOwnerId, computeDocHttpEtag, DOC_NO_CACHE as DOC_NO_CACHE_HEADERS, pageErr, pageRateLimit,
  pagesAssetRoutes, parsePageQuery, parsePageSource, PRIVATE_NO_STORE as PRIVATE_NO_STORE_HEADERS, purgeShareCache,
} from "./pages-assets"
import { pagesInteractiveRoutes } from "./pages-interactive"
import { loadProjectedPageWriters, pagesWriterRoutes } from "./pages-writers"
import { requireBotActor } from "./route-helpers"

async function parsePageJsonBody<T>(
  req: Request,
  maxBytes: number,
  schema: { safeParse: (input: unknown) => { success: true; data: T } | { success: false } },
  code: string,
  error: string,
  headers: HeadersInit = PRIVATE_NO_STORE_HEADERS,
  invalidBodyError?: string,
): Promise<[T, null] | [null, Response]> {
  const raw = await readBoundedJsonRequest(req, maxBytes)
  if (!raw.ok) return [null, pageErr(400, code, invalidBodyError ?? error, headers)]
  const parsed = schema.safeParse(raw.value)
  return parsed.success ? [parsed.data, null] : [null, pageErr(400, code, error, headers)]
}

const createPageBodySchema = z.strictObject({
  archiveAttachmentId: z.string().min(1).max(128),
  type: PageTypeSchema.optional(),
  title: z.string().trim().min(1).max(256).optional(),
})

const updatePageBodySchema = createPageBodySchema.omit({ type: true })

const listPagesQuerySchema = z.strictObject({
  type: PageTypeSchema.optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  cursor: z.string().max(512).optional(),
  includeExcerpt: z.enum(["0", "1", "true", "false"]).optional(),
})

const EXCERPT_ENRICH_MAX_LIMIT = 50
const EXCERPT_ENRICH_CONCURRENCY = 6
const UNSUPPORTED_COVER_LABEL: Record<string, string> = {
  dashboard: "Dashboards",
  skill: "Skills",
  docs: "Markdown Docs",
}

const pageCursorSchema = z.strictObject({
  createdAt: z.string().min(1).max(64),
  id: z.string().min(1).max(128),
})

const publicResolveBodySchema = z.strictObject({
  token: AlookPagePublicTokenSchema,
})

function buildDocPresentation(
  actor: Pick<ApiCommunityActor, "kind">,
  type: AlookDocPageKind,
  markdown: string,
  title: string,
  cachedAst?: StoredDocAst | null,
  storedEtag?: string,
) {
  const skill = type === "skill" ? parseSkillFrontmatter(markdown) : null
  const skillMeta = skill && (skill.meta.name || skill.meta.description) ? { skillMeta: skill.meta } : {}
  if (actor.kind !== "human" || (type !== "docs" && type !== "skill")) return skillMeta
  const baseDoc = cachedAst && storedEtag && cachedAst.sourceEtag === storedEtag
    ? cachedAst.doc
    : markdownToDocJson(skill ? skill.bodyMarkdown : markdown)
  const doc = stripLeadingMatchingTitleHeading(baseDoc, title)
  return { doc, headings: extractDocHeadings(doc), ...skillMeta }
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

function omitExcerpt<T extends { excerpt?: string }>(item: T): Omit<T, "excerpt"> {
  const { excerpt: _omit, ...rest } = item
  return rest
}

function normalizeListedPage<T extends { excerpt?: string }>(item: T): T {
  return item.excerpt === "" ? (omitExcerpt(item) as T) : item
}

async function enrichPagesWithExcerpts<T extends { id: string; type: string; excerpt?: string }>(
  env: AppEnv["Bindings"],
  pages: readonly T[],
): Promise<Array<T & { excerpt?: string }>> {
  if (pages.length === 0) return []
  return mapWithConcurrency(pages, EXCERPT_ENRICH_CONCURRENCY, async (item) => {
    if (item.excerpt !== undefined) return normalizeListedPage(item)
    const meta = env.COMMUNITY_MEDIA && isDocBackedPageType(item.type)
      ? await headDocMetadataFromR2(env, item.id).catch(() => null)
      : null
    return meta?.excerpt ? { ...item, excerpt: meta.excerpt } : { ...item }
  })
}

export const pagesRoutes = new Hono<AppEnv>()
  .get("/", requireCommunityActor(), async (c) => {
    const ownerUserId = actorOwnerId(c.get("actor")!)
    const [params, paramsErr] = parsePageQuery(
      c.req.url, listPagesQuerySchema, "invalid_page_query", "Invalid Page list query",
    )
    if (paramsErr) return paramsErr
    let cursor: z.infer<typeof pageCursorSchema> | undefined
    if (params.cursor) {
      try {
        cursor = pageCursorSchema.parse(
          JSON.parse(Buffer.from(params.cursor, "base64url").toString("utf8")),
        )
      } catch {
        return pageErr(400, "invalid_page_cursor", "Invalid Page cursor")
      }
    }
    const includeExcerpt = params.includeExcerpt === "1" || params.includeExcerpt === "true"
    const effectiveLimit = includeExcerpt ? Math.min(params.limit, EXCERPT_ENRICH_MAX_LIMIT) : params.limit
    const result = await queries.communityPage.listOwnedPages(getDb(c.env.DB), ownerUserId, {
      ...(params.type ? { type: params.type } : {}),
      limit: effectiveLimit,
      cursor,
    })
    const pages = includeExcerpt
      ? await enrichPagesWithExcerpts(c.env, result.pages)
      : result.pages.map(omitExcerpt)
    return Response.json(
      {
        ...result,
        pages,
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
    if (!rate.allowed) return pageRateLimit(rate.retryAfterSec)
    const [body, bodyErr] = await parsePageJsonBody(
      c.req.raw, 2048, createPageBodySchema, "invalid_page_archive", "Invalid Page archive",
    )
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
    const errorCode = !result.ok
      ? ("code" in result && typeof result.code === "string" && result.code
          ? result.code.toLowerCase()
          : `http_${result.status}`)
      : undefined
    recordAnalyticsEvent(c.env, {
      kind: "operation",
      name: "page.upload",
      actorId: agent.ownerUserId,
      surface: result.ok ? result.page.type : (body.type ?? "page"),
      target: "page_upload",
      outcome: result.ok ? "ok" : "error",
      ...(errorCode ? { errorCode } : {}),
      durationMs: Date.now() - startedAt,
    })
    return Response.json(
      result.ok
        ? result.page
        : {
            error: result.error,
            code: "code" in result && result.code ? result.code : "page_publish_failed",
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
    if (!rate.allowed) return pageRateLimit(rate.retryAfterSec)
    const [body, bodyErr] = await parsePageJsonBody(
      c.req.raw, 2048, updatePageBodySchema, "invalid_page_archive", "Invalid Page archive",
    )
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
            code: "code" in result && result.code ? result.code : "page_update_failed",
            ...("hint" in result && result.hint ? { hint: result.hint } : {}),
          },
      { status: result.ok ? 200 : result.status, headers: PRIVATE_NO_STORE_HEADERS },
    )
  })
  .post("/public-resolve", async (c) => {
    if (!pageServiceAuthorized(c.req.raw, c.env.ALOOK_PAGE_SERVICE_KEY)) {
      return pageErr(401, "unauthorized", "Unauthorized", PRIVATE_NO_STORE_HEADERS)
    }
    const [body, bodyErr] = await parsePageJsonBody(
      c.req.raw, 2048, publicResolveBodySchema, "invalid_public_share_token", "Invalid public share token",
    )
    if (bodyErr) return bodyErr
    const readDb = getDb(c.env.DB)
    const primaryDb = getPrimaryDb(c.env.DB)
    let page = await queries.communityPage.getPageByPublicShareToken(readDb, body.token)
    if ((!page || !page.publicShareToken) && primaryDb !== readDb) {
      page = await queries.communityPage.getPageByPublicShareToken(primaryDb, body.token)
    }
    if (!page || !page.publicShareToken) {
      return pageErr(404, "page_not_found", "Page not found", PRIVATE_NO_STORE_HEADERS)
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
    const ownerUserId = actorOwnerId(actor)
    const rate = await checkRateLimit(c.env, "community:pageStateWrite", ownerUserId)
    if (!rate.allowed) return pageRateLimit(rate.retryAfterSec)
    const db = getPrimaryDb(c.env.DB)
    const page = await queries.communityPage.getOwnedPage(db, pageId, ownerUserId)
    if (!page) {
      const cover = await c.env.COMMUNITY_MEDIA?.head(pageCoverKey(pageId))
      const coverOwner = cover?.customMetadata?.ownerId
      const ownsCover =
        coverOwner === ownerUserId || (actor.kind === "bot" && coverOwner === actor.userId)
      if (!ownsCover) return pageErr(404, "page_not_found", "Page not found")
      await c.env.COMMUNITY_MEDIA!.delete(pageCoverKey(pageId))
      return Response.json({ deleted: true }, { headers: PRIVATE_NO_STORE_HEADERS })
    }
    if (actor.kind === "bot") {
      const mutAuth = await authorizeHouseholdBotPageMutation(db, page.id, actor.userId)
      if (!mutAuth.ok) return pageErr(403, "page_mutation_forbidden", mutAuth.error, PRIVATE_NO_STORE_HEADERS)
    }
    if (!c.env.COMMUNITY_MEDIA) {
      return Response.json({ error: "Page cover storage unavailable" }, { status: 503 })
    }
    if (isDocBackedPageType(page.type)) {
      try {
        await deleteDocFromR2(c.env, page.id)
        await c.env.COMMUNITY_MEDIA.delete(pageCoverKey(page.id))
        if (PAGE_BUNDLE_POLICIES[page.type].supportsFiles) {
          await deletePageAssetsFromR2(c.env, page.id)
        }
        await purgeShareCache(c, page.publicShareToken)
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
    const [source, sourceErr] = parsePageSource(c.req.url, "invalid_doc_source", "Invalid Doc source")
    if (sourceErr) return sourceErr
    const readDb = getDb(c.env.DB)
    const primaryDb = getPrimaryDb(c.env.DB)
    const access = await resolveDocAccess(readDb, pageId, actor, source.sourceMessageId, primaryDb)
    if (!access) return pageErr(404, "doc_not_found", "Doc not found", DOC_NO_CACHE_HEADERS)
    if (!c.env.COMMUNITY_MEDIA) {
      return Response.json({ error: "Doc storage unavailable" }, { status: 503, headers: DOC_NO_CACHE_HEADERS })
    }
    const docType = access.page.type as AlookDocPageKind
    const policy = PAGE_BUNDLE_POLICIES[docType]
    const wantsHumanAst = actor.kind === "human" && (docType === "docs" || docType === "skill")
    const ifNoneMatch = c.req.header("if-none-match")
    const [head, initialDoc, initialAst, themeHead, assetListing] = await Promise.all([
      ifNoneMatch ? headDocMetadataFromR2(c.env, access.page.id) : Promise.resolve(null),
      ifNoneMatch ? Promise.resolve(null) : readDocFromR2(c.env, access.page.id),
      wantsHumanAst && !ifNoneMatch ? readDocAstFromR2(c.env, access.page.id) : Promise.resolve(null),
      policy.supportsThemeCss ? headPageThemeCssFromR2(c.env, access.page.id) : Promise.resolve(null),
      policy.supportsFiles ? listPageAssetsFromR2(c.env, access.page.id, docType) : Promise.resolve(null),
    ])
    const bundleAssets = assetListing?.assets
    if (ifNoneMatch) {
      if (!head) return pageErr(404, "doc_content_not_found", "Doc content not found", DOC_NO_CACHE_HEADERS)
      const headEtag = computeDocHttpEtag(
        docType, head.etag, access.page.title, themeHead?.sha256, bundleAssets,
      )
      if (matchesIfNoneMatch(ifNoneMatch, headEtag)) {
        return new Response(null, { status: 304, headers: { ...DOC_NO_CACHE_HEADERS, ETag: `"${headEtag}"` } })
      }
    }
    const [stored, cachedAst] = initialDoc
      ? [initialDoc, initialAst]
      : await Promise.all([
          readDocFromR2(c.env, access.page.id),
          wantsHumanAst ? readDocAstFromR2(c.env, access.page.id) : Promise.resolve(null),
        ])
    if (!stored) return pageErr(404, "doc_content_not_found", "Doc content not found", DOC_NO_CACHE_HEADERS)
    const httpEtag = computeDocHttpEtag(
      docType, stored.etag, access.page.title, themeHead?.sha256, bundleAssets,
    )
    const themeCss = policy.supportsThemeCss && themeHead
      ? await readPageThemeCssFromR2(c.env, access.page.id)
      : null
    return Response.json(
      {
        id: access.page.id, type: docType, title: access.page.title, markdown: stored.markdown,
        ...buildDocPresentation(actor, docType, stored.markdown, access.page.title, cachedAst, stored.etag),
        ...(bundleAssets !== undefined
          ? { assets: bundleAssets, assetsTruncated: assetListing!.truncated }
          : {}),
        ...(themeCss ? { themeCss } : {}),
        etag: docType === "dashboard" ? httpEtag : stored.etag,
        ...(stored.excerpt ? { excerpt: stored.excerpt } : {}),
        updatedAt: stored.updatedAt ?? access.page.createdAt,
        ...(stored.updatedBy ? { updatedBy: stored.updatedBy } : {}),
        canEdit: access.canEdit, canManageShare: access.canManageShare,
      },
      { headers: { ...DOC_NO_CACHE_HEADERS, ETag: `"${httpEtag}"` } },
    )
  })
  .put("/:id/doc", requireCommunityActor(), async (c) => {
    const actor = c.get("actor")!
    const rate = await checkRateLimit(c.env, "community:pageStateWrite", actorOwnerId(actor))
    if (!rate.allowed) return pageRateLimit(rate.retryAfterSec, "rate_limited", "rate limited", DOC_NO_CACHE_HEADERS)
    const pageId = c.req.param("id")
    const [source, sourceErr] = parsePageSource(c.req.url, "invalid_doc_source", "Invalid Doc source")
    if (sourceErr) return sourceErr
    const [body, bodyErr] = await parsePageJsonBody(
      c.req.raw,
      ALOOK_DOC_MAX_BYTES + 80 * 1024,
      AlookDocUpdateSchema,
      "invalid_doc_update",
      "Invalid Doc update payload",
      DOC_NO_CACHE_HEADERS,
      "Doc payload too large or invalid",
    )
    if (bodyErr) return bodyErr
    const primaryDb = getPrimaryDb(c.env.DB)
    const access = await resolveDocAccess(primaryDb, pageId, actor, source.sourceMessageId)
    if (!access) return pageErr(404, "doc_not_found", "Doc not found", DOC_NO_CACHE_HEADERS)
    if (!access.canEdit) {
      const msg = access.writeDeniedError ?? "Read-only access to this Doc"
      return pageErr(403, "doc_read_only", msg, DOC_NO_CACHE_HEADERS)
    }
    const docType = access.page.type as AlookDocPageKind
    const policy = PAGE_BUNDLE_POLICIES[docType]
    if (!policy.supportsThemeCss && body.themeCss !== undefined) {
      return pageErr(400, "slide_theme_slides_only", "themeCss is only supported for Slides", DOC_NO_CACHE_HEADERS)
    }
    if (policy.supportsThemeCss && typeof body.themeCss === "string") {
      if (new TextEncoder().encode(body.themeCss).byteLength > SLIDE_THEME_CSS_MAX_BYTES) {
        return apiErrorResponse(
          400,
          "slide_theme_too_large",
          "theme.css exceeds 64 KiB limit",
          { maxKiB: 64 },
          DOC_NO_CACHE_HEADERS,
        )
      }
    }
    const nextTitle = deriveDocPageTitle(docType, body.markdown, body.title, access.page.title)
    const rawIfMatch = normalizeDocEtag(body.ifMatch)
    const dashTitleSuffix = buildBundleCompositeEtag("", { title: access.page.title })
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
        const currentThemeCss = policy.supportsThemeCss && written.current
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
                    ...buildDocPresentation(
                      actor, docType, written.current.markdown, written.current.title ?? access.page.title,
                    ),
                    ...(currentThemeCss ? { themeCss: currentThemeCss } : {}),
                    etag: docType === "dashboard"
                      ? buildBundleCompositeEtag(written.current.etag, {
                          title: written.current.title ?? access.page.title,
                        })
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
      return pageErr(written.status, "doc_write_failed", written.error, DOC_NO_CACHE_HEADERS)
    }

    let resolvedThemeCss: string | null = null
    let themeSha256: string | null = null
    if (policy.supportsThemeCss) {
      if (body.themeCss !== undefined) {
        const themeSaved = await writePageThemeCssToR2(c.env, {
          pageId: access.page.id,
          ownerUserId: access.page.ownerUserId,
          css: body.themeCss,
        })
        if (!themeSaved.ok) {
          return pageErr(themeSaved.status, "slide_theme_save_failed", themeSaved.error, DOC_NO_CACHE_HEADERS)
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
    const nextExcerpt = written.excerpt ?? ""
    if (written.title !== access.page.title || nextExcerpt !== access.page.excerpt) {
      const updatedRow = await queries.communityPage.updatePageTitle(
        primaryDb, access.page.id, written.title, nextExcerpt,
      )
      if (updatedRow) {
        publicShareToken = updatedRow.publicShareToken
      }
    }
    await purgeShareCache(c, publicShareToken)
    const putBundleAssets = policy.supportsFiles
      ? (await listPageAssetsFromR2(c.env, access.page.id, docType)).assets
      : undefined
    const httpEtag = computeDocHttpEtag(docType, written.etag, written.title, themeSha256, putBundleAssets)

    return Response.json(
      {
        id: access.page.id, type: docType, title: written.title, markdown: body.markdown,
        ...buildDocPresentation(actor, docType, body.markdown, written.title),
        ...(putBundleAssets !== undefined ? { assets: putBundleAssets } : {}),
        ...(resolvedThemeCss ? { themeCss: resolvedThemeCss } : {}),
        etag: docType === "dashboard" ? httpEtag : written.etag,
        ...(written.excerpt ? { excerpt: written.excerpt } : {}),
        updatedAt: written.updatedAt, updatedBy: written.updatedBy,
        canEdit: access.canEdit, canManageShare: access.canManageShare,
      },
      { headers: { ...DOC_NO_CACHE_HEADERS, ETag: `"${httpEtag}"` } },
    )
  })
  .route("/", pagesAssetRoutes)
  .route("/", pagesWriterRoutes)
  .get("/:id/cover", requireCommunityActor(), async (c) => {
    const actor = c.get("actor")!
    const pageId = c.req.param("id")
    const [source, sourceErr] = parsePageSource(c.req.url)
    if (sourceErr) return sourceErr
    const findPage = async (targetDb: ReturnType<typeof getDb>) =>
      source.sourceMessageId
        ? await queries.communityPage.getReadablePage(targetDb, pageId, actor.userId, source.sourceMessageId)
        : await queries.communityPage.getReadableResource(targetDb, pageId, actor.userId)
    const page = (await findPage(getDb(c.env.DB))) ?? (await findPage(getPrimaryDb(c.env.DB)))
    if (!page || page.type in UNSUPPORTED_COVER_LABEL) {
      return pageErr(404, "page_cover_not_found", "Page cover not found", DOC_NO_CACHE_HEADERS)
    }
    if (!c.env.COMMUNITY_MEDIA) {
      return pageErr(503, "page_cover_storage_unavailable", "Page cover storage unavailable", DOC_NO_CACHE_HEADERS)
    }
    const ifNoneMatch = c.req.header("if-none-match")
    const image = await readPageCoverFromR2(c.env, pageCoverKey(page.id), ifNoneMatch)
    if (!image) return pageErr(404, "page_cover_not_found", "Page cover not found", DOC_NO_CACHE_HEADERS)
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
    if (!rate.allowed) return pageRateLimit(rate.retryAfterSec, "rate_limited", "rate limited", DOC_NO_CACHE_HEADERS)
    const pageId = c.req.param("id")
    const db = getPrimaryDb(c.env.DB)
    const ownerUserId = agent.ownerUserId
    const page = await queries.communityPage.getOwnedPage(db, pageId, ownerUserId)
    if (!page) return pageErr(404, "page_not_found", "Page not found", DOC_NO_CACHE_HEADERS)
    const mutAuth = await authorizeHouseholdBotPageMutation(db, page.id, agent.userId)
    if (!mutAuth.ok) return pageErr(403, "page_mutation_forbidden", mutAuth.error, DOC_NO_CACHE_HEADERS)
    if (page.type in UNSUPPORTED_COVER_LABEL) {
      return pageErr(
        400,
        "page_cover_unsupported",
        `Covers are not supported for ${UNSUPPORTED_COVER_LABEL[page.type]}`,
        DOC_NO_CACHE_HEADERS,
      )
    }
    if (!c.env.COMMUNITY_MEDIA) {
      return pageErr(503, "page_cover_storage_unavailable", "Page cover storage unavailable", DOC_NO_CACHE_HEADERS)
    }
    const body = await readPageCoverBody(c.req.raw)
    if (!body.ok) {
      return pageErr(body.status, "page_cover_too_large", "Page cover must be at most 2 MiB", DOC_NO_CACHE_HEADERS)
    }
    const contentType = pageCoverContentType(body.bytes)
    if (
      !contentType
      || c.req.header("content-type")?.split(";")[0]?.trim().toLowerCase() !== contentType
    ) {
      return pageErr(415, "page_cover_invalid_type", "A PNG, JPEG or WebP Page cover is required", DOC_NO_CACHE_HEADERS)
    }
    const sha256 = createHash("sha256").update(body.bytes).digest("hex")
    await c.env.COMMUNITY_MEDIA.put(pageCoverKey(page.id), body.bytes, {
      httpMetadata: { contentType },
      customMetadata: { ownerId: ownerUserId, sha256 },
    })
    if (!(await queries.communityPage.getOwnedPage(db, page.id, ownerUserId))) {
      await c.env.COMMUNITY_MEDIA.delete(pageCoverKey(page.id))
      return pageErr(404, "page_not_found", "Page not found", DOC_NO_CACHE_HEADERS)
    }
    return Response.json({ id: page.id, etag: `"${sha256}"` }, { headers: DOC_NO_CACHE_HEADERS })
  })
  .get("/:id/share", requireHumanAuth(), async (c) => {
    const human = c.get("humanAuth")!
    const pageId = c.req.param("id")
    const db = getPrimaryDb(c.env.DB)
    const page = await queries.communityPage.getOwnedPage(db, pageId, human.userId)
    if (!page) return pageErr(404, "page_not_found", "Page not found", PRIVATE_NO_STORE_HEADERS)
    const writers = await loadProjectedPageWriters(c, db, page.id, human.userId)
    return Response.json(
      {
        ...sharePayload(
          c.env.ALOOK_PUBLIC_SHARE_ORIGIN,
          c.req.url,
          page.publicShareToken,
          c.req.raw.headers,
        ),
        writers,
      },
      { headers: PRIVATE_NO_STORE_HEADERS },
    )
  })
  .patch("/:id/share", requireHumanAuth(), async (c) => {
    const human = c.get("humanAuth")!
    const rate = await checkRateLimit(c.env, "community:pageStateWrite", human.userId)
    if (!rate.allowed) return pageRateLimit(rate.retryAfterSec)
    const pageId = c.req.param("id")
    const [body, bodyErr] = await parsePageJsonBody(
      c.req.raw, 1024, AlookPageSharePatchSchema, "invalid_page_share_setting", "Invalid Page share setting",
    )
    if (bodyErr) return bodyErr
    const db = getPrimaryDb(c.env.DB)
    const existing = await queries.communityPage.getOwnedPage(db, pageId, human.userId)
    if (!existing) return pageErr(404, "page_not_found", "Page not found", PRIVATE_NO_STORE_HEADERS)
    const revokingStaticShare = !body.publicAccess && !isDocBackedPageType(existing.type)
    const prevTokenHash =
      revokingStaticShare && existing.publicShareToken
        ? await queries.communityPage.publicShareTokenHash(existing.publicShareToken)
        : undefined
    const nextToken = body.publicAccess ? randomBytes(32).toString("base64url") : null
    const updated = await queries.communityPage.setPagePublicShareToken(db, pageId, human.userId, nextToken)
    if (!updated) return pageErr(404, "page_not_found", "Page not found", PRIVATE_NO_STORE_HEADERS)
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
      if (!body.publicAccess) await purgeShareCache(c, existing.publicShareToken)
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
      return pageRateLimit(rate.retryAfterSec, "page_open_rate_limited", "Too many Page opens")
    }
    const raw = await readBoundedJsonRequest(c.req.raw, 2048)
    const body = AlookPageSourceSchema.safeParse(raw.ok ? raw.value : null)
    if (!body.success) return pageErr(400, "invalid_page_source", "Invalid Page source")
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
    if (!result) return pageErr(404, "page_not_found", "Page not found", PRIVATE_NO_STORE_HEADERS)
    return Response.json(result, { status: 200, headers: PRIVATE_NO_STORE_HEADERS })
  })
