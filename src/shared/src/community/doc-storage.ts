import { createHash } from "node:crypto"
import {
  ALOOK_DOC_MAX_BYTES,
  deriveDocTitle,
  extractDocExcerpt,
} from "../index"
import { queries, type Database } from "../db/exports"
import { requireMessageSurfaceCommunicationAccess } from "./permissions"

export interface StoredDocContent {
  markdown: string
  etag: string
  title?: string
  excerpt?: string
  updatedAt?: string
  updatedBy?: string
}

export interface DocStorageBucket {
  get(key: string): Promise<{
    text(): Promise<string>
    etag?: string
    httpEtag?: string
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
  delete(key: string): Promise<void>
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
  return etag.trim().replace(/^W\//, "").replace(/^"+|"+$/g, "")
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
          linkedChannel: { channelId: linked.channelId, channelType: linked.channelType },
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
  if (!resolved || resolved.page.type !== "docs") return null

  const { page, linkedChannel } = resolved
  if (actor.kind === "work_thread_machine") {
    return { page, canEdit: false, canManageShare: false }
  }
  const isOwner = actor.kind === "human" && page.ownerUserId === actor.userId
  const isHouseholdBot = actor.kind === "bot" && actor.ownerUserId === page.ownerUserId
  if (isOwner || isHouseholdBot) {
    return {
      page,
      canEdit: true,
      canManageShare: isOwner,
    }
  }

  if (linkedChannel) {
    const commAccess = await requireMessageSurfaceCommunicationAccess(db, linkedChannel.channelId, actor.userId)
    return { page, canEdit: commAccess.ok, canManageShare: false }
  }

  const channels = await queries.communityPage.listReadablePageChannels(db, page.id, actor.userId)
  const uniqueChannelIds = [...new Set(channels.map((entry) => entry.channelId))]
  if (uniqueChannelIds.length > 0) {
    const accessResults = await Promise.all(
      uniqueChannelIds.map((channelId) =>
        requireMessageSurfaceCommunicationAccess(db, channelId, actor.userId),
      ),
    )
    if (accessResults.some((result) => result.ok)) {
      return { page, canEdit: true, canManageShare: false }
    }
  }
  return { page, canEdit: false, canManageShare: false }
}
