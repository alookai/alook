import { createHash } from "node:crypto"
import { inflateRawSync } from "node:zlib"
import {
  ALOOK_DOC_MAX_BYTES,
  AlookPageEmbedSchema,
  deriveDocTitle,
} from "../index"
import { queries, type Database } from "../db/exports"
import {
  deleteDocFromR2,
  deletePageAssetsFromR2,
  headDocMetadataFromR2,
  isMarkdownBackedPageType,
  PAGE_ASSET_MAX_BYTES,
  writeDocToR2,
  writePageAssetToR2,
  writePageThemeCssToR2,
  type DocStorageBucket,
  type DocStorageEnv,
} from "./doc-storage"
import { sniffStickerImage } from "./meme"
import { fetchPageHost, pageHostOrigin, type PageHostEnv } from "./page-viewer"
import { isSafeSlideAssetName } from "./slide-markdown"
import { SLIDE_THEME_CSS_MAX_BYTES } from "./slide-theme-css"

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

const SLIDES_ZIP_MAX_ASSETS = 40
const SLIDES_ZIP_MAX_BYTES = 16 * 1024 * 1024

function extractSlidesZip(bytes: Uint8Array): { markdown: string; themeCss?: string; assets: Array<{ name: string; bytes: Uint8Array; contentType: string }> } | { error: string } {
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let eocd = -1
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 65535); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break }
  }
  if (eocd < 0) return { error: "Invalid Slides ZIP archive" }
  const count = buf.readUInt16LE(eocd + 10)
  const cdOffset = buf.readUInt32LE(eocd + 16)
  if (count === 0 || count > SLIDES_ZIP_MAX_ASSETS + 5 || cdOffset >= buf.length) return { error: "Invalid Slides ZIP entries" }

  const rawEntries: Array<{ rawName: string; method: number; comp: number; uncomp: number; localOffset: number }> = []
  for (let i = 0, cur = cdOffset; i < count; i++) {
    if (cur + 46 > buf.length || buf.readUInt32LE(cur) !== 0x02014b50) return { error: "Corrupt Slides ZIP archive" }
    const nameLen = buf.readUInt16LE(cur + 28)
    const rawName = buf.subarray(cur + 46, cur + 46 + nameLen).toString("utf8")
    if (!rawName.endsWith("/")) {
      rawEntries.push({
        rawName,
        method: buf.readUInt16LE(cur + 10),
        comp: buf.readUInt32LE(cur + 20),
        uncomp: buf.readUInt32LE(cur + 24),
        localOffset: buf.readUInt32LE(cur + 42),
      })
    }
    cur += 46 + nameLen + buf.readUInt16LE(cur + 30) + buf.readUInt16LE(cur + 32)
  }
  const tops = new Set(rawEntries.map((e) => (e.rawName.includes("/") ? e.rawName.split("/")[0]! : "")))
  const firstTop = [...tops][0] ?? ""
  const top = tops.size === 1 && firstTop && !firstTop.startsWith(".") && firstTop !== "assets" ? firstTop : null

  let markdown: string | null = null
  let themeCss: string | undefined
  const assets: Array<{ name: string; bytes: Uint8Array; contentType: string }> = []
  const seen = new Set<string>()
  for (const e of rawEntries) {
    const rel = (top ? e.rawName.slice(top.length + 1) : e.rawName).replace(/^\/+/, "")
    if (!rel || rel.includes("\\") || rel.includes("..")) return { error: `Unsafe Slides archive path: ${rel}` }
    const isMd = rel === "slides.md"
    const isThemeCss = rel === "theme.css"
    const assetName = /^assets\/([^/]+)$/.exec(rel)?.[1]
    if (!isMd && !isThemeCss && !assetName) return { error: `Unsupported Slides archive entry: ${rel}` }
    if (e.method !== 0 && e.method !== 8) return { error: "Unsupported ZIP compression method" }
    const maxLen = isMd ? ALOOK_DOC_MAX_BYTES : isThemeCss ? SLIDE_THEME_CSS_MAX_BYTES : PAGE_ASSET_MAX_BYTES
    if (e.uncomp > maxLen || e.localOffset + 30 > buf.length || buf.readUInt32LE(e.localOffset) !== 0x04034b50) {
      return { error: `Entry too large or corrupt: ${rel}` }
    }
    const start = e.localOffset + 30 + buf.readUInt16LE(e.localOffset + 26) + buf.readUInt16LE(e.localOffset + 28)
    if (start + e.comp > buf.length) return { error: "Truncated Slides ZIP archive" }
    const comp = buf.subarray(start, start + e.comp)
    let raw: Buffer
    try { raw = e.method === 0 ? Buffer.from(comp) : inflateRawSync(comp, { maxOutputLength: maxLen }) } catch { return { error: `Failed to unpack ${rel}` } }
    if (isMd) {
      markdown = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(raw)
    } else if (isThemeCss) {
      themeCss = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(raw)
    } else if (assetName) {
      if (!isSafeSlideAssetName(assetName) || seen.has(assetName.toLowerCase())) return { error: `Invalid or duplicate slide asset: ${assetName}` }
      if (assets.length >= SLIDES_ZIP_MAX_ASSETS) return { error: `Slides archive exceeds ${SLIDES_ZIP_MAX_ASSETS} assets` }
      const data = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
      const sniffed = sniffStickerImage(data)
      if (!sniffed) return { error: `Slide asset must be PNG, JPEG, WebP, or GIF: ${assetName}` }
      seen.add(assetName.toLowerCase())
      assets.push({ name: assetName, bytes: data, contentType: sniffed.contentType })
    }
  }
  return markdown ? { markdown, ...(themeCss ? { themeCss } : {}), assets } : { error: "Slides ZIP archive requires root slides.md" }
}

