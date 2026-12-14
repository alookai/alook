import { getCloudflareContext } from "@opennextjs/cloudflare"
import { withAuth } from "@/lib/middleware/auth-policy"
import { NextRequest } from "next/server"
import { communityActorPolicy } from "@/lib/middleware/community-actor"
import { writeJSON, writeError } from "@/lib/middleware/helpers"
import { getDb, getPrimaryDb } from "@/lib/db"
import { canManageServer, createLogger, WS_EVENTS } from "@alook/shared"
import { queries } from "@alook/shared/db"
import { scheduleCommunityMediaCleanup } from "@/lib/community/server/community-media-cleanup.server"
import {
  requireChannelMember,
  requireDMAccess,
  requireMessageSurfaceAccess,
  requireServerMember,
} from "@/lib/community/server/permissions.server"
import { resolveTargetForMember } from "@/lib/community/server/resolve-ref.server"
import { isDmTarget } from "@/lib/community/server/message-handler.server"
import {
  broadcastDeliveriesSafe,
  fanOutToChannel,
  fanOutToServerMembers,
  fanOutToUsers,
} from "@/lib/community/server/fanout.server"
import { readCommunityMessageResource, readCommunityMessageProfiles } from "@/lib/community/server/message-payload.server"
import { readCommunityResourceProfiles } from "@/lib/community/server/resource-profiles.server"
import { CommunityMessageReadSchema, COMMUNITY_RESOURCE_CONTRACT_VERSION, type CommunityContract } from "@alook/shared"
import { writeCommunityContractJSON } from "@/lib/community/server/read-contract.server"

// A bot addresses by ref-in-query (`?ref=` + `?seq=`, the folded `resolve`
// verb); the path `[id]` is then the `resolve` placeholder (a ref carries `/`
// and can't sit in a path segment). A human/web caller puts the real messageId
// in the path.
const REF_PLACEHOLDER_ID = "resolve"
const log = createLogger({ service: "community-message-route" })

/**
 * GET /api/community/messages/[id] — single fully-hydrated message.
 *
 * Dual-actor hydrate door (route/disc trunk — folds the `resolve` bot verb).
 * communityActorPolicy serves human (session, id-in-path) + bot (crk_, ref+seq).
 * The response FORM forks by the credential actor (Aigneis ②, never a field):
 *   - human/web → `mapMessageForApi` (attachments + reactions + reply preview),
 *     the thread-opener block shape. Addressing: messageId in the path.
 *   - bot/CLI → `toAgentMessage` (the folded `resolve` verb's `{ message }`
 *     agent shape). Addressing: ref+seq — the bot holds a ref+seq, not an id,
 *     so `resolve` was never id-addressable (Gener #68).
 *
 * Authorization is credential-scoped and ①-C uniform:
 *   - human/id: getMessage → its channel → per-surface gate (requireDMAccess /
 *     requireChannelMember). known-but-non-member → 403, the 403/404 split web
 *     needs — byte-identical to the pre-fold route.
 *   - bot/ref: `resolveTargetForMember` FIRST (member-scoped inner-join → an
 *     unreachable channel is 0 rows → 404 BEFORE any message lookup), then the
 *     channel-scoped seq lookup. So a bot never sees a 403 disclosing a
 *     message/channel it can't reach (same ①-C mask as reactions/seq).
 * Both arms hydrate the SAME row (attachments + reply scoped to the message's
 * own surface); only the projection differs.
 */
export const GET = withAuth(communityActorPolicy(), async (req: NextRequest, ctx) => {
  const db = getDb(ctx.env.DB)

  if (ctx.actor.kind === "bot") {
    return handleBotResolve(db, ctx.actor.userId, req)
  }
  return handleHumanGet(db, ctx.actor.userId, ctx.params?.id, COMMUNITY_RESOURCE_CONTRACT_VERSION)
})

/**
 * DELETE /api/community/messages/[id] — delete a forum post (hard delete) or
 * soft-delete an ordinary message (tombstone + physical payload wipe).
 *
 * Authorization for ordinary messages:
 * - Message author (`message.authorId === actor.userId`) in any accessible surface
 * - Owner of a bot author (`author.isBot && author.ownerUserId === actor.userId`)
 * - Server Admin / Owner (`canManageServer`) in PUBLIC server channels and
 *   their child threads (zero Admin bypass on private channels or private threads)
 */
