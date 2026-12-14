import { createHash } from "node:crypto"
import {
  ALOOK_DOC_MAX_BYTES,
  AlookPageEmbedSchema,
  deriveDocTitle,
} from "../index"
import { queries, type Database } from "../db/exports"
import {
  deleteDocFromR2,
  headDocMetadataFromR2,
  writeDocToR2,
  type DocStorageBucket,
  type DocStorageEnv,
} from "./doc-storage"
import { fetchPageHost, pageHostOrigin, type PageHostEnv } from "./page-viewer"

const PAGE_LIMIT_HINT = "Delete an existing Page before creating a new one (run `alook page list` then `alook page delete --id <page_id>`)."

export interface PagePublishMediaBucket extends DocStorageBucket {
  get(key: string): Promise<{
    size: number
    body: ReadableStream<Uint8Array>
    arrayBuffer(): Promise<ArrayBuffer>
    text(): Promise<string>
    etag?: string
    httpEtag?: string
    customMetadata?: Record<string, string>
  } | null>
}

export interface PagePublishEnv extends PageHostEnv {
  COMMUNITY_MEDIA?: PagePublishMediaBucket
}

function pageLimitFailure(capacity: { ownedCount: number; limit: number }) {
  return {
    ok: false as const,
    status: 409,
    error: `Page limit reached (${capacity.ownedCount}/${capacity.limit}). Delete an existing Page before creating a new one.`,
    code: "PAGE_LIMIT_REACHED" as const,
    hint: PAGE_LIMIT_HINT,
    limit: capacity.limit,
    ownedCount: capacity.ownedCount,
  }
}

