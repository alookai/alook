import { createHash } from "node:crypto"
import {
  ALOOK_DOC_MAX_BYTES,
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
import {
  ALOOK_DOC_PAGE_KINDS,
  isStaticHtmlPageType,
  PAGE_BUNDLE_POLICIES,
  type AlookDocPageKind,
  type AlookPageAssetItem,
} from "./page"
import {
  deriveDocPageTitle,
  extractSkillExcerpt,
  inferSkillAssetContentType,
  isSafePageAssetPath,
  parseSkillFrontmatter,
  skillAssetBasename,
} from "./skill-markdown"
import { markdownToDocJson, type DocNode } from "./doc-markdown"
import { SLIDE_THEME_CSS_MAX_BYTES } from "./slide-theme-css"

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
    include?: Array<"httpMetadata" | "customMetadata">
  }): Promise<{
    objects: Array<{
      key: string
      size?: number
      etag?: string
      httpEtag?: string
      uploaded?: Date
      httpMetadata?: { contentType?: string }
      customMetadata?: Record<string, string>
    }>
    truncated: boolean
    cursor?: string
  }>
}

export interface DocStorageEnv {
  COMMUNITY_MEDIA?: DocStorageBucket
}

export type DocAccessActor =
  | { kind: "human"; userId: string }
  | { kind: "bot"; userId: string; ownerUserId: string }

const DOC_AST_CACHE_VERSION = 1

function docContentKey(pageId: string): string {
  return `docs/${pageId}/content.md`
}

export function docAstKey(pageId: string): string {
  return `docs/${pageId}/ast.json`
}

export interface StoredDocAst {
  sourceEtag: string
  doc: DocNode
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

export function buildBundleCompositeEtag(
  docEtag: string,
  opts?: {
    title?: string | null
    themeHash?: string | null
    assets?: readonly Pick<AlookPageAssetItem, "path" | "size" | "etag" | "updatedAt">[] | null
  },
): string {
  let etag = docEtag
  if (opts?.themeHash) etag = `${etag}:${opts.themeHash.slice(0, 16)}`
  if (opts?.title) {
    etag = `${etag}:${createHash("sha256").update(opts.title).digest("hex").slice(0, 12)}`
  }
  if (opts?.assets && opts.assets.length > 0) {
    const payload = opts.assets
      .map((a) => `${a.path}:${a.size}:${a.etag ?? a.updatedAt}`)
      .join("\n")
    etag = `${etag}:${createHash("sha256").update(payload).digest("hex").slice(0, 12)}`
  }
  return etag
}

function computeDocSha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex")
}

function extractDocMetadata(
  obj: { etag?: string; httpEtag?: string; customMetadata?: Record<string, string> },
) {
  const meta = obj.customMetadata ?? {}
  return {
    etag: normalizeDocEtag(obj.etag || obj.httpEtag || ""),
    ...(meta.title ? { title: meta.title } : {}),
    ...(meta.excerpt ? { excerpt: meta.excerpt } : {}),
    ...(meta.updatedAt ? { updatedAt: meta.updatedAt } : {}),
    ...(meta.updatedBy ? { updatedBy: meta.updatedBy } : {}),
  }
}

export async function readDocFromR2(env: DocStorageEnv, pageId: string): Promise<StoredDocContent | null> {
  const object = env.COMMUNITY_MEDIA ? await env.COMMUNITY_MEDIA.get(docContentKey(pageId)) : null
  if (!object) return null
  return { markdown: await object.text(), ...extractDocMetadata(object) }
}

