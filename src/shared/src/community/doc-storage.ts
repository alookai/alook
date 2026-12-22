import { createHash } from "node:crypto"
import {
  ALOOK_DOC_MAX_BYTES,
  deriveDocTitle,
  extractDocExcerpt,
  extractForwardedMessageFromEmbeds,
} from "../index"
import { parseRawEmbedsArray } from "./decision-card"
import { queries, type Database } from "../db/exports"
import { requireMessageSurfaceCommunicationAccess } from "./permissions"

import { isSafeSlideAssetName } from "./slide-markdown"
import { SLIDE_THEME_CSS_MAX_BYTES } from "./slide-theme-css"

export const PAGE_ASSET_MAX_BYTES = 5 * 1024 * 1024
export const SLIDES_MAX_ASSETS = 200

export function isMarkdownBackedPageType(type: string): type is "docs" | "slides" {
  return type === "docs" || type === "slides"
}

export interface StoredDocContent {
  markdown: string
  etag: string
  title?: string
  excerpt?: string
  updatedAt?: string
  updatedBy?: string
}

export interface StoredPageAsset {
  body?: ReadableStream<Uint8Array>
  arrayBuffer(): Promise<ArrayBuffer>
  size?: number
  contentType: string
  etag: string
}

export interface DocStorageBucket {
  get(key: string): Promise<{
    text(): Promise<string>
    arrayBuffer?(): Promise<ArrayBuffer>
    body?: ReadableStream<Uint8Array>
    size?: number
    etag?: string
    httpEtag?: string
    httpMetadata?: { contentType?: string }
    customMetadata?: Record<string, string>
  } | null>
  head(key: string): Promise<{
    etag?: string
    httpEtag?: string
    customMetadata?: Record<string, string>
  } | null>
  put(
    key: string,
    value: Uint8Array,
    options?: {
      httpMetadata?: { contentType?: string }
      customMetadata?: Record<string, string>
      onlyIf?: { etagMatches?: string }
    },
  ): Promise<{ etag?: string; httpEtag?: string } | null>
  delete(key: string | string[]): Promise<void>
  list?(options?: {
    prefix?: string
    cursor?: string
    limit?: number
  }): Promise<{ objects: Array<{ key: string }>; truncated: boolean; cursor?: string }>
}

export interface DocStorageEnv {
  COMMUNITY_MEDIA?: DocStorageBucket
}

export type DocAccessActor =
  | { kind: "human"; userId: string }
  | { kind: "bot"; userId: string; ownerUserId: string }
  | { kind: "work_thread_machine"; userId?: string; ownerUserId?: string; machineId?: string; workThreadId?: string }

function docContentKey(pageId: string): string {
  return `docs/${pageId}/content.md`
}

export function normalizeDocEtag(etag: string): string {
  let s = etag.trim()
  if (s.startsWith("W/")) s = s.slice(2)
  let start = 0
  let end = s.length
  while (start < end && s[start] === '"') start++
  while (end > start && s[end - 1] === '"') end--
  return s.slice(start, end)
}

export function matchesIfNoneMatch(header: string | null | undefined, etag: string): boolean {
  if (!header || !etag) return false
  return header.split(",").some((part) => {
    const trimmed = part.trim()
    return trimmed === "*" || normalizeDocEtag(trimmed) === etag
  })
}

export function buildSlideCompositeEtag(docEtag: string, themeHash?: string | null): string {
  return themeHash ? `${docEtag}:${themeHash.slice(0, 16)}` : docEtag
}

function computeDocSha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex")
}

export async function readDocFromR2(
  env: DocStorageEnv,
  pageId: string,
): Promise<StoredDocContent | null> {
  if (!env.COMMUNITY_MEDIA) return null
  const object = await env.COMMUNITY_MEDIA.get(docContentKey(pageId))
  if (!object) return null
  const markdown = await object.text()
  const etag = normalizeDocEtag(object.etag || object.httpEtag || "")
  const meta = object.customMetadata ?? {}
  return {
    markdown,
    etag,
    ...(meta.title ? { title: meta.title } : {}),
    ...(meta.excerpt ? { excerpt: meta.excerpt } : {}),
    ...(meta.updatedAt ? { updatedAt: meta.updatedAt } : {}),
    ...(meta.updatedBy ? { updatedBy: meta.updatedBy } : {}),
  }
}

