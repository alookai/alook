import { createHash } from "node:crypto"
import {
  ALOOK_DOC_MAX_BYTES,
  deriveDocTitle,
  extractDocExcerpt,
  extractForwardedMessageFromEmbeds,
  formatAccessDeniedError,
} from "../index"
import { scopeForChannel, type ActorVisibilityScope } from "./actor-egress"
import { parseRawEmbedsArray } from "./decision-card"
import { queries, type Database } from "../db/exports"
import { visibilityScopeKey } from "../db/queries/community/user-profile"
import type { ReadablePageRow } from "../db/queries/community/page"
import {
  requireMessageSurfaceCommunicationAccessBatch,
  type MessageSurfaceAccess,
} from "./permissions"

import { encodeDashboardCardExcerpt, parseDashboardContent } from "./dashboard"
import { ALOOK_DOC_PAGE_KINDS, isStaticHtmlPageType, type AlookDocPageKind } from "./page"
import { isSafeSlideAssetName } from "./slide-markdown"
import { SLIDE_THEME_CSS_MAX_BYTES } from "./slide-theme-css"

export const PAGE_ASSET_MAX_BYTES = 5 * 1024 * 1024
export const SLIDES_MAX_ASSETS = 200

export function isDocBackedPageType(type: string): type is AlookDocPageKind {
  return (ALOOK_DOC_PAGE_KINDS as readonly string[]).includes(type)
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
  notModified?: boolean
}

