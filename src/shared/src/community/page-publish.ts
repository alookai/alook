import { createHash } from "node:crypto"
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
  isDocBackedPageType,
  PAGE_ASSET_MAX_BYTES,
  writeDocToR2,
  writePageAssetToR2,
  writePageThemeCssToR2,
  type DocStorageBucket,
  type DocStorageEnv,
} from "./doc-storage"
import { sniffStickerImage } from "./meme"
import { fetchPageHost, pageHostOrigin, type PageHostEnv } from "./page-viewer"
import { extractPageZipEntry, readPageZipEntries } from "./page-zip"
import { isSafeSlideAssetName } from "./slide-markdown"
import { SLIDE_THEME_CSS_MAX_BYTES } from "./slide-theme-css"

const PAGE_LIMIT_HINT = "Delete an existing Page before creating a new one (run `alook page list` then `alook page delete --id <page_id>`)."
const ATTACHMENT_REUPLOAD_HINT = "1:1 DM attachments cannot be forwarded outward by reference; if intended, run `message attachment download --id <id>` and re-upload with `message attachment upload --file <path>` (automatically scanned by the local PII filter)."
const SLIDES_ZIP_MAX_ASSETS = 40
const SLIDES_ZIP_MAX_BYTES = 16 * 1024 * 1024
const SLIDES_ZIP_MAX_UNPACKED_BYTES = 32 * 1024 * 1024
// Match Cloudflare Workers' 6 simultaneous outbound connections limit per invocation.
const SLIDES_R2_WRITE_CONCURRENCY = 6

type R2WriteOutcome = { ok: true } | { ok: false; status: 400 | 403 | 404 | 409 | 413 | 500 | 502 | 503; error: string }
type R2WriteFailure = Extract<R2WriteOutcome, { ok: false }>

async function runBoundedR2Writes(
  tasks: ReadonlyArray<() => Promise<R2WriteOutcome>>,
  concurrency: number,
): Promise<R2WriteFailure | null> {
  if (tasks.length === 0) return null
  let nextIndex = 0
  const outcome: { value: { kind: "failure"; value: R2WriteFailure } | { kind: "error"; error: unknown } | null } = { value: null }
  const workers = Array.from({ length: Math.min(concurrency, tasks.length) }, async () => {
    while (!outcome.value) {
      const idx = nextIndex++
      if (idx >= tasks.length) return
      try {
        const res = await tasks[idx]!()
        if (!res.ok && !outcome.value) outcome.value = { kind: "failure", value: res }
      } catch (err) {
        if (!outcome.value) outcome.value = { kind: "error", error: err }
      }
    }
  })
  await Promise.all(workers)
  if (!outcome.value) return null
  if (outcome.value.kind === "error") throw outcome.value.error
  return outcome.value.value
}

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