export const DELETE = withAuth(communityActorPolicy(), async (_req: NextRequest, ctx) => {
  if (ctx.actor.kind !== "human") return writeError("human session required", 401)
  const messageId = ctx.params?.id
  if (!messageId || messageId === REF_PLACEHOLDER_ID) return writeError("missing message id", 400)

  const db = getPrimaryDb(ctx.env.DB)
  const message = await queries.communityMessage.getMessage(db, messageId)
  if (!message) return writeError("message not found", 404)

  // Scope/visibility before ownership: a real but inaccessible message returns
  // the established per-surface 403/404 contract before we inspect its shape.
  const access = await requireMessageSurfaceAccess(db, message.channelId, ctx.actor.userId)
  if (!access.ok) return writeError(access.status === 404 ? "message not found" : access.error, access.status)

  if (access.value.surface === "channel" && access.value.channel.type === "forum") {
    const forum = access.value.channel
    const child = await queries.communityChannel.getThreadChannelByParentMessage(
      db,
      forum.id,
      messageId,
    )
    if (
      !child ||
      child.type !== "thread" ||
      child.parentChannelId !== forum.id ||
      child.parentMessageId !== messageId ||
      !forum.serverId ||
      child.serverId !== forum.serverId
    ) {
      return writeError("forum opener required", 409)
    }

    const membership = await requireServerMember(db, forum.serverId, ctx.actor.userId)
    if (!membership.ok) return writeError(membership.error, membership.status)
    if (message.authorId !== ctx.actor.userId && !canManageServer(membership.value?.role)) {
      return writeError("forbidden", 403)
    }

    // Resolve the private audience before D1 cascades remove child/access rows.
    const isPrivate = await queries.communityChannel.isChannelPrivate(db, forum.id)
    const audience = isPrivate
      ? await queries.communityChannel.getPrivateChannelAudienceUserIds(db, forum.id)
      : null

    const result = await queries.communityForumPostDelete.deleteForumPost(db, {
      openerId: messageId,
      openerSeq: message.seq,
      forumChannelId: forum.id,
      childChannelId: child.id,
    })

    if (result.deleted) {
      void broadcastDeliveriesSafe(result.readStateRevisions.map((revision) => ({
        userId: revision.userId,
        event: {
          type: WS_EVENTS.READ_STATE_ADVANCED,
          revision: revision.revision,
          inboxChanged: true,
        },
      })))
      const event = {
        type: WS_EVENTS.CHANNEL_DELETE,
        serverId: forum.serverId,
        channelId: child.id,
        parentChannelId: forum.id,
        parentMessageId: messageId,
      } as const
      if (audience) {
        void fanOutToUsers(audience, event)
      } else {
        void fanOutToServerMembers(forum.serverId, event)
      }
    }

    return new Response(null, { status: 204 })
  }

  if (message.type === "system") {
    return writeError("system messages cannot be deleted", 409)
  }

  let allowed = message.authorId === ctx.actor.userId
  if (!allowed) {
    const author = await queries.user.getUserInternal(db, message.authorId)
    if (author?.isBot && author.ownerUserId === ctx.actor.userId) {
      allowed = true
    }
  }
  if (!allowed && access.value.surface === "channel" && access.value.channel.serverId) {
    const channel = access.value.channel
    const privacyAnchorId = channel.type === "thread" && channel.parentChannelId
      ? channel.parentChannelId
      : channel.id
    const [membership, isPrivate] = await Promise.all([
      requireServerMember(db, channel.serverId, ctx.actor.userId),
      queries.communityChannel.isChannelPrivate(db, privacyAnchorId),
    ])
    if (membership.ok && canManageServer(membership.value?.role) && !isPrivate) {
      allowed = true
    }
  }
  if (!allowed) return writeError("forbidden", 403)

  if (message.deletedAt) {
    return new Response(null, { status: 204 })
  }

  const result = await queries.communityMessageDelete.softDeleteMessage(db, {
    messageId: message.id,
    channelId: message.channelId,
  })

  if (result.deleted) {
    if (result.orphanedR2Keys.length > 0 && ctx.env.COMMUNITY_MEDIA) {
      let executionContext: Pick<ExecutionContext, "waitUntil"> | null = null
      try {
        ({ ctx: executionContext } = await getCloudflareContext({ async: true }))
      } catch {
        log.warn("community_message_media_cleanup_context_unavailable", {
          messageId: message.id,
          channelId: message.channelId,
          keyCount: result.orphanedR2Keys.length,
        })
      }
      if (executionContext) {
        scheduleCommunityMediaCleanup(ctx.env.COMMUNITY_MEDIA, executionContext, {
          db,
          keys: result.orphanedR2Keys,
          warning: {
            event: "community_message_media_cleanup_failed",
            fields: {
              messageId: message.id,
              channelId: message.channelId,
              ...(result.deletedThreadId ? { deletedThreadId: result.deletedThreadId } : {}),
            },
          },
        })
      } else {
        await queries.reliability.enqueuePendingMediaCleanupKeys(db, result.orphanedR2Keys, {
          lastError: "context_unavailable",
        }).catch(() => undefined)
      }
    }
    if (result.readStateRevisions.length > 0) {
      void broadcastDeliveriesSafe(result.readStateRevisions.map((revision) => ({
        userId: revision.userId,
        event: {
          type: WS_EVENTS.READ_STATE_ADVANCED,
          revision: revision.revision,
          inboxChanged: true,
        },
      })))
    }
    const serverId = access.value.surface === "channel" ? access.value.channel.serverId : null
    const parentChannelId = access.value.surface === "channel" ? access.value.channel.parentChannelId : null
    void fanOutToChannel(message.channelId, {
      type: WS_EVENTS.MESSAGE_DELETE,
      channelId: message.channelId,
      serverId,
      ...(parentChannelId ? { parentChannelId } : {}),
      messageId: message.id,
      seq: message.seq,
      deletedAt: result.deletedAt ?? new Date().toISOString(),
      lastMessageAt: result.lastMessageAt,
      wasPinned: result.wasPinned,
    })
    if (result.deletedThreadId) {
      void fanOutToChannel(message.channelId, {
        type: WS_EVENTS.CHANNEL_DELETE,
        serverId,
        channelId: result.deletedThreadId,
        parentChannelId: message.channelId,
      })
    }
  }

  return new Response(null, { status: 204 })
})

