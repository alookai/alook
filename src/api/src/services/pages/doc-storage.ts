import { createHash } from "node:crypto"
import {
  ALOOK_DOC_MAX_BYTES,
  deriveDocTitle,
  evaluateChannelCapability,
  extractDocExcerpt,
  normalizeChannelBotDefaultPermission,
  normalizeChannelPostingPolicy,
  queries,
  resolveChannelPermission,
  visibilityIsDmParticipant,
  visibilityIsGroupMember,
  withD1Retry,
  type Database,
} from "@alook/shared"
import type { ApiCommunityActor, ApiEnv } from "../../types"

export interface ApiStoredDocContent {
  markdown: string
  etag: string
  title?: string
  excerpt?: string
  updatedAt?: string
  updatedBy?: string
}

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
  env: Pick<ApiEnv, "COMMUNITY_MEDIA">,
  pageId: string,
): Promise<ApiStoredDocContent | null> {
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
  env: Pick<ApiEnv, "COMMUNITY_MEDIA">,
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
  env: Pick<ApiEnv, "COMMUNITY_MEDIA">,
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
  | { ok: false; status: 400 | 409 | 503; error: string; current?: ApiStoredDocContent | null }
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
  env: Pick<ApiEnv, "COMMUNITY_MEDIA">,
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

export async function purgePublicDocEdgeCache(token: string | null | undefined, variant?: string): Promise<void> {
  if (!token) return
  const cache = getDefaultEdgeCache()
  if (!cache) return
  try {
    await cache.delete(publicDocEdgeCacheKey(token, variant))
  } catch {
    // Best-effort edge cache purge.
  }
}

async function hasChannelCommunicationAccess(
  db: Database,
  channelId: string,
  userId: string,
): Promise<boolean> {
  const ctx = await withD1Retry(
    () =>
      queries.communityChannel.getMessageSurfaceAccessContext(db, channelId, userId, {
        includeCommunicationChecks: true,
      }),
    { route: "api/pages:doc-communication-access" },
  )
  if (!ctx) return false
  const { channel } = ctx

  if (visibilityIsDmParticipant(channel.type)) {
    return Boolean(ctx.hasAnchorAccess && ctx.dmOtherUserId && !ctx.dmBlocked && ctx.dmAreFriends)
  }

  if (visibilityIsGroupMember(channel.type)) {
    return Boolean(ctx.hasAnchorAccess)
  }

  const anchorExists = channel.parentChannelId ? ctx.parentExists : true
  const anchorServerId = channel.parentChannelId ? ctx.parentServerId : channel.serverId
  const anchorCreatorId = channel.parentChannelId ? ctx.parentCreatorId : channel.creatorId
  const hasServerMembership = ctx.serverMemberId !== undefined
    ? ctx.serverMemberId !== null
    : ctx.serverMemberRole !== null
  const serverMemberOk = channel.serverId === null || hasServerMembership
  const anchorReadable = anchorExists && (
    (anchorServerId !== null && !ctx.anchorCategoryPrivate)
    || anchorCreatorId === userId
    || ctx.hasAnchorAccess
  )
  if (!serverMemberOk || !anchorReadable) return false

  if (channel.serverId && hasServerMembership) {
    const rawPolicy = channel.parentChannelId && ctx.parentExists
      ? ctx.parentPostingPolicy
      : channel.postingPolicy
    const rawBotDefault = channel.parentChannelId && ctx.parentExists
      ? ctx.parentBotDefaultPermission
      : channel.botDefaultPermission
    const effectivePostingPolicy = normalizeChannelPostingPolicy(rawPolicy)
    const effectiveBotDefault = normalizeChannelBotDefaultPermission(rawBotDefault)
    const effectiveOverride = ctx.permissionOverride ?? (ctx.isAllowedPoster ? "poster" : null)
    const normalizedRole = ctx.serverMemberRole ?? "member"
    const resolvedPermission = resolveChannelPermission(
      { postingPolicy: effectivePostingPolicy, botDefaultPermission: effectiveBotDefault },
      { userId, role: normalizedRole, isBot: ctx.isBot },
      effectiveOverride,
    )
    if (resolvedPermission === "none") return false

    return evaluateChannelCapability(
      { userId, role: normalizedRole, isBot: ctx.isBot },
      channel.parentChannelId ? "channel.reply_thread" : "channel.post",
      {
        isPrivate: false,
        isCreator: false,
        isChannelMember: true,
        postingPolicy: effectivePostingPolicy,
        botDefaultPermission: effectiveBotDefault,
        permissionOverride: effectiveOverride,
      },
    )
  }

  return true
}

export async function resolveDocAccess(
  db: Database,
  pageId: string,
  actor: ApiCommunityActor,
  sourceMessageId?: string,
  fallbackDb?: Database,
) {
  if (actor.kind === "work_thread_machine") return null
  const find = async (targetDb: Database) => {
    if (sourceMessageId) {
      const linked = await queries.communityPage.getReadablePage(targetDb, pageId, actor.userId, sourceMessageId)
      if (linked) {
        return {
          page: linked,
          linkedChannel: { channelId: linked.channelId, channelType: linked.channelType },
        }
      }
      return null
    }
    const resource = await queries.communityPage.getReadableResource(targetDb, pageId, actor.userId)
    if (!resource) return null
    return { page: resource, linkedChannel: null }
  }

  let resolved = await find(db)
  if (!resolved && fallbackDb && fallbackDb !== db) {
    resolved = await find(fallbackDb)
  }
  if (!resolved || resolved.page.type !== "docs") return null

  const { page, linkedChannel } = resolved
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
    const canEdit = await hasChannelCommunicationAccess(db, linkedChannel.channelId, actor.userId)
    return { page, canEdit, canManageShare: false }
  }

  const channels = await queries.communityPage.listReadablePageChannels(db, page.id, actor.userId)
  for (const entry of channels) {
    if (await hasChannelCommunicationAccess(db, entry.channelId, actor.userId)) {
      return { page, canEdit: true, canManageShare: false }
    }
  }
  return { page, canEdit: false, canManageShare: false }
}