function fail(status: number, error: string, code?: string, hint?: string) {
  return {
    ok: false as const,
    status,
    error,
    ...(code ? { code } : {}),
    ...(hint ? { hint } : {}),
  }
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

function pageIdFromAttachment(ownerUserId: string, attachmentId: string) {
  const identity = createHash("sha256").update(JSON.stringify([ownerUserId, attachmentId])).digest("hex").slice(0, 32)
  return { identity, id: `page_${identity}` }
}

async function checkPageCapacity(db: Database, ownerUserId: string) {
  let capacity: { ownedCount: number; limit: number }
  try {
    capacity = await queries.productPlan.getPageCapacitySummary(db, ownerUserId)
  } catch (error) {
    if (error instanceof queries.productPlan.ProductEntitlementUnavailableError) {
      return { ok: false as const, failure: fail(503, "Page limit unavailable", "PAGE_LIMIT_UNAVAILABLE") }
    }
    throw error
  }
  if (capacity.ownedCount >= capacity.limit) {
    return { ok: false as const, failure: pageLimitFailure(capacity) }
  }
  return { ok: true as const, capacity }
}

async function handleEntitlementLimitRace(
  db: Database,
  ownerUserId: string,
  capacity: { ownedCount: number; limit: number },
  error: unknown,
  cleanup: () => Promise<void>,
  cleanupOnNonLimit = false,
) {
  if (!queries.productPlan.isPageEntitlementLimitError(error)) {
    if (cleanupOnNonLimit) await cleanup().catch(() => undefined)
    throw error
  }
  await cleanup().catch(() => undefined)
  const latest = await queries.productPlan
    .getPageCapacitySummary(db, ownerUserId)
    .catch(() => ({ ownedCount: Math.max(capacity.ownedCount, capacity.limit), limit: capacity.limit }))
  return pageLimitFailure(latest)
}

const STATIC_PAGE_ZIP_MAX_BYTES = 16 * 1024 * 1024

function resolveStaticPageHostConfig(env: PagePublishEnv) {
  const origin = pageHostOrigin(env.ALOOK_PAGE_ORIGIN)
  if (
    !origin
    || !env.ALOOK_PAGE_HOST
    || !env.COMMUNITY_MEDIA
    || !env.ALOOK_PAGE_SERVICE_KEY
    || Buffer.byteLength(env.ALOOK_PAGE_SERVICE_KEY) < 32
  ) {
    return null
  }
  return {
    origin,
    host: env.ALOOK_PAGE_HOST,
    media: env.COMMUNITY_MEDIA,
    serviceKey: env.ALOOK_PAGE_SERVICE_KEY,
  }
}

type PagePublishUploadScope = "bot"

async function readStaticPageArchive(
  db: Database,
  media: PagePublishMediaBucket,
  botId: string,
  attachmentId: string,
  requiredUploadScope: PagePublishUploadScope,
) {
  const attachment = await queries.communityAttachment.getBotAttachableAttachmentById(
    db,
    attachmentId,
    botId,
    { ownUploadScope: requiredUploadScope },
  )
  if (!attachment || attachment.uploadScope === "remote_clone") {
    return {
      ok: false as const,
      failure: fail(403, "Attachment cannot be published from a 1:1 DM or is not accessible", "ATTACHMENT_FORWARD_FORBIDDEN", ATTACHMENT_REUPLOAD_HINT),
    }
  }
  if (
    attachment.contentType !== "application/zip"
    || !attachment.size
    || attachment.size > STATIC_PAGE_ZIP_MAX_BYTES
  ) {
    return { ok: false as const, failure: fail(400, "A Page archive uploaded by this bot is required") }
  }
  const object = await media.get(attachment.r2Key)
  if (!object) return { ok: false as const, failure: fail(400, "Page archive unavailable") }
  if (object.size > STATIC_PAGE_ZIP_MAX_BYTES) {
    await object.body?.cancel().catch(() => undefined)
    return { ok: false as const, failure: fail(400, "Page archive unavailable") }
  }
  return { ok: true as const, object }
}

async function postStaticPageImport(
  env: PagePublishEnv,
  config: NonNullable<ReturnType<typeof resolveStaticPageHostConfig>>,
  input: {
    artifactId: string
    ownerUserId: string
    object: NonNullable<Awaited<ReturnType<PagePublishMediaBucket["get"]>>>
    title?: string
    stage?: boolean
  },
) {
  const isDev = (env.NODE_ENV ?? process.env.NODE_ENV) === "development"
  let response: Response
  try {
    const body = isDev ? await input.object.arrayBuffer() : input.object.body
    const init: RequestInit & { duplex?: "half" } = {
      method: "POST",
      headers: {
        authorization: `Bearer ${config.serviceKey}`,
        "x-alook-subject": input.ownerUserId,
        "content-type": "application/zip",
        ...(input.title ? { "x-alook-title": encodeURIComponent(input.title) } : {}),
        ...(input.stage ? { "x-alook-stage": "1" } : {}),
      },
      body,
      ...(isDev ? {} : { duplex: "half" }),
      signal: AbortSignal.timeout(30_000),
    }
    response = await fetchPageHost(config.host, config.origin, `/alook/import/${input.artifactId}`, init, env.NODE_ENV)
  } catch {
    return { ok: false as const, failure: fail(503, "Page host unavailable; retry this publication") }
  }
  if (!response.ok) {
    await response.body?.cancel()
    return {
      ok: false as const,
      failure: fail(response.status === 400 || response.status === 413 ? 400 : 503, "Page archive could not be published"),
    }
  }
  let raw: unknown
  try {
    raw = await response.json()
  } catch {
    return { ok: false as const, failure: fail(503, "Invalid Page host response") }
  }
  if (!raw || typeof raw !== "object" || !("artifactId" in raw) || raw.artifactId !== input.artifactId) {
    return { ok: false as const, failure: fail(503, "Invalid Page host response") }
  }
  return {
    ok: true as const,
    metadata: raw as { type?: unknown; title?: unknown; ver?: unknown; fileCount?: unknown; previousVer?: unknown },
  }
}

async function callPageHostControl(
  env: PagePublishEnv,
  config: NonNullable<ReturnType<typeof resolveStaticPageHostConfig>>,
  path: string,
  options: { method: "PUT" | "DELETE"; ownerUserId: string; body?: unknown; timeoutMs?: number },
): Promise<{ ok: boolean; status: number }> {
  try {
    const res = await fetchPageHost(
      config.host,
      config.origin,
      path,
      {
        method: options.method,
        headers: {
          authorization: `Bearer ${config.serviceKey}`,
          "x-alook-subject": options.ownerUserId,
          ...(options.body !== undefined ? { "content-type": "application/json" } : {}),
        },
        ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
        signal: AbortSignal.timeout(options.timeoutMs ?? 10_000),
      },
      env.NODE_ENV,
    )
    await res.body?.cancel()
    return { ok: res.ok, status: res.status }
  } catch {
    return { ok: false, status: 503 }
  }
}

function isArchiveUniqueConstraintError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  return error.message.includes("uq_community_page_archive")
    || error.message.includes("community_page.archive_attachment_id")
    || (error.cause !== error && isArchiveUniqueConstraintError(error.cause))
}