/**
 * Human arm — messageId in the path, `mapMessageForApi` shape. Unchanged from
 * the pre-fold route (the 403/404 split is a correct pre-existing contract).
 */
async function handleHumanGet(
  db: ReturnType<typeof getDb>,
  userId: string,
  messageId: string | undefined,
  contract: CommunityContract,
) {
  if (!messageId || messageId === REF_PLACEHOLDER_ID) return writeError("missing message id", 400)

  const message = await queries.communityMessage.getMessage(db, messageId)
  if (!message) return writeError("message not found", 404)

  // A DM is a `type=dm` channel — gate accordingly. Every other channel type
  // (including threads/forum posts/work threads) uses the unified surface gate.
  if (typeof (db as { select?: unknown })?.select === "function") {
    const auth = await requireMessageSurfaceAccess(db, message.channelId, userId)
    if (!auth.ok) return writeError(auth.error, auth.status)
  } else {
    const channelType = await queries.communityChannel.getChannelType(db, message.channelId)
    if (channelType === "dm") {
      const auth = await requireDMAccess(db, message.channelId, userId)
      if (!auth.ok) return writeError(auth.error, auth.status)
    } else if (channelType === "work_thread") {
      const auth = await requireMessageSurfaceAccess(db, message.channelId, userId)
      if (!auth.ok) return writeError(auth.status === 404 ? "message not found" : auth.error, auth.status)
    } else {
      const auth = await requireChannelMember(db, message.channelId, userId)
      if (!auth.ok) return writeError(auth.error, auth.status)
    }
  }

  const { prefetchedProfiles, ...payload } = await readCommunityMessageResource(db, userId, message, contract, {
    ...(message.authorId ? { authorProfileIds: [message.authorId] } : {}),
  })
  const prefetchedById = new Map((prefetchedProfiles ?? []).map((p) => [p.id, p]))
  const profiles = await readCommunityMessageProfiles(
    db,
    [payload.message, ...payload.relatedMessages],
    prefetchedProfiles
      ? async (ids) => {
          const missing = ids.filter((id) => !prefetchedById.has(id))
          const fetched = missing.length > 0 ? await readCommunityResourceProfiles(db, missing) : []
          const byId = new Map(prefetchedById)
          for (const profile of fetched) byId.set(profile.id, profile)
          return ids.map((id) => byId.get(id)).filter((p): p is NonNullable<typeof p> => p !== undefined)
        }
      : undefined,
  )
  return writeCommunityContractJSON(CommunityMessageReadSchema.parse({ contractVersion: contract, channelId: message.channelId, ...payload, profiles }), contract)
}