export async function readDocAstFromR2(env: DocStorageEnv, pageId: string): Promise<StoredDocAst | null> {
  if (!env.COMMUNITY_MEDIA) return null
  const object = await env.COMMUNITY_MEDIA.get(docAstKey(pageId)).catch(() => null)
  if (!object) return null
  try {
    const parsed: unknown = JSON.parse(await object.text())
    if (
      typeof parsed === "object"
      && parsed !== null
      && (parsed as { version?: unknown }).version === DOC_AST_CACHE_VERSION
      && typeof (parsed as { sourceEtag?: unknown }).sourceEtag === "string"
      && typeof (parsed as { doc?: { type?: unknown } }).doc?.type === "string"
      && (parsed as { doc: { type: string } }).doc.type === "doc"
    ) {
      const sourceEtag = normalizeDocEtag((parsed as { sourceEtag: string }).sourceEtag)
      if (!sourceEtag) return null
      return { sourceEtag, doc: (parsed as { doc: DocNode }).doc }
    }
  } catch {
    return null
  }
  return null
}

export async function headDocMetadataFromR2(
  env: DocStorageEnv,
  pageId: string,
): Promise<{ etag: string; excerpt?: string; title?: string; updatedAt?: string; updatedBy?: string } | null> {
  const head = env.COMMUNITY_MEDIA ? await env.COMMUNITY_MEDIA.head(docContentKey(pageId)) : null
  return head ? extractDocMetadata(head) : null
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
  const docKind: AlookDocPageKind = input.type ?? "docs"
  const isDashboard = docKind === "dashboard"
  let excerpt: string | undefined
  if (isDashboard) {
    const parsed = parseDashboardContent(input.markdown)
    if (!parsed.ok) {
      return { ok: false, status: 400, error: parsed.error }
    }
    excerpt = encodeDashboardCardExcerpt(parsed.data)
  } else {
    excerpt = docKind === "skill" ? extractSkillExcerpt(input.markdown) : extractDocExcerpt(input.markdown)
  }
  const resolvedTitle = deriveDocPageTitle(docKind, input.markdown, input.title)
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
  const docConflict = async () => ({
    ok: false as const,
    status: 409 as const,
    error: "Doc was modified by another writer",
    current: await readDocFromR2(env, input.pageId),
  })
  const expectedEtag = input.ifMatch !== undefined ? normalizeDocEtag(input.ifMatch) : undefined
  if (input.ifMatch !== undefined && !expectedEtag) return docConflict()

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
    if (!written) return docConflict()
    const etag = normalizeDocEtag(written.etag || written.httpEtag || customMetadata.sha256!)
    if (docKind === "docs" || docKind === "skill") {
      const bodyMarkdown = docKind === "skill" ? parseSkillFrontmatter(input.markdown).bodyMarkdown : input.markdown
      const astBytes = new TextEncoder().encode(JSON.stringify({
        version: DOC_AST_CACHE_VERSION,
        sourceEtag: etag,
        doc: markdownToDocJson(bodyMarkdown),
      }))
      await env.COMMUNITY_MEDIA.put(docAstKey(input.pageId), astBytes, {
        httpMetadata: { contentType: "application/json; charset=utf-8" },
        customMetadata: {
          ownerId: input.ownerUserId,
          sourceEtag: etag,
          version: String(DOC_AST_CACHE_VERSION),
        },
      }).catch(() => undefined)
    }
    return {
      ok: true,
      etag,
      ...(excerpt ? { excerpt } : {}),
      updatedAt,
      updatedBy: customMetadata.updatedBy!,
      title: resolvedTitle,
    }
  } catch (error) {
    if (expectedEtag && /precondition|412|etag/i.test(error instanceof Error ? error.message : "")) {
      return docConflict()
    }
    return { ok: false, status: 503, error: "Doc save failed; retry" }
  }
}

export async function deleteDocFromR2(env: DocStorageEnv, pageId: string): Promise<void> {
  if (!env.COMMUNITY_MEDIA) return
  await env.COMMUNITY_MEDIA.delete([docContentKey(pageId), docAstKey(pageId)])
}

export const pageAssetKey = (pageId: string, name: string): string => `pages/${pageId}/assets/${name}`