export async function registerPageArchive(
  db: Database,
  env: PagePublishEnv,
  ownerUserId: string,
  botId: string,
  attachmentId: string,
  title?: string,
  options?: { requiredUploadScope?: PagePublishUploadScope },
) {
  const { identity, id } = pageIdFromAttachment(ownerUserId, attachmentId)
  const existing = await queries.communityPage.getReadableResource(db, id, botId)
  if (existing) {
    return {
      ok: true as const,
      page: { kind: "alook_page" as const, id: existing.id, type: existing.type, title: existing.title },
    }
  }
  const hostConfig = resolveStaticPageHostConfig(env)
  if (!hostConfig) return fail(503, "Page host unavailable")
  const requiredUploadScope = options?.requiredUploadScope ?? "bot"
  const archive = await readStaticPageArchive(db, hostConfig.media, botId, attachmentId, requiredUploadScope)
  if (!archive.ok) return archive.failure
  const cap = await checkPageCapacity(db, ownerUserId)
  if (!cap.ok) {
    await archive.object.body?.cancel().catch(() => undefined)
    return cap.failure
  }
  const artifactId = `art_${identity}`
  const imported = await postStaticPageImport(env, hostConfig, {
    artifactId,
    ownerUserId,
    object: archive.object,
    title,
  })
  if (!imported.ok) return imported.failure
  const embed = AlookPageEmbedSchema.safeParse({
    kind: "alook_page",
    id,
    type: imported.metadata.type,
    title: imported.metadata.title,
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
    return handleEntitlementLimitRace(db, ownerUserId, cap.capacity, error, async () => {
      await callPageHostControl(env, hostConfig, `/alook/resources/${artifactId}`, {
        method: "DELETE",
        ownerUserId,
      })
    })
  }
  return page ? { ok: true as const, page: embed.data } : fail(404, "Publisher unavailable")
}

export async function updatePageArchive(
  db: Database,
  env: PagePublishEnv,
  ownerUserId: string,
  botId: string,
  pageId: string,
  attachmentId: string,
  title?: string,
  options?: { requiredUploadScope?: PagePublishUploadScope },
) {
  const page = await queries.communityPage.getOwnedPage(db, pageId, ownerUserId)
  if (!page) return fail(404, "Page not found")
  if (page.type !== "page") {
    return fail(400, "In-place archive updates are only supported for static HTML Pages")
  }
  const normalizedTitle = title?.trim() || undefined
  if (page.archiveAttachmentId === attachmentId && (!normalizedTitle || normalizedTitle === page.title)) {
    return {
      ok: true as const,
      page: { kind: "alook_page" as const, id: page.id, type: "page" as const, title: page.title },
    }
  }
  const hostConfig = resolveStaticPageHostConfig(env)
  if (!hostConfig) return fail(503, "Page host unavailable")
  const requiredUploadScope = options?.requiredUploadScope ?? "bot"
  const archive = await readStaticPageArchive(db, hostConfig.media, botId, attachmentId, requiredUploadScope)
  if (!archive.ok) return archive.failure
  const staged = await postStaticPageImport(env, hostConfig, {
    artifactId: page.artifactId,
    ownerUserId,
    object: archive.object,
    title: normalizedTitle ?? page.title,
    stage: true,
  })
  if (!staged.ok) return staged.failure
  const ver = typeof staged.metadata.ver === "string" && staged.metadata.ver ? staged.metadata.ver : null
  const fileCount = typeof staged.metadata.fileCount === "number" && Number.isInteger(staged.metadata.fileCount) && staged.metadata.fileCount >= 1
    ? staged.metadata.fileCount
    : null
  const previousVer = typeof staged.metadata.previousVer === "string" && staged.metadata.previousVer
    ? staged.metadata.previousVer
    : null
  const cleanupStaged = async () => {
    if (!ver || previousVer === ver) return
    await callPageHostControl(
      env,
      hostConfig,
      `/alook/resources/${page.artifactId}/versions/${encodeURIComponent(ver)}`,
      { method: "DELETE", ownerUserId },
    )
  }
  const embed = AlookPageEmbedSchema.safeParse({
    kind: "alook_page",
    id: page.id,
    type: staged.metadata.type,
    title: staged.metadata.title,
  })
  if (!embed.success || embed.data.type !== "page" || !ver || !fileCount) {
    await cleanupStaged()
    return fail(503, "Invalid Page host response")
  }
  let updated
  try {
    updated = await queries.communityPage.updateOwnedStaticPage(db, {
      id: page.id,
      ownerUserId,
      expectedArchiveAttachmentId: page.archiveAttachmentId,
      archiveAttachmentId: attachmentId,
      title: embed.data.title,
    })
  } catch (error) {
    await cleanupStaged()
    if (isArchiveUniqueConstraintError(error)) {
      return fail(409, "Page archive is already used by another Page")
    }
    throw error
  }
  if (!updated) {
    await cleanupStaged()
    const stillExists = await queries.communityPage.getOwnedPage(db, page.id, ownerUserId)
    return stillExists
      ? fail(409, "Page was updated concurrently; retry")
      : fail(404, "Page not found")
  }
  const commit = await callPageHostControl(env, hostConfig, `/alook/resources/${page.artifactId}/manifest`, {
    method: "PUT",
    ownerUserId,
    body: { ver, title: embed.data.title, fileCount, expectedPreviousVer: previousVer },
    timeoutMs: 15_000,
  })
  if (!commit.ok) {
    await queries.communityPage.updateOwnedStaticPage(db, {
      id: page.id,
      ownerUserId,
      expectedArchiveAttachmentId: attachmentId,
      archiveAttachmentId: page.archiveAttachmentId,
      title: page.title,
    }).catch(() => undefined)
    await cleanupStaged()
    return commit.status === 409
      ? fail(409, "Page was updated concurrently; retry")
      : fail(503, "Page host unavailable; retry this update")
  }
  return { ok: true as const, page: embed.data }
}

function isMarkdownAttachment(attachment: { contentType: string | null; filename: string }): boolean {
  const mime = (attachment.contentType ?? "").split(";")[0]?.trim().toLowerCase() ?? ""
  if (mime === "text/markdown" || mime === "text/x-markdown") return true
  if (mime === "text/plain" && attachment.filename.toLowerCase().endsWith(".md")) return true
  return false
}

function decodeStrictUtf8(buf: Buffer, name: string): { ok: true; text: string } | { ok: false; error: string } {
  try {
    return { ok: true, text: new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(buf) }
  } catch {
    return { ok: false, error: `Invalid UTF-8 in ${name}` }
  }
}

function extractSlidesZip(bytes: Uint8Array): { markdown: string; themeCss?: string; assets: Array<{ name: string; bytes: Uint8Array; contentType: string }> } | { error: string } {
  let files
  try {
    files = readPageZipEntries(bytes).files
  } catch {
    return { error: "Invalid Slides ZIP archive" }
  }
  if (files.length === 0 || files.length > SLIDES_ZIP_MAX_ASSETS + 5) return { error: "Invalid Slides ZIP entries" }

  let markdown: string | null = null
  let themeCss: string | undefined
  let totalUnpacked = 0
  const assets: Array<{ name: string; bytes: Uint8Array; contentType: string }> = []
  const seen = new Set<string>()
  for (const entry of files) {
    const rel = entry.path
    if (!rel || rel.startsWith("/") || rel.includes("\\") || rel.includes("..")) return { error: `Unsafe Slides archive path: ${rel}` }
    const isMd = rel === "slides.md"
    const isThemeCss = rel === "theme.css"
    const assetName = /^assets\/([^/]+)$/.exec(rel)?.[1]
    if (!isMd && !isThemeCss && !assetName) return { error: `Unsupported Slides archive entry: ${rel}` }
    if (isMd && markdown !== null) return { error: "Duplicate slides.md in Slides archive" }
    if (isThemeCss && themeCss !== undefined) return { error: "Duplicate theme.css in Slides archive" }
    const maxLen = isMd ? ALOOK_DOC_MAX_BYTES : isThemeCss ? SLIDE_THEME_CSS_MAX_BYTES : PAGE_ASSET_MAX_BYTES
    let raw: Buffer
    try {
      raw = extractPageZipEntry(bytes, entry, maxLen)
    } catch {
      return { error: `Failed to unpack ${rel}` }
    }
    totalUnpacked += raw.length
    if (totalUnpacked > SLIDES_ZIP_MAX_UNPACKED_BYTES) return { error: "Slides archive unpacked size exceeds 32 MiB limit" }
    if (isMd || isThemeCss) {
      const decoded = decodeStrictUtf8(raw, rel)
      if (!decoded.ok) return { error: decoded.error }
      if (isMd) markdown = decoded.text
      else themeCss = decoded.text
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

function isJsonAttachment(attachment: { contentType: string | null; filename: string }): boolean {
  const mime = (attachment.contentType ?? "").split(";")[0]?.trim().toLowerCase() ?? ""
  return mime === "application/json" || mime === "text/json"
    || (mime === "text/plain" && attachment.filename.toLowerCase().endsWith(".json"))
}

async function registerDocBackedAttachment(
  db: Database,
  env: Pick<PagePublishEnv, "COMMUNITY_MEDIA">,
  ownerUserId: string,
  botId: string,
  attachmentId: string,
  kind: "docs" | "slides" | "dashboard",
  title?: string,
  options?: { requiredUploadScope?: PagePublishUploadScope },
) {
  const { identity, id } = pageIdFromAttachment(ownerUserId, attachmentId)
  const existing = await queries.communityPage.getReadableResource(db, id, botId)
  if (existing && existing.type === kind) {
    const meta = await headDocMetadataFromR2(env, existing.id)
    return {
      ok: true as const,
      page: { kind: "alook_page" as const, id: existing.id, type: existing.type, title: existing.title, ...(meta?.excerpt ? { excerpt: meta.excerpt } : {}) },
      ...(meta?.etag ? { etag: meta.etag } : {}),
    }
  }
  if (!env.COMMUNITY_MEDIA) {
    const label = kind === "slides" ? "Slides" : kind === "dashboard" ? "Dashboard" : "Doc"
    return fail(503, `${label} storage unavailable`)
  }
  const requiredUploadScope = options?.requiredUploadScope ?? "bot"
  const attachment = await queries.communityAttachment.getBotAttachableAttachmentById(
    db,
    attachmentId,
    botId,
    { ownUploadScope: requiredUploadScope },
  )
  if (!attachment || attachment.uploadScope === "remote_clone") {
    const sourceLabel = kind === "slides"
      ? "Slides source file"
      : kind === "dashboard"
        ? "Dashboard JSON file"
        : "Markdown file"
    return fail(
      403,
      `${sourceLabel} cannot be published from a 1:1 DM or is not accessible`,
      "ATTACHMENT_FORWARD_FORBIDDEN",
      ATTACHMENT_REUPLOAD_HINT,
    )
  }
  const isZip = kind === "slides" && attachment.contentType === "application/zip"
  const isValid = kind === "dashboard" ? isJsonAttachment(attachment) : isMarkdownAttachment(attachment)
  const maxBytes = isZip ? SLIDES_ZIP_MAX_BYTES : ALOOK_DOC_MAX_BYTES
  if ((!isValid && !isZip) || !attachment.size || attachment.size > maxBytes) {
    const msg = kind === "slides"
      ? "A UTF-8 slides.md file (<= 512 KiB) or Slides ZIP archive (<= 16 MiB) uploaded by this bot is required"
      : kind === "dashboard"
        ? "A UTF-8 Dashboard JSON file (<= 512 KiB) uploaded by this bot is required"
        : "A UTF-8 Markdown file (<= 512 KiB) uploaded by this bot is required"
    return fail(400, msg)
  }
  const cap = await checkPageCapacity(db, ownerUserId)
  if (!cap.ok) return cap.failure
  const object = await env.COMMUNITY_MEDIA.get(attachment.r2Key)
  if (!object || object.size > maxBytes) {
    await object?.body?.cancel().catch(() => undefined)
    const missingLabel = kind === "slides"
      ? "Slides source file"
      : kind === "dashboard"
        ? "Dashboard source file"
        : "Doc source file"
    return fail(400, `${missingLabel} unavailable`)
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
  const fallbackName = attachment.filename.replace(/\.(?:md|zip|json)$/i, "").trim()
    || (kind === "slides" ? "Untitled deck" : kind === "dashboard" ? "Untitled dashboard" : "Untitled doc")
  const resolvedTitle = kind === "dashboard"
    ? (title?.trim() || fallbackName)
    : (title?.trim() || deriveDocTitle(markdown, fallbackName))
  const docWriteRef: { value: Awaited<ReturnType<typeof writeDocToR2>> | null } = { value: null }
  const writeTasks: Array<() => Promise<R2WriteOutcome>> = [
    ...assets.map((asset) => () =>
      writePageAssetToR2(env, { pageId: id, ownerUserId, name: asset.name, bytes: asset.bytes, contentType: asset.contentType }),
    ),
    ...(themeCss
      ? [() => writePageThemeCssToR2(env, { pageId: id, ownerUserId, css: themeCss })]
      : []),
    async () => {
      const res = await writeDocToR2(env, {
        pageId: id,
        ownerUserId,
        markdown,
        title: resolvedTitle,
        updatedBy: botId,
        type: kind,
      })
      docWriteRef.value = res
      return res
    },
  ]
  let writeFailure: Extract<R2WriteOutcome, { ok: false }> | null
  try {
    writeFailure = await runBoundedR2Writes(writeTasks, SLIDES_R2_WRITE_CONCURRENCY)
  } catch (error) {
    await cleanup()
    throw error
  }
  if (writeFailure) { await cleanup(); return fail(writeFailure.status, writeFailure.error) }
  const written = docWriteRef.value
  if (!written || !written.ok) { await cleanup(); return fail(500, "Failed to write page") }
  const embed = AlookPageEmbedSchema.safeParse({ kind: "alook_page", id, type: kind, title: written.title, ...(written.excerpt ? { excerpt: written.excerpt } : {}) })
  if (!embed.success) { await cleanup(); return fail(400, "Invalid Page metadata") }
  let page
  try {
    const prefix = kind === "slides" ? "sld" : kind === "dashboard" ? "dsh" : "doc"
    page = await queries.communityPage.createPage(db, {
      id,
      artifactId: `${prefix}_${identity}`,
      ownerUserId,
      botId,
      archiveAttachmentId: attachmentId,
      type: kind,
      title: embed.data.title,
      createdAt: written.updatedAt,
    })
  } catch (error) {
    return handleEntitlementLimitRace(db, ownerUserId, cap.capacity, error, cleanup, true)
  }
  if (!page) { await cleanup(); return fail(404, "Publisher unavailable") }
  return { ok: true as const, page: embed.data, etag: written.etag }
}

export function registerDocAttachment(
  db: Database,
  env: Pick<PagePublishEnv, "COMMUNITY_MEDIA">,
  ownerUserId: string,
  botId: string,
  attachmentId: string,
  title?: string,
  options?: { requiredUploadScope?: PagePublishUploadScope },
) {
  return registerDocBackedAttachment(db, env, ownerUserId, botId, attachmentId, "docs", title, options)
}

export function registerSlidesAttachment(
  db: Database,
  env: Pick<PagePublishEnv, "COMMUNITY_MEDIA">,
  ownerUserId: string,
  botId: string,
  attachmentId: string,
  title?: string,
  options?: { requiredUploadScope?: PagePublishUploadScope },
) {
  return registerDocBackedAttachment(db, env, ownerUserId, botId, attachmentId, "slides", title, options)
}

export function registerDashboardAttachment(
  db: Database,
  env: Pick<PagePublishEnv, "COMMUNITY_MEDIA">,
  ownerUserId: string,
  botId: string,
  attachmentId: string,
  title?: string,
  options?: { requiredUploadScope?: PagePublishUploadScope },
) {
  return registerDocBackedAttachment(db, env, ownerUserId, botId, attachmentId, "dashboard", title, options)
}

export async function preparePagePublication(
  db: Database,
  botId: string,
  pageId: string,
  env?: DocStorageEnv,
) {
  const page = await queries.communityPage.getHouseholdResource(db, pageId, botId)
  if (!page) return { ok: false as const, status: 404, error: "Page not found" }
  const docMeta = isDocBackedPageType(page.type) && env ? await headDocMetadataFromR2(env, page.id) : null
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