export async function headDocMetadataFromR2(
  env: DocStorageEnv,
  pageId: string,
): Promise<{ etag: string; excerpt?: string; title?: string; updatedAt?: string; updatedBy?: string } | null> {
  if (!env.COMMUNITY_MEDIA) return null
  const head = await env.COMMUNITY_MEDIA.head(docContentKey(pageId))
  if (!head) return null
  const meta = head.customMetadata ?? {}
  return {
    etag: normalizeDocEtag(head.etag || head.httpEtag || ""),
    ...(meta.excerpt ? { excerpt: meta.excerpt } : {}),
    ...(meta.title ? { title: meta.title } : {}),
    ...(meta.updatedAt ? { updatedAt: meta.updatedAt } : {}),
    ...(meta.updatedBy ? { updatedBy: meta.updatedBy } : {}),
  }
}

export async function writeDocToR2(
  env: DocStorageEnv,
  input: {
    pageId: string
    ownerUserId: string
    markdown: string
    title: string
    updatedBy: string
    ifMatch?: string
  },
): Promise<
  | { ok: true; etag: string; excerpt?: string; updatedAt: string; updatedBy: string; title: string }
  | { ok: false; status: 400 | 409 | 503; error: string; current?: StoredDocContent | null }
> {
  if (!env.COMMUNITY_MEDIA) {
    return { ok: false, status: 503, error: "Doc storage unavailable" }
  }
  const bytes = new TextEncoder().encode(input.markdown)
  if (bytes.byteLength > ALOOK_DOC_MAX_BYTES) {
    return { ok: false, status: 400, error: "Doc exceeds 512 KiB limit" }
  }
  const updatedAt = new Date().toISOString()
  const resolvedTitle = input.title.trim() || deriveDocTitle(input.markdown)
  const excerpt = extractDocExcerpt(input.markdown)
  const customMetadata: Record<string, string> = {
    ownerId: input.ownerUserId,
    title: resolvedTitle.slice(0, 256),
    updatedAt,
    updatedBy: input.updatedBy.slice(0, 128),
    sha256: computeDocSha256(bytes),
    ...(excerpt ? { excerpt } : {}),
  }
  const expectedEtag = input.ifMatch ? normalizeDocEtag(input.ifMatch) : undefined

  try {
    const written = await env.COMMUNITY_MEDIA.put(
      docContentKey(input.pageId),
      bytes,
      {
        httpMetadata: { contentType: "text/markdown; charset=utf-8" },
        customMetadata,
        ...(expectedEtag ? { onlyIf: { etagMatches: expectedEtag } } : {}),
      },
    )
    if (!written) {
      const current = await readDocFromR2(env, input.pageId)
      return { ok: false, status: 409, error: "Doc was modified by another writer", current }
    }
    return {
      ok: true,
      etag: normalizeDocEtag(written.etag || written.httpEtag || customMetadata.sha256!),
      ...(excerpt ? { excerpt } : {}),
      updatedAt,
      updatedBy: customMetadata.updatedBy!,
      title: resolvedTitle,
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : ""
    if (expectedEtag && /precondition|412|etag/i.test(message)) {
      const current = await readDocFromR2(env, input.pageId)
      return { ok: false, status: 409, error: "Doc was modified by another writer", current }
    }
    return { ok: false, status: 503, error: "Doc save failed; retry" }
  }
}

export async function deleteDocFromR2(
  env: DocStorageEnv,
  pageId: string,
): Promise<void> {
  if (!env.COMMUNITY_MEDIA) return
  await env.COMMUNITY_MEDIA.delete(docContentKey(pageId))
}

export function pageAssetKey(pageId: string, name: string): string {
  return `pages/${pageId}/assets/${name}`
}

export async function readPageAssetFromR2(
  env: DocStorageEnv,
  pageId: string,
  name: string,
): Promise<StoredPageAsset | null> {
  if (!env.COMMUNITY_MEDIA || !isSafeSlideAssetName(name)) return null
  const object = await env.COMMUNITY_MEDIA.get(pageAssetKey(pageId, name))
  if (!object || (!object.arrayBuffer && !object.body)) return null
  const etag = normalizeDocEtag(object.customMetadata?.sha256 || object.etag || object.httpEtag || "")
  return {
    ...(object.body ? { body: object.body } : {}),
    arrayBuffer: () => (object.arrayBuffer ? object.arrayBuffer() : new Response(object.body).arrayBuffer()),
    ...(object.size !== undefined ? { size: object.size } : {}),
    contentType: object.httpMetadata?.contentType ?? "application/octet-stream",
    etag,
  }
}

export async function writePageAssetToR2(
  env: DocStorageEnv,
  input: {
    pageId: string
    ownerUserId: string
    name: string
    bytes: Uint8Array
    contentType: string
  },
): Promise<{ ok: true; name: string; etag: string } | { ok: false; status: 400 | 503; error: string }> {
  if (!env.COMMUNITY_MEDIA) {
    return { ok: false, status: 503, error: "Page asset storage unavailable" }
  }
  if (!isSafeSlideAssetName(input.name)) {
    return { ok: false, status: 400, error: "Invalid asset filename" }
  }
  if (input.bytes.byteLength === 0 || input.bytes.byteLength > PAGE_ASSET_MAX_BYTES) {
    return { ok: false, status: 400, error: "Asset must be between 1 byte and 5 MiB" }
  }
  const sha256 = computeDocSha256(input.bytes)
  await env.COMMUNITY_MEDIA.put(pageAssetKey(input.pageId, input.name), input.bytes, {
    httpMetadata: { contentType: input.contentType },
    customMetadata: { ownerId: input.ownerUserId, sha256 },
  })
  return { ok: true, name: input.name, etag: sha256 }
}

export function pageThemeCssKey(pageId: string): string {
  return `pages/${pageId}/theme.css`
}

export async function readPageThemeCssFromR2(env: DocStorageEnv, pageId: string): Promise<string | null> {
  if (!env.COMMUNITY_MEDIA) return null
  const object = await env.COMMUNITY_MEDIA.get(pageThemeCssKey(pageId))
  return object ? await object.text() : null
}

export async function headPageThemeCssFromR2(
  env: DocStorageEnv,
  pageId: string,
): Promise<{ sha256: string } | null> {
  if (!env.COMMUNITY_MEDIA) return null
  const head = await env.COMMUNITY_MEDIA.head(pageThemeCssKey(pageId))
  if (!head) return null
  const sha256 = head.customMetadata?.sha256 || normalizeDocEtag(head.etag || head.httpEtag || "")
  return sha256 ? { sha256 } : null
}

export async function writePageThemeCssToR2(
  env: DocStorageEnv,
  input: { pageId: string; ownerUserId: string; css: string | null },
): Promise<{ ok: true; sha256: string | null } | { ok: false; status: 400 | 503; error: string }> {
  if (!env.COMMUNITY_MEDIA) return { ok: false, status: 503, error: "Slides theme storage unavailable" }
  const bytes = new TextEncoder().encode(input.css ?? "")
  if (bytes.byteLength > SLIDE_THEME_CSS_MAX_BYTES) return { ok: false, status: 400, error: "theme.css exceeds 64 KiB limit" }
  if (bytes.byteLength === 0) {
    await env.COMMUNITY_MEDIA.delete(pageThemeCssKey(input.pageId))
    return { ok: true, sha256: null }
  }
  const sha256 = computeDocSha256(bytes)
  await env.COMMUNITY_MEDIA.put(pageThemeCssKey(input.pageId), bytes, {
    httpMetadata: { contentType: "text/css; charset=utf-8" },
    customMetadata: { ownerId: input.ownerUserId, sha256 },
  })
  return { ok: true, sha256 }
}

export async function deletePageAssetsFromR2(
  env: DocStorageEnv,
  pageId: string,
): Promise<void> {
  const bucket = env.COMMUNITY_MEDIA
  if (!bucket) return
  await bucket.delete(pageThemeCssKey(pageId)).catch(() => {})
  if (!bucket.list) return
  const prefix = `pages/${pageId}/assets/`
  let cursor: string | undefined
  for (let page = 0; page < 50; page++) {
    const listing = await bucket.list({ prefix, limit: 500, ...(cursor ? { cursor } : {}) })
    const keys = listing.objects.map((obj) => obj.key)
    if (keys.length > 0) {
      await bucket.delete(keys)
    }
    if (!listing.truncated || !listing.cursor) break
    cursor = listing.cursor
  }
}

function publicDocEdgeCacheKey(token: string, variant?: string): Request {
  const base = `https://alook.internal/public-doc/${encodeURIComponent(token)}`
  if (!variant) return new Request(base, { method: "GET" })
  const hash = createHash("sha256").update(variant).digest("base64url")
  return new Request(`${base}?v=${encodeURIComponent(hash)}`, { method: "GET" })
}

function getDefaultEdgeCache(): Cache | null {
  const cachesObj = (globalThis as { caches?: { default?: Cache } }).caches
  return cachesObj?.default ?? null
}

export async function matchPublicDocEdgeCache(token: string, variant?: string): Promise<Response | null> {
  const cache = getDefaultEdgeCache()
  if (!cache) return null
  try {
    const hit = await cache.match(publicDocEdgeCacheKey(token, variant))
    if (!hit) return null
    const headers = new Headers(hit.headers)
    headers.set("Cache-Control", "private, no-cache")
    return new Response(hit.body, {
      status: hit.status,
      statusText: hit.statusText,
      headers,
    })
  } catch {
    return null
  }
}

export async function putPublicDocEdgeCache(
  token: string,
  response: Response,
  variant?: string,
): Promise<void> {
  const cache = getDefaultEdgeCache()
  if (!cache) return
  try {
    const cloned = response.clone()
    const headers = new Headers(cloned.headers)
    headers.set("Cache-Control", "public, max-age=300")
    await cache.put(
      publicDocEdgeCacheKey(token, variant),
      new Response(cloned.body, {
        status: cloned.status,
        statusText: cloned.statusText,
        headers,
      }),
    )
  } catch {
    // Best-effort edge cache populate
  }
}

export async function purgePublicDocEdgeCache(token: string | null | undefined, variant?: string): Promise<void> {
  if (!token) return
  const cache = getDefaultEdgeCache()
  if (!cache) return
  try {
    await cache.delete(publicDocEdgeCacheKey(token, variant))
  } catch {
    // Best-effort edge cache purge
  }
}

function isForwardedMessageEmbeds(raw: string | null | undefined): boolean {
  if (!raw) return false
  return Boolean(extractForwardedMessageFromEmbeds(parseRawEmbedsArray(raw)).card)
}

function isOwnerHouseholdAuthor(
  pageOwnerUserId: string,
  authorId: string | null | undefined,
  authorIsBot: boolean | null | undefined,
  authorOwnerUserId: string | null | undefined,
): boolean {
  return authorId === pageOwnerUserId
    || (Boolean(authorIsBot) && authorOwnerUserId === pageOwnerUserId)
}

export async function resolveDocAccess(
  db: Database,
  pageId: string,
  actor: DocAccessActor,
  sourceMessageId?: string,
  fallbackDb?: Database,
) {
  const viewerId = actor.kind === "work_thread_machine" ? (actor.ownerUserId ?? actor.userId) : actor.userId
  if (!viewerId) return null
  const find = async (targetDb: Database) => {
    if (sourceMessageId) {
      const linked = await queries.communityPage.getReadablePage(targetDb, pageId, viewerId, sourceMessageId)
      if (linked) {
        return {
          page: linked,
          linkedChannel: {
            channelId: linked.channelId,
            channelType: linked.channelType,
            canDelegateEdit:
              !isForwardedMessageEmbeds(linked.sourceMessageEmbeds)
              && isOwnerHouseholdAuthor(
                linked.ownerUserId,
                linked.sourceAuthorId,
                linked.sourceAuthorIsBot,
                linked.sourceAuthorOwnerUserId,
              ),
          },
        }
      }
      return null
    }
    const resource = await queries.communityPage.getReadableResource(targetDb, pageId, viewerId)
    if (!resource) return null
    return { page: resource, linkedChannel: null }
  }

  let resolved = await find(db)
  if (!resolved && fallbackDb && fallbackDb !== db) {
    resolved = await find(fallbackDb)
  }
  if (!resolved || !isMarkdownBackedPageType(resolved.page.type)) return null

  const { page, linkedChannel } = resolved
  const isOwner = actor.kind === "human" && page.ownerUserId === actor.userId
  const isHouseholdAgent =
    (actor.kind === "bot" || actor.kind === "work_thread_machine")
    && (actor.ownerUserId ?? actor.userId) === page.ownerUserId
  if (isOwner || isHouseholdAgent) {
    return {
      page,
      canEdit: true,
      canManageShare: isOwner,
    }
  }
  if (actor.kind === "work_thread_machine") {
    return { page, canEdit: false, canManageShare: false }
  }

  if (linkedChannel) {
    if (!linkedChannel.canDelegateEdit) {
      return { page, canEdit: false, canManageShare: false }
    }
    const commAccess = await requireMessageSurfaceCommunicationAccess(db, linkedChannel.channelId, viewerId)
    return { page, canEdit: commAccess.ok, canManageShare: false }
  }

  const channels = await queries.communityPage.listReadablePageChannels(db, page.id, viewerId)
  const uniqueChannelIds = [
    ...new Set(
      channels
        .filter(
          (entry) =>
            !isForwardedMessageEmbeds(entry.messageEmbeds)
            && isOwnerHouseholdAuthor(
              page.ownerUserId,
              entry.authorId,
              entry.authorIsBot,
              entry.authorOwnerUserId,
            ),
        )
        .map((entry) => entry.channelId),
    ),
  ]
  if (uniqueChannelIds.length > 0) {
    const accessResults = await Promise.all(
      uniqueChannelIds.map((channelId) =>
        requireMessageSurfaceCommunicationAccess(db, channelId, viewerId),
      ),
    )
    if (accessResults.some((result) => result.ok)) {
      return { page, canEdit: true, canManageShare: false }
    }
  }
  return { page, canEdit: false, canManageShare: false }
}