/**
 * Bot arm — the folded `resolve` verb. ref+seq (query) → member-scoped resolve
 * (404-before-mask) → channel-scoped seq lookup → `toAgentMessage` shape.
 * Behavior byte-identical to the old flat `resolve` route (same gates, same
 * `{ message }` agent shape, same seq===0 legacy-sentinel 404).
 */
async function handleBotResolve(
  db: ReturnType<typeof getDb>,
  botUserId: string,
  req: NextRequest,
) {
  const params = req.nextUrl.searchParams
  const ref = params.get("ref")
  const seqRaw = params.get("seq")
  if (!ref) return writeError("channel ref required", 400)
  if (seqRaw === null || !/^(0|[1-9]\d*)$/.test(seqRaw)) return writeError("valid seq required", 400)
  const seq = Number(seqRaw)
  if (!Number.isSafeInteger(seq)) return writeError("valid seq required", 400)
  // seq 0 is the legacy pre-migration sentinel — never a real message.
  if (seq === 0) return writeError("seq 0 is not a real message", 404)

  // Member-scoped resolve FIRST (unreachable → 404 before any lookup, ①-C). No
  // create-if-missing — resolve is pure addressing (resolve≠create).
  const resolved = await resolveTargetForMember(db, botUserId, ref, {
    createDmIfMissing: false,
    createThreadIfMissing: false,
    callerKind: "bot",
  })
  if ("error" in resolved) return writeError(resolved.message, resolved.error)

  const scopeTarget = { channelId: resolved.channelId }
  // Per-surface gate on the resolved channel (dispatch by surface; DM incl
  // block). resolveTargetForMember already member-scoped the resolve, so this
  // re-affirms access on the concrete channel — matching the old resolve route.
  if (typeof (db as { select?: unknown })?.select === "function") {
    const [gate, row] = await Promise.all([
      requireMessageSurfaceAccess(db, resolved.channelId, botUserId),
      queries.communityMessage.getMessageByChannelAndSeq(db, scopeTarget, seq),
    ])
    if (!gate.ok) return writeError(gate.error, gate.status)
    if (!row || row.deletedAt) return writeError(`no message with seq #${seq} in ${ref}`, 404)

    const ch = gate.value.channel
    const prefetchedChannels = new Map([[
      ch.id,
      {
        id: ch.id,
        name: ch.name,
        type: ch.type,
        serverId: ch.serverId,
        parentChannelId: ch.parentChannelId,
        parentMessageId: ch.parentMessageId,
      },
    ]])
    const [attachmentRows, message] = await Promise.all([
      queries.communityAttachment.listByMessageIds(db, [row.id]),
      queries.communityAgentInbox.toAgentMessage(db, row, botUserId, undefined, prefetchedChannels),
    ])
    if (attachmentRows.length > 0) {
      message.content.attachments = attachmentRows.map((a) => ({
        id: a.id,
        filename: a.filename,
        contentType: a.contentType,
        size: a.size,
      }))
    }
    return writeJSON({ message })
  }

  if (isDmTarget(resolved)) {
    const gate = await requireDMAccess(db, resolved.channelId, botUserId)
    if (!gate.ok) return writeError(gate.error, gate.status)
  } else {
    const gate = await requireChannelMember(db, resolved.channelId, botUserId)
    if (!gate.ok) return writeError(gate.error, gate.status)
  }

  const row = await queries.communityMessage.getMessageByChannelAndSeq(db, scopeTarget, seq)
  if (!row || row.deletedAt) return writeError(`no message with seq #${seq} in ${ref}`, 404)

  const attachmentRows = await queries.communityAttachment.listByMessageIds(db, [row.id])
  const attachments = attachmentRows.map((a) => ({
    id: a.id,
    filename: a.filename,
    contentType: a.contentType,
    size: a.size,
  }))

  const message = await queries.communityAgentInbox.toAgentMessage(db, row, botUserId, attachments)
  return writeJSON({ message })
}