async function registerMarkdownAttachment(
  db: Database,
  env: Pick<PagePublishEnv, "COMMUNITY_MEDIA">,
  ownerUserId: string,
  botId: string,
  attachmentId: string,
  kind: "docs" | "slides",
  title?: string,
) {
  const fail = (status: number, error: string, code?: string) => ({ ok: false as const, status, error, ...(code ? { code } : {}) })
  const identity = createHash("sha256").update(JSON.stringify([ownerUserId, attachmentId])).digest("hex").slice(0, 32)
  const id = `page_${identity}`
  const existing = await queries.communityPage.getReadableResource(db, id, botId)
  if (existing && existing.type === kind) {
    const meta = await headDocMetadataFromR2(env, existing.id)
    return {
      ok: true as const,
      page: { kind: "alook_page" as const, id: existing.id, type: existing.type, title: existing.title, ...(meta?.excerpt ? { excerpt: meta.excerpt } : {}) },
      ...(meta?.etag ? { etag: meta.etag } : {}),
    }
  }
  if (!env.COMMUNITY_MEDIA) return fail(503, kind === "slides" ? "Slides storage unavailable" : "Doc storage unavailable")
  const attachment = await queries.communityAttachment.getOwnedAttachmentById(db, attachmentId, botId)
  const isZip = kind === "slides" && attachment?.contentType === "application/zip"
  const isMd = attachment ? isMarkdownAttachment(attachment) : false
  const maxBytes = isZip ? SLIDES_ZIP_MAX_BYTES : ALOOK_DOC_MAX_BYTES
  if (!attachment || (!isMd && !isZip) || !attachment.size || attachment.size > maxBytes) {
    return fail(400, kind === "slides" ? "A UTF-8 slides.md file (<= 512 KiB) or Slides ZIP archive (<= 16 MiB) uploaded by this bot is required" : "A UTF-8 Markdown file (<= 512 KiB) uploaded by this bot is required")
  }
  let capacity: { ownedCount: number; limit: number }
  try {
    capacity = await queries.productPlan.getPageCapacitySummary(db, ownerUserId)
  } catch (error) {
    if (error instanceof queries.productPlan.ProductEntitlementUnavailableError) return fail(503, "Page limit unavailable", "PAGE_LIMIT_UNAVAILABLE")
    throw error
  }
  if (capacity.ownedCount >= capacity.limit) return pageLimitFailure(capacity)
  const object = await env.COMMUNITY_MEDIA.get(attachment.r2Key)
  if (!object || object.size > maxBytes) {
    await object?.body?.cancel().catch(() => undefined)
    return fail(400, kind === "slides" ? "Slides source file unavailable" : "Doc source file unavailable")
  }
  let markdown: string
  let themeCss: string | undefined
  let assets: Array<{ name: string; bytes: Uint8Array; contentType: string }> = []
  if (isZip) {
    const extracted = extractSlidesZip(new Uint8Array(await object.arrayBuffer()))
    if ("error" in extracted) return fail(400, extracted.error)
    markdown = extracted.markdown
    themeCss = extracted.themeCss
    assets = extracted.assets
  } else {
    markdown = await object.text()
  }
  const cleanup = async () => {
    await deleteDocFromR2(env, id).catch(() => {})
    if (kind === "slides") await deletePageAssetsFromR2(env, id).catch(() => {})
  }
  for (const asset of assets) {
    const saved = await writePageAssetToR2(env, { pageId: id, ownerUserId, name: asset.name, bytes: asset.bytes, contentType: asset.contentType })
    if (!saved.ok) { await cleanup(); return fail(saved.status, saved.error) }
  }
  if (themeCss) {
    const savedTheme = await writePageThemeCssToR2(env, { pageId: id, ownerUserId, css: themeCss })
    if (!savedTheme.ok) { await cleanup(); return fail(savedTheme.status, savedTheme.error) }
  }
  const fallbackName = attachment.filename.replace(/\.(?:md|zip)$/i, "").trim() || (kind === "slides" ? "Untitled deck" : "Untitled doc")
  const written = await writeDocToR2(env, { pageId: id, ownerUserId, markdown, title: title?.trim() || deriveDocTitle(markdown, fallbackName), updatedBy: botId })
  if (!written.ok) { await cleanup(); return fail(written.status, written.error) }
  const embed = AlookPageEmbedSchema.safeParse({ kind: "alook_page", id, type: kind, title: written.title, ...(written.excerpt ? { excerpt: written.excerpt } : {}) })
  if (!embed.success) { await cleanup(); return fail(400, "Invalid Page metadata") }
  let page
  try {
    page = await queries.communityPage.createPage(db, { id, artifactId: `${kind === "slides" ? "sld" : "doc"}_${identity}`, ownerUserId, botId, archiveAttachmentId: attachmentId, type: kind, title: embed.data.title, createdAt: written.updatedAt })
  } catch (error) {
    await cleanup()
    if (!queries.productPlan.isPageEntitlementLimitError(error)) throw error
    const latest = await queries.productPlan.getPageCapacitySummary(db, ownerUserId).catch(() => ({ ownedCount: Math.max(capacity.ownedCount, capacity.limit), limit: capacity.limit }))
    return pageLimitFailure(latest)
  }
  if (!page) { await cleanup(); return fail(404, "Publisher unavailable") }
  return { ok: true as const, page: embed.data, etag: written.etag }
}

export function registerDocAttachment(db: Database, env: Pick<PagePublishEnv, "COMMUNITY_MEDIA">, ownerUserId: string, botId: string, attachmentId: string, title?: string) {
  return registerMarkdownAttachment(db, env, ownerUserId, botId, attachmentId, "docs", title)
}

export function registerSlidesAttachment(db: Database, env: Pick<PagePublishEnv, "COMMUNITY_MEDIA">, ownerUserId: string, botId: string, attachmentId: string, title?: string) {
  return registerMarkdownAttachment(db, env, ownerUserId, botId, attachmentId, "slides", title)
}

export async function preparePagePublication(
  db: Database,
  botId: string,
  pageId: string,
  env?: DocStorageEnv,
) {
  const page = await queries.communityPage.getReadableResource(db, pageId, botId)
  if (!page) return { ok: false as const, status: 404, error: "Page not found" }
  const docMeta = isMarkdownBackedPageType(page.type) && env ? await headDocMetadataFromR2(env, page.id) : null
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