function r2ObjectEtag(
  obj: { customMetadata?: Record<string, string>; etag?: string; httpEtag?: string } | null,
): string {
  return obj ? normalizeDocEtag(obj.customMetadata?.sha256 || obj.etag || obj.httpEtag || "") : ""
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
    const headEtag = r2ObjectEtag(head)
    if (headEtag && matchesIfNoneMatch(inm, headEtag)) {
      return notModifiedAsset(head.httpMetadata?.contentType, headEtag)
    }
  }
  const object = inm
    ? await bucket.get(key, { onlyIf: new Headers({ "if-none-match": inm }) }).catch(() => bucket.get(key))
    : await bucket.get(key)
  if (!object) return null
  const etag = r2ObjectEtag(object)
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
  kind: AlookDocPageKind = "slides",
): Promise<StoredPageAsset | null> {
  const policy = PAGE_BUNDLE_POLICIES[kind]
  if (!env.COMMUNITY_MEDIA || !policy.supportsFiles || !isSafePageAssetPath(name, policy.entryFileName)) {
    return null
  }
  return readConditionalR2Blob(env.COMMUNITY_MEDIA, pageAssetKey(pageId, name), ifNoneMatch)
}

export async function readPageCoverFromR2(
  env: DocStorageEnv,
  coverKey: string,
  ifNoneMatch?: string | null,
): Promise<StoredPageAsset | null> {
  return env.COMMUNITY_MEDIA ? readConditionalR2Blob(env.COMMUNITY_MEDIA, coverKey, ifNoneMatch) : null
}

async function assetConflictResult(bucket: DocStorageBucket, key: string) {
  const currentEtag = r2ObjectEtag(await bucket.head(key)) || null
  return { ok: false as const, status: 409 as const, error: "Asset was modified by another writer", currentEtag }
}

export async function writePageAssetToR2(
  env: DocStorageEnv,
  input: {
    pageId: string
    ownerUserId: string
    name: string
    bytes: Uint8Array
    contentType: string
    kind?: AlookDocPageKind
    ifMatch?: string
  },
): Promise<
  | { ok: true; name: string; etag: string }
  | { ok: false; status: 400 | 409 | 503; error: string; currentEtag?: string | null }
> {
  const bucket = env.COMMUNITY_MEDIA
  if (!bucket) return { ok: false, status: 503, error: "Page asset storage unavailable" }
  const policy = PAGE_BUNDLE_POLICIES[input.kind ?? "slides"]
  if (!policy.supportsFiles || !isSafePageAssetPath(input.name, policy.entryFileName)) {
    return { ok: false, status: 400, error: "Invalid page asset path" }
  }
  if (input.bytes.byteLength > policy.maxAssetBytes) {
    const maxMiB = Math.round(policy.maxAssetBytes / (1024 * 1024))
    return { ok: false, status: 400, error: `Asset exceeds ${maxMiB} MiB limit` }
  }
  const key = pageAssetKey(input.pageId, input.name)
  let r2OnlyIf: { etagMatches: string } | undefined
  if (input.ifMatch !== undefined) {
    const expected = normalizeDocEtag(input.ifMatch)
    const head = await bucket.head(key)
    const currentEtag = r2ObjectEtag(head) || null
    if (!expected || !currentEtag || currentEtag !== expected) {
      return { ok: false, status: 409, error: "Asset was modified by another writer", currentEtag }
    }
    const rawR2Etag = normalizeDocEtag(head?.etag || head?.httpEtag || "")
    if (rawR2Etag) r2OnlyIf = { etagMatches: rawR2Etag }
  }
  const sha256 = computeDocSha256(input.bytes)
  try {
    const written = await bucket.put(key, input.bytes, {
      httpMetadata: { contentType: input.contentType },
      customMetadata: { ownerId: input.ownerUserId, sha256 },
      ...(r2OnlyIf ? { onlyIf: r2OnlyIf } : {}),
    })
    if (r2OnlyIf && !written) return assetConflictResult(bucket, key)
  } catch (error) {
    if (r2OnlyIf && /precondition|412|etag/i.test(error instanceof Error ? error.message : "")) {
      return assetConflictResult(bucket, key)
    }
    if (!r2OnlyIf) throw error
    return { ok: false, status: 503, error: "Asset save failed; retry" }
  }
  return { ok: true, name: input.name, etag: sha256 }
}