export async function registerPageArchive(
  db: Database,
  env: PagePublishEnv,
  ownerUserId: string,
  botId: string,
  attachmentId: string,
  title?: string,
) {
  const fail = (status: number, error: string, code?: string) => ({
    ok: false as const,
    status,
    error,
    ...(code ? { code } : {}),
  })
  const identity = createHash("sha256").update(JSON.stringify([ownerUserId, attachmentId])).digest("hex").slice(0, 32)
  const id = `page_${identity}`
  const existing = await queries.communityPage.getReadableResource(db, id, botId)
  if (existing) {
    return {
      ok: true as const,
      page: { kind: "alook_page" as const, id: existing.id, type: existing.type, title: existing.title },
    }
  }
  const origin = pageHostOrigin(env.ALOOK_PAGE_ORIGIN)
  if (
    !origin
    || !env.ALOOK_PAGE_HOST
    || !env.COMMUNITY_MEDIA
    || !env.ALOOK_PAGE_SERVICE_KEY
    || Buffer.byteLength(env.ALOOK_PAGE_SERVICE_KEY) < 32
  ) {
    return fail(503, "Page host unavailable")
  }
  const attachment = await queries.communityAttachment.getOwnedAttachmentById(db, attachmentId, botId)
  if (!attachment || attachment.contentType !== "application/zip" || !attachment.size || attachment.size > 16 * 1024 * 1024) {
    return fail(400, "A Page archive uploaded by this bot is required")
  }
  let capacity: { ownedCount: number; limit: number }
  try {
    capacity = await queries.productPlan.getPageCapacitySummary(db, ownerUserId)
  } catch (error) {
    if (error instanceof queries.productPlan.ProductEntitlementUnavailableError) {
      return fail(503, "Page limit unavailable", "PAGE_LIMIT_UNAVAILABLE")
    }
    throw error
  }
  if (capacity.ownedCount >= capacity.limit) return pageLimitFailure(capacity)
  const object = await env.COMMUNITY_MEDIA.get(attachment.r2Key)
  if (!object) return fail(400, "Page archive unavailable")
  if (object.size > 16 * 1024 * 1024) {
    await object.body?.cancel().catch(() => undefined)
    return fail(400, "Page archive unavailable")
  }
  const artifactId = `art_${identity}`
  const isDev = (env.NODE_ENV ?? process.env.NODE_ENV) === "development"
  let response: Response
  try {
    const body = isDev ? await object.arrayBuffer() : object.body
    const init: RequestInit & { duplex?: "half" } = {
      method: "POST",
      headers: {
        authorization: `Bearer ${env.ALOOK_PAGE_SERVICE_KEY}`,
        "x-alook-subject": ownerUserId,
        "content-type": "application/zip",
        ...(title ? { "x-alook-title": encodeURIComponent(title) } : {}),
      },
      body,
      ...(isDev ? {} : { duplex: "half" }),
      signal: AbortSignal.timeout(30_000),
    }
    response = await fetchPageHost(env.ALOOK_PAGE_HOST, origin, `/alook/import/${artifactId}`, init, env.NODE_ENV)
  } catch {
    return fail(503, "Page host unavailable; retry this publication")
  }
  if (!response.ok) {
    await response.body?.cancel()
    return fail(response.status === 400 || response.status === 413 ? 400 : 503, "Page archive could not be published")
  }
  let raw: unknown
  try {
    raw = await response.json()
  } catch {
    return fail(503, "Invalid Page host response")
  }
  if (!raw || typeof raw !== "object" || !("artifactId" in raw) || raw.artifactId !== artifactId) {
    return fail(503, "Invalid Page host response")
  }
  const metadata = raw as { type?: unknown; title?: unknown }
  const embed = AlookPageEmbedSchema.safeParse({
    kind: "alook_page",
    id: `page_${identity}`,
    type: metadata.type,
    title: metadata.title,
  })
  if (!embed.success || embed.data.type !== "page") return fail(503, "Invalid Page host response")
  let page
  try {
    page = await queries.communityPage.createPage(db, {
      id,
      artifactId,
      ownerUserId,
      botId,
      archiveAttachmentId: attachmentId,
      type: embed.data.type,
      title: embed.data.title,
      createdAt: new Date().toISOString(),
    })
  } catch (error) {
    if (!queries.productPlan.isPageEntitlementLimitError(error)) throw error
    try {
      const cleanup = await fetchPageHost(
        env.ALOOK_PAGE_HOST,
        origin,
        `/alook/resources/${artifactId}`,
        {
          method: "DELETE",
          headers: { authorization: `Bearer ${env.ALOOK_PAGE_SERVICE_KEY}`, "x-alook-subject": ownerUserId },
          signal: AbortSignal.timeout(10_000),
        },
        env.NODE_ENV,
      )
      await cleanup.body?.cancel()
    } catch {
      // Best-effort cleanup after entitlement race.
    }
    let latest = { ownedCount: Math.max(capacity.ownedCount, capacity.limit), limit: capacity.limit }
    try {
      latest = await queries.productPlan.getPageCapacitySummary(db, ownerUserId)
    } catch {
      // Fall back to known cap summary.
    }
    return pageLimitFailure(latest)
  }
  return page ? { ok: true as const, page: embed.data } : fail(404, "Publisher unavailable")
}

function isMarkdownAttachment(attachment: { contentType: string | null; filename: string }): boolean {
  const mime = (attachment.contentType ?? "").split(";")[0]?.trim().toLowerCase() ?? ""
  if (mime === "text/markdown" || mime === "text/x-markdown") return true
  if (mime === "text/plain" && attachment.filename.toLowerCase().endsWith(".md")) return true
  return false
}