export interface DocStorageBucket {
  get(
    key: string,
    options?: { onlyIf?: Headers | { etagDoesNotMatch?: string } },
  ): Promise<{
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
    httpMetadata?: { contentType?: string }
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

export function buildDashboardCompositeEtag(docEtag: string, title: string): string {
  return `${docEtag}:${createHash("sha256").update(title).digest("hex").slice(0, 12)}`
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
    type?: AlookDocPageKind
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
  const isDashboard = input.type === "dashboard"
  let resolvedTitle: string
  let excerpt: string | undefined
  if (isDashboard) {
    const parsed = parseDashboardContent(input.markdown)
    if (!parsed.ok) {
      return { ok: false, status: 400, error: parsed.error }
    }
    resolvedTitle = (input.title.trim() || "Untitled dashboard").slice(0, 256)
    excerpt = encodeDashboardCardExcerpt(parsed.data)
  } else {
    resolvedTitle = input.title.trim() || deriveDocTitle(input.markdown)
    excerpt = extractDocExcerpt(input.markdown)
  }
  const updatedAt = new Date().toISOString()
  const contentType = isDashboard
    ? "application/json; charset=utf-8"
    : "text/markdown; charset=utf-8"
  const customMetadata: Record<string, string> = {
    ownerId: input.ownerUserId,
    title: resolvedTitle.slice(0, 256),
    updatedAt,
    updatedBy: input.updatedBy.slice(0, 128),
    sha256: computeDocSha256(bytes),
    ...(excerpt ? { excerpt } : {}),
  }
  const expectedEtag = input.ifMatch !== undefined ? normalizeDocEtag(input.ifMatch) : undefined
  if (input.ifMatch !== undefined && !expectedEtag) {
    const current = await readDocFromR2(env, input.pageId)
    return { ok: false, status: 409, error: "Doc was modified by another writer", current }
  }

  try {
    const written = await env.COMMUNITY_MEDIA.put(
      docContentKey(input.pageId),
      bytes,
      {
        httpMetadata: { contentType },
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

function notModifiedAsset(contentType: string | undefined, etag: string): StoredPageAsset {
  return {
    notModified: true,
    arrayBuffer: async () => new ArrayBuffer(0),
    contentType: contentType ?? "application/octet-stream",
    etag,
  }
}

async function readConditionalR2Blob(
  bucket: DocStorageBucket,
  key: string,
  ifNoneMatch?: string | null,
): Promise<StoredPageAsset | null> {
  const inm = ifNoneMatch?.trim() || null
  if (inm && typeof bucket.head === "function") {
    const head = await bucket.head(key)
    if (!head) return null
    const headEtag = normalizeDocEtag(head.customMetadata?.sha256 || head.etag || head.httpEtag || "")
    if (headEtag && matchesIfNoneMatch(inm, headEtag)) {
      return notModifiedAsset(head.httpMetadata?.contentType, headEtag)
    }
  }
  const object = inm
    ? await bucket.get(key, { onlyIf: new Headers({ "if-none-match": inm }) }).catch(() => bucket.get(key))
    : await bucket.get(key)
  if (!object) return null
  const etag = normalizeDocEtag(object.customMetadata?.sha256 || object.etag || object.httpEtag || "")
  if (inm && !object.body && !object.arrayBuffer) {
    return notModifiedAsset(object.httpMetadata?.contentType, etag)
  }
  if (!object.arrayBuffer && !object.body) return null
  return {
    ...(object.body ? { body: object.body } : {}),
    arrayBuffer: () => (object.arrayBuffer ? object.arrayBuffer() : new Response(object.body).arrayBuffer()),
    ...(object.size !== undefined ? { size: object.size } : {}),
    contentType: object.httpMetadata?.contentType ?? "application/octet-stream",
    etag,
  }
}

export async function readPageAssetFromR2(
  env: DocStorageEnv,
  pageId: string,
  name: string,
  ifNoneMatch?: string | null,
): Promise<StoredPageAsset | null> {
  if (!env.COMMUNITY_MEDIA || !isSafeSlideAssetName(name)) return null
  return readConditionalR2Blob(env.COMMUNITY_MEDIA, pageAssetKey(pageId, name), ifNoneMatch)
}

export async function readPageCoverFromR2(
  env: DocStorageEnv,
  coverKey: string,
  ifNoneMatch?: string | null,
): Promise<StoredPageAsset | null> {
  if (!env.COMMUNITY_MEDIA) return null
  return readConditionalR2Blob(env.COMMUNITY_MEDIA, coverKey, ifNoneMatch)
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

function publicDocEdgeCacheKey(cacheOrigin: string, token: string, variant?: string): Request {
  const base = `${cacheOrigin}/__alook_edge/public-doc/${encodeURIComponent(token)}`
  if (!variant) return new Request(base, { method: "GET" })
  const hash = createHash("sha256").update(variant).digest("base64url")
  return new Request(`${base}?v=${encodeURIComponent(hash)}`, { method: "GET" })
}

function getDefaultEdgeCache(): Cache | null {
  const cachesObj = (globalThis as { caches?: { default?: Cache } }).caches
  return cachesObj?.default ?? null
}

export async function matchPublicDocEdgeCache(
  cacheOrigin: string | null,
  token: string,
  variant?: string,
): Promise<Response | null> {
  if (!cacheOrigin) return null
  const cache = getDefaultEdgeCache()
  if (!cache) return null
  try {
    const hit = await cache.match(publicDocEdgeCacheKey(cacheOrigin, token, variant))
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
  cacheOrigin: string | null,
  token: string,
  response: Response,
  variant?: string,
): Promise<void> {
  if (!cacheOrigin) return
  const cache = getDefaultEdgeCache()
  if (!cache) return
  try {
    const cloned = response.clone()
    const headers = new Headers(cloned.headers)
    headers.set("Cache-Control", "public, max-age=300")
    await cache.put(
      publicDocEdgeCacheKey(cacheOrigin, token, variant),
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

const PUBLIC_SLIDE_ASSET_EDGE_CACHE_TTL_S = 15
const PUBLIC_SLIDE_ASSET_EDGE_CACHE_MAX_BYTES = 2 * 1024 * 1024
const MAX_TRACKED_SLIDE_ASSET_TOKENS = 256
const MAX_TRACKED_SLIDE_ASSETS_PER_TOKEN = 64
const trackedSlideAssetsByToken = new Map<string, Set<string>>()

function publicSlideAssetEdgeCacheKey(cacheOrigin: string, token: string, name: string): Request {
  const encodedToken = encodeURIComponent(token)
  const encodedName = encodeURIComponent(name)
  return new Request(
    `${cacheOrigin}/__alook_edge/public-slide-asset/${encodedToken}/${encodedName}`,
    { method: "GET" },
  )
}

function slideAssetTrackingKey(cacheOrigin: string, token: string): string {
  return `${cacheOrigin}\0${token}`
}

function recordTrackedSlideAsset(cacheOrigin: string, token: string, name: string): void {
  const trackingKey = slideAssetTrackingKey(cacheOrigin, token)
  let names = trackedSlideAssetsByToken.get(trackingKey)
  if (!names) {
    if (trackedSlideAssetsByToken.size >= MAX_TRACKED_SLIDE_ASSET_TOKENS) {
      const oldestToken = trackedSlideAssetsByToken.keys().next().value
      if (oldestToken !== undefined) trackedSlideAssetsByToken.delete(oldestToken)
    }
    names = new Set()
    trackedSlideAssetsByToken.set(trackingKey, names)
  }
  if (names.size >= MAX_TRACKED_SLIDE_ASSETS_PER_TOKEN && !names.has(name)) {
    const oldestName = names.values().next().value
    if (oldestName !== undefined) names.delete(oldestName)
  }
  names.add(name)
}

export async function matchPublicSlideAssetEdgeCache(
  cacheOrigin: string | null,
  token: string,
  name: string,
): Promise<Response | null> {
  if (!cacheOrigin) return null
  const cache = getDefaultEdgeCache()
  if (!cache) return null
  try {
    const hit = await cache.match(publicSlideAssetEdgeCacheKey(cacheOrigin, token, name))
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

export async function putPublicSlideAssetEdgeCache(
  cacheOrigin: string | null,
  token: string,
  name: string,
  response: Response,
): Promise<void> {
  if (!cacheOrigin) return
  if (response.status !== 200) return
  const cacheControl = response.headers.get("cache-control") ?? ""
  if (cacheControl.toLowerCase().includes("no-store")) return
  const contentLength = Number(response.headers.get("content-length"))
  if (
    !Number.isFinite(contentLength)
    || contentLength <= 0
    || contentLength > PUBLIC_SLIDE_ASSET_EDGE_CACHE_MAX_BYTES
  ) {
    return
  }
  const cache = getDefaultEdgeCache()
  if (!cache) return
  let cloned: Response | undefined
  try {
    cloned = response.clone()
    const headers = new Headers(cloned.headers)
    headers.set("Cache-Control", `public, max-age=${PUBLIC_SLIDE_ASSET_EDGE_CACHE_TTL_S}`)
    await cache.put(
      publicSlideAssetEdgeCacheKey(cacheOrigin, token, name),
      new Response(cloned.body, {
        status: cloned.status,
        statusText: cloned.statusText,
        headers,
      }),
    )
    recordTrackedSlideAsset(cacheOrigin, token, name)
  } catch {
    await cloned?.body?.cancel().catch(() => {})
  }
}

export async function purgePublicDocEdgeCache(
  cacheOrigin: string | null,
  token: string | null | undefined,
  variant?: string,
): Promise<void> {
  if (!cacheOrigin || !token) return
  const trackingKey = slideAssetTrackingKey(cacheOrigin, token)
  const trackedAssets = trackedSlideAssetsByToken.get(trackingKey)
  if (trackedAssets) trackedSlideAssetsByToken.delete(trackingKey)
  const cache = getDefaultEdgeCache()
  if (!cache) return
  const deletes: Promise<unknown>[] = [cache.delete(publicDocEdgeCacheKey(cacheOrigin, token, variant))]
  if (trackedAssets) {
    for (const name of trackedAssets) {
      deletes.push(cache.delete(publicSlideAssetEdgeCacheKey(cacheOrigin, token, name)))
    }
  }
  await Promise.allSettled(deletes)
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

async function findReadablePageForActor(
  db: Database,
  pageId: string,
  actor: DocAccessActor,
  sourceMessageId?: string,
  fallbackDb?: Database,
) {
  const viewerId = actor.userId
  if (!viewerId) return null
  const find = async (targetDb: Database) => {
    if (sourceMessageId) {
      const linked = await queries.communityPage.getReadablePage(targetDb, pageId, viewerId, sourceMessageId)
      return linked ? { page: linked, linked } : null
    }
    const resource = await queries.communityPage.getReadableResource(targetDb, pageId, viewerId)
    return resource ? { page: resource, linked: null } : null
  }
  let activeDb = db
  let resolved = await find(db)
  if (!resolved && fallbackDb && fallbackDb !== db) {
    resolved = await find(fallbackDb)
    activeDb = fallbackDb
  }
  if (!resolved) return null
  const isOwner = actor.kind === "human" && resolved.page.ownerUserId === actor.userId
  const isHouseholdAgent = actor.kind === "bot" && actor.ownerUserId === resolved.page.ownerUserId
  return { ...resolved, activeDb, viewerId, isOwner, isHousehold: isOwner || isHouseholdAgent }
}

function pageChannelVisibilityScope(viewerId: string, channel: { serverId?: string | null; type?: string | null }): ActorVisibilityScope {
  const scope = scopeForChannel(viewerId, channel)
  return scope.kind === "server" ? { ...scope, revealToOwner: true } : scope
}

type PageWritableChannel = {
  channelId: string
  scope: ActorVisibilityScope
}

function isArchivedSurface(access: MessageSurfaceAccess): boolean {
  return Boolean(
    access.channel?.archived
    || (access.surface === "channel" && access.parentChannel?.archived),
  )
}

export async function authorizeHouseholdBotPageMutation(
  db: Database,
  pageId: string,
  botUserId: string,
): Promise<{ ok: true } | { ok: false; status: 403; error: string }> {
  if (
    typeof (db as { select?: unknown })?.select !== "function"
    || typeof queries.communityPage?.isPageBoundToReadOnlyServerForBot !== "function"
  ) {
    return { ok: true }
  }
  if (await queries.communityPage.isPageBoundToReadOnlyServerForBot(db, pageId, botUserId)) {
    return {
      ok: false,
      status: 403,
      error: formatAccessDeniedError("server_read_only", "This page is read-only"),
    }
  }
  return { ok: true }
}

export async function resolvePageDelegation<
  TPage extends { id: string; ownerUserId: string; botId: string | null },
>(
  db: Database,
  page: TPage,
  linked: ReadablePageRow | null,
  actor: DocAccessActor,
) {
  const viewerId = actor.userId
  const isOwner = actor.kind === "human" && page.ownerUserId === actor.userId
  const isHousehold = isOwner || (actor.kind === "bot" && actor.ownerUserId === page.ownerUserId)
  const makeResult = (
    canWrite: boolean,
    canManageShare: boolean,
    writableChannels: PageWritableChannel[] = [],
    writeDeniedError?: string,
  ) => ({
    page,
    canWrite,
    canManageShare,
    isHousehold,
    visibilityScopes: writableChannels.map((c) => c.scope),
    writableChannels,
    ...(writeDeniedError ? { writeDeniedError } : {}),
  })
  if (isOwner) return makeResult(true, true)
  if (isHousehold) {
    if (!viewerId) return makeResult(false, false)
    const authz = await authorizeHouseholdBotPageMutation(db, page.id, viewerId)
    return authz.ok ? makeResult(true, false) : makeResult(false, false, [], authz.error)
  }
  if (!viewerId) return makeResult(false, false)

  const candidates = linked
    ? [{ channelId: linked.channelId, serverId: linked.channelServerId, type: linked.channelType, embeds: linked.sourceMessageEmbeds, authorId: linked.sourceAuthorId, authorIsBot: linked.sourceAuthorIsBot, authorOwnerUserId: linked.sourceAuthorOwnerUserId }]
    : (await queries.communityPage.listReadablePageChannels(db, page.id, viewerId)).map((e) => ({
        channelId: e.channelId, serverId: e.channelServerId, type: e.channelType, embeds: e.messageEmbeds, authorId: e.authorId, authorIsBot: e.authorIsBot, authorOwnerUserId: e.authorOwnerUserId,
      }))
  const eligible = new Map<string, { serverId: string | null; type: string }>()
  for (const c of candidates) {
    if (!isForwardedMessageEmbeds(c.embeds) && isOwnerHouseholdAuthor(page.ownerUserId, c.authorId, c.authorIsBot, c.authorOwnerUserId)) {
      eligible.set(c.channelId, { serverId: c.serverId, type: c.type })
    }
  }
  const eligibleEntries = [...eligible.entries()]
  if (eligibleEntries.length === 0) return makeResult(false, false)
  const accessByChannel = await requireMessageSurfaceCommunicationAccessBatch(
    db,
    eligibleEntries.map(([channelId]) => channelId),
    viewerId,
  )
  const writableChannels = eligibleEntries
    .filter(([channelId]) => {
      const res = accessByChannel.get(channelId)
      return Boolean(res?.ok && !isArchivedSurface(res.value))
    })
    .map(([channelId, meta]) => ({ channelId, scope: pageChannelVisibilityScope(viewerId, meta) }))
  return makeResult(writableChannels.length > 0, false, writableChannels)
}

export async function resolvePageCreatorBot(
  db: Database,
  access: {
    page: { botId: string | null; ownerUserId: string; type?: string }
    canWrite: boolean
    visibilityScopes: readonly ActorVisibilityScope[]
    writableChannels?: readonly PageWritableChannel[]
  },
  viewerId: string,
): Promise<{ id: string; name: string } | null> {
  if (
    !access.page.botId
    || (access.page.type !== undefined && !isStaticHtmlPageType(access.page.type))
    || !access.canWrite
  ) {
    return null
  }
  const isOwner = viewerId === access.page.ownerUserId
  const channels = access.writableChannels ?? []
  if (!isOwner && channels.length === 0) return null

  const [[bot], blocked] = await Promise.all([
    queries.user.getUsersByIdsInternal(db, [access.page.botId]),
    isOwner ? Promise.resolve(false) : queries.communityFriendship.isBlocked(db, viewerId, access.page.botId),
  ])
  if (!bot || !bot.isBot || bot.deletedAt || bot.ownerUserId !== access.page.ownerUserId || blocked) return null
  if (isOwner) return { id: bot.id, name: bot.name }

  const isRevealedServerSelfOrOwner = (
    scope: Extract<ActorVisibilityScope, { kind: "server" }>,
  ) => Boolean(scope.revealToOwner && (scope.viewerId === bot.id || scope.viewerId === bot.ownerUserId))

  const allServerIds = new Set<string>()
  const hiddenCheckServerIds = new Set<string>()
  const uniqueNonServerScopes = new Map<string, Exclude<ActorVisibilityScope, { kind: "server" }>>()
  for (const { scope } of channels) {
    if (scope.kind === "server") {
      allServerIds.add(scope.serverId)
      if (!isRevealedServerSelfOrOwner(scope)) hiddenCheckServerIds.add(scope.serverId)
    } else {
      const key = visibilityScopeKey(scope)
      if (!uniqueNonServerScopes.has(key)) uniqueNonServerScopes.set(key, scope)
    }
  }

  const [hiddenServerIds, bannedServerIds, nonServerHiddenEntries] = await Promise.all([
    hiddenCheckServerIds.size === 0
      ? Promise.resolve(new Set<string>())
      : queries.communityUserProfile.resolveHiddenBotServerIds(db, [...hiddenCheckServerIds], bot),
    allServerIds.size === 0
      ? Promise.resolve(new Set<string>())
      : queries.communityBan.findBannedServerIds(db, [...allServerIds], bot.id, access.page.ownerUserId),
    Promise.all(
      [...uniqueNonServerScopes.entries()].map(async ([key, scope]) => [
        key,
        (await queries.communityUserProfile.resolveHiddenBotIds(db, scope, [bot])).has(bot.id),
      ] as const),
    ),
  ])
  const hiddenNonServerKeys = new Set(
    nonServerHiddenEntries.filter(([, hidden]) => hidden).map(([key]) => key),
  )

  const survivingChannelIds = channels
    .filter(({ scope }) => {
      if (scope.kind === "server") {
        return (isRevealedServerSelfOrOwner(scope) || !hiddenServerIds.has(scope.serverId))
          && !bannedServerIds.has(scope.serverId)
      }
      return !hiddenNonServerKeys.has(visibilityScopeKey(scope))
    })
    .map((c) => c.channelId)
  if (survivingChannelIds.length === 0) return null

  const [surfaceAccess, notifLookup] = await Promise.all([
    requireMessageSurfaceCommunicationAccessBatch(db, survivingChannelIds, bot.id),
    queries.communityNotificationEligibility.loadUserNotificationSettingLookup(db, bot.id),
  ])
  const scopeByChannelId = new Map(channels.map((c) => [c.channelId, c.scope]))
  const hasWakeableChannel = [...surfaceAccess.entries()].some(([channelId, r]) => {
    if (!r.ok || isArchivedSurface(r.value)) return false
    const scope = scopeByChannelId.get(channelId)
    const ch = r.value.channel ?? {
      id: channelId,
      serverId: scope?.kind === "server" ? scope.serverId : null,
      parentChannelId: null,
    }
    const parentDefaultNotificationLevel =
      r.value.surface === "channel" ? r.value.parentChannel?.defaultNotificationLevel : null
    const level = queries.communityNotificationEligibility.resolveEffectiveNotificationLevel(
      notifLookup,
      { ...ch, parentDefaultNotificationLevel },
    )
    return queries.communityNotificationEligibility.notificationLevelAllowsMentions(level)
  })
  return hasWakeableChannel ? { id: bot.id, name: bot.name } : null
}

export async function resolvePageInteractiveAccess(
  db: Database,
  pageId: string,
  actor: DocAccessActor,
  sourceMessageId?: string,
  fallbackDb?: Database,
) {
  const resolved = await findReadablePageForActor(db, pageId, actor, sourceMessageId, fallbackDb)
  if (!resolved || !isStaticHtmlPageType(resolved.page.type)) return null
  return resolvePageDelegation(resolved.activeDb, resolved.page, resolved.linked, actor)
}

export async function resolveDocAccess(
  db: Database,
  pageId: string,
  actor: DocAccessActor,
  sourceMessageId?: string,
  fallbackDb?: Database,
) {
  const resolved = await findReadablePageForActor(db, pageId, actor, sourceMessageId, fallbackDb)
  if (!resolved || !isDocBackedPageType(resolved.page.type)) return null
  const access = await resolvePageDelegation(resolved.activeDb, resolved.page, resolved.linked, actor)
  return {
    page: access.page,
    canEdit:
      resolved.page.type === "dashboard"
        ? resolved.isHousehold && access.canWrite
        : access.canWrite,
    canManageShare: access.canManageShare,
    ...(access.writeDeniedError ? { writeDeniedError: access.writeDeniedError } : {}),
  }
}