export async function listPageAssetsFromR2(
  env: DocStorageEnv,
  pageId: string,
  kind: AlookDocPageKind = "skill",
  maxItems?: number,
): Promise<{ assets: AlookPageAssetItem[]; truncated: boolean }> {
  const bucket = env.COMMUNITY_MEDIA
  const policy = PAGE_BUNDLE_POLICIES[kind]
  if (!bucket?.list || !policy.supportsFiles) return { assets: [], truncated: false }
  const limit = maxItems ?? policy.maxAssets
  const prefix = `pages/${pageId}/assets/`
  const assets: AlookPageAssetItem[] = []
  let truncated = false
  let cursor: string | undefined
  for (let page = 0; page < 10; page += 1) {
    const listing = await bucket.list({
      prefix,
      limit: Math.min(limit + 10, 500),
      include: ["httpMetadata", "customMetadata"],
      ...(cursor ? { cursor } : {}),
    })
    for (const obj of listing.objects) {
      if (!obj.key.startsWith(prefix)) continue
      const relPath = obj.key.slice(prefix.length)
      if (!isSafePageAssetPath(relPath, policy.entryFileName)) continue
      if (assets.length >= limit) {
        truncated = true
        break
      }
      const etag = r2ObjectEtag(obj)
      assets.push({
        path: relPath,
        name: skillAssetBasename(relPath),
        size: typeof obj.size === "number" ? obj.size : 0,
        contentType: obj.httpMetadata?.contentType || inferSkillAssetContentType(relPath),
        ...(etag ? { etag } : {}),
        updatedAt: obj.uploaded instanceof Date ? obj.uploaded.toISOString() : "",
      })
    }
    if (truncated) break
    if (!listing.truncated || !listing.cursor) break
    cursor = listing.cursor
    if (page === 9) truncated = true
  }
  assets.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  return { assets, truncated }
}

export async function deletePageAssetFromR2(
  env: DocStorageEnv,
  pageId: string,
  relPath: string,
  kind: AlookDocPageKind = "skill",
): Promise<boolean> {
  const policy = PAGE_BUNDLE_POLICIES[kind]
  if (!env.COMMUNITY_MEDIA || !policy.supportsFiles || !isSafePageAssetPath(relPath, policy.entryFileName)) {
    return false
  }
  const key = pageAssetKey(pageId, relPath)
  if (!(await env.COMMUNITY_MEDIA.head(key))) return false
  await env.COMMUNITY_MEDIA.delete(key)
  return true
}

export const pageThemeCssKey = (pageId: string): string => `pages/${pageId}/theme.css`

export async function readPageThemeCssFromR2(env: DocStorageEnv, pageId: string): Promise<string | null> {
  const object = env.COMMUNITY_MEDIA ? await env.COMMUNITY_MEDIA.get(pageThemeCssKey(pageId)) : null
  return object ? await object.text() : null
}