export async function registerDocAttachment(
  db: Database,
  env: Pick<PagePublishEnv, "COMMUNITY_MEDIA">,
  ownerUserId: string,
  botId: string,
  attachmentId: string,
  title?: string,
) {
  const fail = (status: number, error: string, code?: string) => ({
    ok: false as const,
    status,
    error,
    ...(code ? { code } : {}),
  })
  const identity = createHash("sha256").update(JSON.stringify([ownerUserId, attachmentId])).digest("hex").slice(0, 32)
  const id = `page_${identity}`
  const existing = await queries.communityPage.getReadableResource(db, id, botId)
  if (existing && existing.type === "docs") {
    const meta = await headDocMetadataFromR2(env, existing.id)
    return {
      ok: true as const,
      page: {
        kind: "alook_page" as const,
        id: existing.id,
        type: existing.type,
        title: existing.title,
        ...(meta?.excerpt ? { excerpt: meta.excerpt } : {}),
      },
      ...(meta?.etag ? { etag: meta.etag } : {}),
    }
  }
  if (!env.COMMUNITY_MEDIA) return fail(503, "Doc storage unavailable")
  const attachment = await queries.communityAttachment.getOwnedAttachmentById(db, attachmentId, botId)
  if (!attachment || !isMarkdownAttachment(attachment) || !attachment.size || attachment.size > ALOOK_DOC_MAX_BYTES) {
    return fail(400, "A UTF-8 Markdown file (<= 512 KiB) uploaded by this bot is required")
  }
  let capacity: { ownedCount: number; limit: number }
  try {
    capacity = await queries.productPlan.getPageCapacitySummary(db, ownerUserId)
  } catch (error) {
    if (error instanceof queries.productPlan.ProductEntitlementUnavailableError) {
      return fail(503, "Page limit unavailable", "PAGE_LIMIT_UNAVAILABLE")
    }
    throw error
  }
  if (capacity.ownedCount >= capacity.limit) return pageLimitFailure(capacity)
  const object = await env.COMMUNITY_MEDIA.get(attachment.r2Key)
  if (!object) return fail(400, "Doc source file unavailable")
  if (object.size > ALOOK_DOC_MAX_BYTES) {
    await object.body?.cancel().catch(() => undefined)
    return fail(400, "Doc source file unavailable")
  }
  const markdown = await object.text()
  const fallbackName = attachment.filename.replace(/\.md$/i, "").trim() || "Untitled doc"
  const resolvedTitle = title?.trim() || deriveDocTitle(markdown, fallbackName)
  const written = await writeDocToR2(env, {
    pageId: id,
    ownerUserId,
    markdown,
    title: resolvedTitle,
    updatedBy: botId,
  })
  if (!written.ok) return fail(written.status, written.error)
  const embed = AlookPageEmbedSchema.safeParse({
    kind: "alook_page",
    id,
    type: "docs",
    title: written.title,
    ...(written.excerpt ? { excerpt: written.excerpt } : {}),
  })
  if (!embed.success) {
    await deleteDocFromR2(env, id).catch(() => {})
    return fail(400, "Invalid Doc metadata")
  }
  const artifactId = `doc_${identity}`
  let page
  try {
    page = await queries.communityPage.createPage(db, {
      id,
      artifactId,
      ownerUserId,
      botId,
      archiveAttachmentId: attachmentId,
      type: "docs",
      title: embed.data.title,
      createdAt: written.updatedAt,
    })
  } catch (error) {
    await deleteDocFromR2(env, id).catch(() => {})
    if (!queries.productPlan.isPageEntitlementLimitError(error)) throw error
    let latest = { ownedCount: Math.max(capacity.ownedCount, capacity.limit), limit: capacity.limit }
    try {
      latest = await queries.productPlan.getPageCapacitySummary(db, ownerUserId)
    } catch {
      // Fall back to known cap summary.
    }
    return pageLimitFailure(latest)
  }
  if (!page) {
    await deleteDocFromR2(env, id).catch(() => {})
    return fail(404, "Publisher unavailable")
  }
  return {
    ok: true as const,
    page: embed.data,
    etag: written.etag,
  }
}

export async function preparePagePublication(
  db: Database,
  botId: string,
  pageId: string,
  env?: DocStorageEnv,
) {
  const page = await queries.communityPage.getReadableResource(db, pageId, botId)
  if (!page) return { ok: false as const, status: 404, error: "Page not found" }
  const docMeta = page.type === "docs" && env ? await headDocMetadataFromR2(env, page.id) : null
  const embed = {
    kind: "alook_page" as const,
    id: page.id,
    type: page.type,
    title: page.title,
    ...(docMeta?.excerpt ? { excerpt: docMeta.excerpt } : {}),
  }
  return {
    ok: true as const,
    embeds: JSON.stringify([embed]),
    statements: (messageId: string) => [
      queries.communityPage.pageBindingStatement(db, { id: page.id, messageId, authorId: botId }),
    ],
  }
}