export async function headPageThemeCssFromR2(
  env: DocStorageEnv,
  pageId: string,
): Promise<{ sha256: string } | null> {
  const head = env.COMMUNITY_MEDIA ? await env.COMMUNITY_MEDIA.head(pageThemeCssKey(pageId)) : null
  const sha256 = r2ObjectEtag(head)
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

export async function deletePageAssetsFromR2(env: DocStorageEnv, pageId: string): Promise<void> {
  const bucket = env.COMMUNITY_MEDIA
  if (!bucket) return
  await bucket.delete(pageThemeCssKey(pageId)).catch(() => {})
  if (!bucket.list) return
  const prefix = `pages/${pageId}/assets/`
  let cursor: string | undefined
  for (let page = 0; page < 50; page++) {
    const listing = await bucket.list({ prefix, limit: 500, ...(cursor ? { cursor } : {}) })
    const keys = listing.objects.map((obj) => obj.key)
    if (keys.length > 0) await bucket.delete(keys)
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

async function matchEdgeCache(key: Request): Promise<Response | null> {
  const cache = getDefaultEdgeCache()
  if (!cache) return null
  try {
    const hit = await cache.match(key)
    if (!hit) return null
    const headers = new Headers(hit.headers)
    headers.set("Cache-Control", "private, no-cache")
    return new Response(hit.body, { status: hit.status, statusText: hit.statusText, headers })
  } catch {
    return null
  }
}

export async function matchPublicDocEdgeCache(
  cacheOrigin: string | null,
  token: string,
  variant?: string,
): Promise<Response | null> {
  return cacheOrigin ? matchEdgeCache(publicDocEdgeCacheKey(cacheOrigin, token, variant)) : null
}

export async function putPublicDocEdgeCache(
  cacheOrigin: string | null,
  token: string,
  response: Response,
  variant?: string,
): Promise<void> {
  const cache = cacheOrigin ? getDefaultEdgeCache() : null
  if (!cache || !cacheOrigin) return
  try {
    const cloned = response.clone()
    const headers = new Headers(cloned.headers)
    headers.set("Cache-Control", "public, max-age=300")
    await cache.put(
      publicDocEdgeCacheKey(cacheOrigin, token, variant),
      new Response(cloned.body, { status: cloned.status, statusText: cloned.statusText, headers }),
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
  return cacheOrigin ? matchEdgeCache(publicSlideAssetEdgeCacheKey(cacheOrigin, token, name)) : null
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

export async function resolvePageAccess<
  TPage extends { id: string; ownerUserId: string; botId: string | null; type?: string },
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
  const isWriter = await queries.communityPage.isExplicitPageWriter(db, page.id, viewerId)
  if (!isWriter) return makeResult(false, false)
  if (actor.kind === "bot") {
    const authz = await authorizeHouseholdBotPageMutation(db, page.id, viewerId)
    if (!authz.ok) return makeResult(false, false, [], authz.error)
  }
  if (page.type !== undefined && !isStaticHtmlPageType(page.type)) return makeResult(true, false)

  const candidates = linked
    ? [{
        channelId: linked.channelId, serverId: linked.channelServerId, type: linked.channelType,
        embeds: linked.sourceMessageEmbeds, authorId: linked.sourceAuthorId,
        authorIsBot: linked.sourceAuthorIsBot, authorOwnerUserId: linked.sourceAuthorOwnerUserId,
      }]
    : (await queries.communityPage.listReadablePageChannels(db, page.id, viewerId)).map((e) => ({
        channelId: e.channelId, serverId: e.channelServerId, type: e.channelType,
        embeds: e.messageEmbeds, authorId: e.authorId,
        authorIsBot: e.authorIsBot, authorOwnerUserId: e.authorOwnerUserId,
      }))
  const eligible = new Map<string, { serverId: string | null; type: string }>()
  for (const c of candidates) {
    if (
      !isForwardedMessageEmbeds(c.embeds)
      && isOwnerHouseholdAuthor(page.ownerUserId, c.authorId, c.authorIsBot, c.authorOwnerUserId)
    ) {
      eligible.set(c.channelId, { serverId: c.serverId, type: c.type })
    }
  }
  const eligibleEntries = [...eligible.entries()]
  if (eligibleEntries.length === 0) return makeResult(true, false)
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
  return makeResult(true, false, writableChannels)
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
  return resolvePageAccess(resolved.activeDb, resolved.page, resolved.linked, actor)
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
  const access = await resolvePageAccess(resolved.activeDb, resolved.page, resolved.linked, actor)
  return {
    page: access.page,
    canEdit: access.canWrite,
    canManageShare: access.canManageShare,
    ...(access.writeDeniedError ? { writeDeniedError: access.writeDeniedError } : {}),
  }
}
