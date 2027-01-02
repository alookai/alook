import {
  ALOOK_PAGE_EMBED_KIND,
  COMMUNITY_CONTRACT_HEADER,
  COMMUNITY_RESOURCE_CONTRACT_VERSION,
  CommunityMessagePostedSchema,
  MAX_LOCAL_WAKE_FRAMES,
  WS_EVENTS,
  communityChannelResourceFromStorage,
  communityMessageProfileIds,
  createLogger,
  isBlocked,
  scopeForChannel,
  type ActorVisibilityScope,
  type AgentWakeCommand,
  type CommunityChannelResource,
  type CommunityContract,
  type CommunityMessagePostedReply,
  type CommunityMessageResource,
  type CommunityResourceProfile,
} from "@alook/shared"
import { queries, type Database } from "@alook/shared/db"
import { headDocMetadataFromR2, isDocBackedPageType } from "@alook/shared/doc-storage"
import { OwnerMessageAuthInputSchema } from "@alook/shared/owner-auth"
import { apiErrorResponse } from "./api-error"
import { createMessageWithThread } from "./create-channels"
import { fanOutToChannel } from "./fanout"
import {
  createCommunityMessage,
  getCommunityMessageReplay,
  type ApiCreateMessageResult,
  type ApiMessageTarget,
} from "./message-create"
import {
  buildLocalWakePrefetch,
  prefetchLocalMachineBotIds,
  resolvePrefetchedLocalWakes,
  scheduleDeferredBroadcast,
} from "./message-dispatcher"
import {
  appendOwnerMessageAuthEmbed,
  mapPostedMessageForApi,
  readCommunityMessageProfiles,
} from "./message-payload"
import type { ApiMessageSendDeps } from "./message-send-bot-helpers"
import { checkRateLimit } from "./rate-limit"
import {
  resolveMessageTarget,
  type ApiMessageTargetDescriptor,
} from "./resolve-ref"
import { autoUnblockTaskMarksOnHumanReply } from "./task-reply-auto-unblock"

export { handleBotSend, sendBotForwardedMessage } from "./message-send-bot"
export type { ApiMessageSendDeps } from "./message-send-bot-helpers"

const log = createLogger({ service: "api-community-message-send" })

function classifyMessageFailureCode(status: number, error: string): string {
  if (status === 403 && isBlocked(error)) return "user_blocked"
  if (status === 404) return "channel_not_found"
  if (status === 403) return "forbidden"
  if (status === 409) return "message_conflict"
  if (status === 429) return "rate_limited"
  return "invalid_message"
}

async function resolveConfirmationProfiles(
  db: Database,
  allMessages: readonly CommunityMessageResource[],
  profileScope: ActorVisibilityScope,
  prefetchedProfiles?: readonly CommunityResourceProfile[],
): Promise<CommunityResourceProfile[]> {
  const requiredProfileIds = communityMessageProfileIds(allMessages)
  if (prefetchedProfiles?.length) {
    const byId = new Map(prefetchedProfiles.map((profile) => [profile.id, profile]))
    if (requiredProfileIds.every((id) => byId.has(id))) {
      return requiredProfileIds.map((id) => byId.get(id)!)
    }
  }
  return readCommunityMessageProfiles(db, allMessages, profileScope)
}

function buildAutoUnarchiveBroadcast(
  deps: ApiMessageSendDeps,
  archivedForumPost: { parent: { id: string } } | undefined,
  channelId: string,
  unarchivedForumTags: string[] | undefined,
): (() => Promise<void>) | undefined {
  if (!archivedForumPost || !unarchivedForumTags) return undefined
  return async () => {
    try {
      await fanOutToChannel(deps, archivedForumPost.parent.id, {
        type: WS_EVENTS.CHILD_CHANNEL_UPDATE,
        parentChannelId: archivedForumPost.parent.id,
        channelId,
        changes: { tags: unarchivedForumTags, archived: false },
      })
    } catch (err) {
      log.error("human_auto_unarchive_broadcast_failed", {
        channelId,
        err: String(err),
      })
    }
  }
}

function collectConfirmationProfiles(
  deduped: boolean | undefined,
  authorProfile: CommunityResourceProfile | undefined,
  mapped: { prefetchedProfiles?: CommunityResourceProfile[] },
): CommunityResourceProfile[] {
  return [
    ...(!deduped && authorProfile ? [authorProfile] : []),
    ...(mapped.prefetchedProfiles ?? []),
  ]
}

async function humanMessageConfirmation(
  db: Database,
  contract: CommunityContract,
  channelId: string,
  payload: {
    message: unknown
    relatedMessages?: CommunityMessageResource[]
    deduped?: boolean
    threadId?: string
    thread?: CommunityChannelResource
    initialReply?: CommunityMessagePostedReply
    localWakes?: AgentWakeCommand[]
  },
  status: number,
  profileScope: ActorVisibilityScope,
  prefetchedProfiles?: readonly CommunityResourceProfile[],
): Promise<Response> {
  const message = CommunityMessagePostedSchema.shape.message.parse(payload.message)
  const allMessages = [message, ...(payload.relatedMessages ?? [])]
  const profiles = await resolveConfirmationProfiles(db, allMessages, profileScope, prefetchedProfiles)
  return Response.json(
    CommunityMessagePostedSchema.parse({
      contractVersion: contract,
      channelId,
      ...payload,
      profiles,
      deduped: payload.deduped === true,
    }),
    {
      status,
      headers: { [COMMUNITY_CONTRACT_HEADER]: String(COMMUNITY_RESOURCE_CONTRACT_VERSION) },
    },
  )
}

export async function handleHumanSend(
  deps: ApiMessageSendDeps,
  userId: string,
  descriptor: ApiMessageTargetDescriptor,
  raw: unknown,
  contract: CommunityContract,
  options: {
    prepare?: () => Promise<{ content: string; attachments: string[] }>
    localMachineId?: string
  } = {},
): Promise<Response> {
  const { db, env } = deps
  const body = raw as {
    nonce?: unknown
    attachments?: unknown
    page?: unknown
    preserveReadState?: unknown
    unblockTaskMessageId?: unknown
    ownerMessageAuth?: unknown
  }
  const clientNonce = typeof body?.nonce === "string" ? body.nonce : undefined
  const preserveReadState = body?.preserveReadState === true
  let unblockTaskMessageId: string | undefined
  if (body?.unblockTaskMessageId !== undefined) {
    const trimmed =
      typeof body.unblockTaskMessageId === "string" ? body.unblockTaskMessageId.trim() : ""
    if (!trimmed || trimmed.length > 128) {
      return Response.json(
        { error: "invalid unblockTaskMessageId", code: "invalid_unblock_task_message_id" },
        { status: 400 },
      )
    }
    unblockTaskMessageId = trimmed
  }
  let requestedPageId: string | undefined
  if (body?.page !== undefined) {
    const rawId =
      body.page && typeof body.page === "object" && !Array.isArray(body.page)
        ? (body.page as { id?: unknown }).id
        : undefined
    const trimmed = typeof rawId === "string" ? rawId.trim() : ""
    if (!trimmed || trimmed.length > 128) {
      return apiErrorResponse(400, "invalid_page", "invalid page")
    }
    requestedPageId = trimmed
  }
  let parsedOwnerMessageAuth: ReturnType<typeof OwnerMessageAuthInputSchema.parse> | undefined
  let parsedOwnerMessageAuthEmbed: string | undefined
  if (body?.ownerMessageAuth !== undefined) {
    const parsedAuth = OwnerMessageAuthInputSchema.safeParse(body.ownerMessageAuth)
    if (!parsedAuth.success) {
      return apiErrorResponse(400, "invalid_owner_message_auth", "invalid ownerMessageAuth")
    }
    parsedOwnerMessageAuth = parsedAuth.data
    parsedOwnerMessageAuthEmbed = appendOwnerMessageAuthEmbed(undefined, parsedAuth.data)
  }
  const isDirectChannelId = descriptor.ref === undefined
  const canParallelizeTargetResolve =
    isDirectChannelId || (!descriptor.createDmIfMissing && !descriptor.createThreadIfMissing)
  let settledRateLimit: Awaited<ReturnType<typeof checkRateLimit>> | null = null
  const rateLimitPromise = checkRateLimit(env, "community:msgSend", userId).then((rateLimit) => {
    settledRateLimit = rateLimit
    return rateLimit
  })
  void rateLimitPromise.catch(() => undefined)
  const toRateLimitBlocked = (
    rateLimit: Awaited<ReturnType<typeof checkRateLimit>>,
  ): Extract<ApiCreateMessageResult, { ok: false }> | null =>
    rateLimit.allowed
      ? null
      : { ok: false, status: 429, error: "rate limited", retryAfterSec: rateLimit.retryAfterSec }
  const toRateLimitResponse = (
    rateLimit: Awaited<ReturnType<typeof checkRateLimit>>,
  ): Response | null =>
    rateLimit.allowed
      ? null
      : apiErrorResponse(429, "rate_limited", "rate limited", undefined, {
          "Retry-After": String(rateLimit.retryAfterSec),
        })
  const ensureRateLimitAllowed = async (): Promise<Response | null> =>
    toRateLimitResponse(await rateLimitPromise)
  const checkSettledRateLimit = (): Extract<ApiCreateMessageResult, { ok: false }> | null =>
    settledRateLimit ? toRateLimitBlocked(settledRateLimit) : null
  const checkSettledRateLimitResponse = (): Response | null =>
    settledRateLimit ? toRateLimitResponse(settledRateLimit) : null

  const localBotsPromise = prefetchLocalMachineBotIds(db, {
    machineId: options.localMachineId,
    ownerUserId: userId,
  })

  let resolved: Awaited<ReturnType<typeof resolveMessageTarget>>
  let prefetchedReplay: Awaited<ReturnType<typeof getCommunityMessageReplay>> = null
  const prefetchedSeq: number | undefined = undefined
  if (isDirectChannelId) {
    ;[resolved, prefetchedReplay] = await Promise.all([
      resolveMessageTarget(db, userId, descriptor, "human", "communicate"),
      clientNonce !== undefined
        ? getCommunityMessageReplay({
            db,
            authorId: userId,
            channelId: descriptor.id,
            clientNonce,
          })
        : Promise.resolve(null),
    ])
  } else if (canParallelizeTargetResolve) {
    resolved = await resolveMessageTarget(db, userId, descriptor, "human", "communicate")
  } else {
    const rateLimited = await ensureRateLimitAllowed()
    if (rateLimited) return rateLimited
    resolved = await resolveMessageTarget(db, userId, descriptor, "human", "communicate")
  }
  if (!resolved.ok) {
    const rateLimited = await ensureRateLimitAllowed()
    if (rateLimited) return rateLimited
    const code = classifyMessageFailureCode(resolved.status, resolved.error)
    return apiErrorResponse(resolved.status, code, resolved.error)
  }

  const target = resolved.value.target
  if (clientNonce?.startsWith("srv:")) {
    const rateLimited = await ensureRateLimitAllowed()
    if (rateLimited) return rateLimited
    return apiErrorResponse(400, "invalid_client_nonce", "invalid clientNonce")
  }
  let attachmentIds = Array.isArray(body.attachments)
    ? (body.attachments as unknown[]).filter((x): x is string => typeof x === "string")
    : []

  if (target.kind === "forum") {
    if (requestedPageId) {
      const rateLimited = await ensureRateLimitAllowed()
      if (rateLimited) return rateLimited
      return apiErrorResponse(400, "forum_page_post_forbidden", "Pages cannot be posted directly to a forum")
    }
    if (parsedOwnerMessageAuth && attachmentIds.length > 0) {
      const rateLimited = await ensureRateLimitAllowed()
      if (rateLimited) return rateLimited
      return apiErrorResponse(
        400,
        "forum_opener_attachments_forbidden",
        "forum openers cannot include attachments; attach files in the forum reply",
      )
    }
    const rawReplyToId = (raw as { replyToId?: unknown })?.replyToId
    if (parsedOwnerMessageAuth && typeof rawReplyToId === "string" && rawReplyToId.trim().length > 0) {
      const rateLimited = await ensureRateLimitAllowed()
      if (rateLimited) return rateLimited
      return apiErrorResponse(
        400,
        "forum_opener_reply_forbidden",
        "forum openers cannot reply to another message",
      )
    }
    const forumBody = raw as { content?: unknown; mentionType?: unknown; initialReply?: unknown }
    const content = typeof forumBody.content === "string" ? forumBody.content : ""
    if (!content.trim()) {
      const rateLimited = await ensureRateLimitAllowed()
      if (rateLimited) return rateLimited
      return apiErrorResponse(400, "message_content_required", "content is required")
    }
    const rawReply =
      forumBody.initialReply && typeof forumBody.initialReply === "object"
        ? (forumBody.initialReply as { content?: unknown; attachments?: unknown; nonce?: unknown })
        : undefined
    const replyNonce = typeof rawReply?.nonce === "string" ? rawReply.nonce : undefined
    if (replyNonce?.startsWith("srv:")) {
      const rateLimited = await ensureRateLimitAllowed()
      if (rateLimited) return rateLimited
      return apiErrorResponse(400, "invalid_client_nonce", "invalid clientNonce")
    }
    const replyContent = typeof rawReply?.content === "string" ? rawReply.content : ""
    const replyAttachmentIds = Array.isArray(rawReply?.attachments)
      ? rawReply.attachments.filter((x): x is string => typeof x === "string")
      : []
    const hasInitialReply = Boolean(rawReply && (replyContent.trim() || replyAttachmentIds.length > 0))
    const rateLimited = await ensureRateLimitAllowed()
    if (rateLimited) return rateLimited
    const resolvedForumChannel = resolved.value.access.channel
    const resolvedForumAccess =
      resolved.value.access.surface === "channel" ? resolved.value.access : undefined
    const created = await createMessageWithThread(deps, {
      authorId: userId,
      authorKind: "human",
      parentChannelId: target.channelId,
      serverId: target.serverId,
      body: { content, mentionType: forumBody.mentionType },
      clientNonce,
      ...(isDirectChannelId && !prefetchedReplay ? { skipNoncePrecheck: true } : {}),
      deferBroadcast: true,
      ...(resolvedForumChannel ? { resolvedChannel: resolvedForumChannel } : {}),
      ...(resolvedForumAccess?.isPrivate !== undefined
        ? { resolvedChannelIsPrivate: resolvedForumAccess.isPrivate }
        : {}),
      ...(prefetchedSeq !== undefined ? { initialSeq: prefetchedSeq } : {}),
      ...(parsedOwnerMessageAuthEmbed ? { embeds: parsedOwnerMessageAuthEmbed } : {}),
      source: "web",
    })
    if (!created.ok) return Response.json({ error: created.error }, { status: created.status })

    const prefetchedLocalBots = await localBotsPromise
    const forumProfileScope: ActorVisibilityScope = {
      kind: "server",
      serverId: target.serverId,
      viewerId: userId,
    }
    let replyResult: Extract<ApiCreateMessageResult, { ok: true }> | undefined
    if (hasInitialReply) {
      try {
        const attempted = await createCommunityMessage(deps, {
          authorId: userId,
          authorKind: "human",
          target: {
            kind: "thread",
            channelId: created.thread.id,
            parentChannelId: target.channelId,
            serverId: target.serverId,
          },
          body: { content: replyContent },
          attachmentIds: replyAttachmentIds.length > 0 ? replyAttachmentIds : undefined,
          clientNonce: replyNonce,
          skipNoncePrecheck: !created.deduped,
          deferBroadcast: true,
          resolvedChannel: created.thread,
          resolvedParentChannel: resolvedForumChannel,
          ...(resolvedForumAccess?.isPrivate !== undefined
            ? { resolvedChannelIsPrivate: resolvedForumAccess.isPrivate }
            : {}),
          authorAlreadyThreadParticipant: true,
          ...(created.deduped ? {} : { initialSeq: 0 }),
          source: "web",
        })
        if (attempted.ok) replyResult = attempted
      } catch (err) {
        log.warn("forum_initial_reply_failed", {
          channelId: target.channelId,
          threadId: created.thread.id,
          openerMessageId: created.message.id,
          err: String(err),
        })
      }
    }

    const nextLastMessageAt =
      replyResult && (!created.thread.lastMessageAt || replyResult.row.createdAt > created.thread.lastMessageAt)
        ? replyResult.row.createdAt
        : created.thread.lastMessageAt
    const threadRow = replyResult
      ? {
          ...created.thread,
          messageCount: Math.max(created.thread.messageCount, 1),
          lastMessageAt: nextLastMessageAt,
        }
      : created.thread
    const threadResource = communityChannelResourceFromStorage(threadRow)
    const openerWakePrefetch = buildLocalWakePrefetch(prefetchedLocalBots, resolvedForumChannel, {
      message: created.message,
      attentionIds: created.attentionIds,
      channelRef: resolved.value.canonicalRef,
      authorResourceProfile: created.authorResourceProfile,
    })
    const replyChannelRef =
      resolved.value.canonicalRef && created.message.seq
        ? `${resolved.value.canonicalRef}/#${created.message.seq}`
        : undefined
    const replyWakePrefetch = replyResult
      ? buildLocalWakePrefetch(prefetchedLocalBots, threadRow, {
          message: replyResult.row,
          attentionIds: replyResult.attentionIds,
          channelRef: replyChannelRef,
          authorResourceProfile: replyResult.authorResourceProfile ?? created.authorResourceProfile,
        })
      : undefined
    let verifyHumanMachinePromise: Promise<boolean> | undefined
    const verifyHumanMachine = () => {
      verifyHumanMachinePromise ??= queries.communityMachine
        .getMachineByIdForUser(db, userId, options.localMachineId!)
        .then(Boolean)
      return verifyHumanMachinePromise
    }
    const [mapped, localWakes, replyMapped, replyLocalWakes] = await Promise.all([
      mapPostedMessageForApi(db, target.channelId, { ...created.message, clientNonce }, contract, {
        hasAttachments: created.deduped === true,
      }),
      created.deduped
        ? Promise.resolve(undefined)
        : resolvePrefetchedLocalWakes(
            db,
            created.message.id,
            options.localMachineId,
            openerWakePrefetch,
            verifyHumanMachine,
            "human_local_wakes_failed",
          ),
      replyResult
        ? mapPostedMessageForApi(
            db,
            created.thread.id,
            { ...replyResult.row, clientNonce: replyNonce },
            contract,
            { hasAttachments: replyResult.deduped === true || replyAttachmentIds.length > 0 },
          )
        : Promise.resolve(undefined),
      replyResult && !replyResult.deduped
        ? resolvePrefetchedLocalWakes(
            db,
            replyResult.row.id,
            options.localMachineId,
            replyWakePrefetch,
            verifyHumanMachine,
            "human_local_wakes_failed",
          )
        : Promise.resolve(undefined),
    ])
    let initialReplyPayload: CommunityMessagePostedReply | undefined
    if (replyResult && replyMapped) {
      const parsedReplyMessage = CommunityMessagePostedSchema.shape.message.parse(replyMapped.message)
      const replyProfiles = await resolveConfirmationProfiles(
        db,
        [parsedReplyMessage, ...(replyMapped.relatedMessages ?? [])],
        forumProfileScope,
        collectConfirmationProfiles(
          replyResult.deduped,
          replyResult.authorResourceProfile ?? created.authorResourceProfile,
          {},
        ),
      )
      initialReplyPayload = {
        message: parsedReplyMessage,
        ...(replyMapped.relatedMessages ? { relatedMessages: replyMapped.relatedMessages } : {}),
        profiles: replyProfiles,
        deduped: replyResult.deduped === true,
      }
    }
    const mergedLocalWakes = [...(localWakes ?? []), ...(replyLocalWakes ?? [])].slice(
      0,
      MAX_LOCAL_WAKE_FRAMES,
    )
    const response = await humanMessageConfirmation(
      db,
      contract,
      target.channelId,
      {
        ...mapped,
        threadId: created.thread.id,
        thread: threadResource,
        ...(initialReplyPayload ? { initialReply: initialReplyPayload } : {}),
        deduped: created.deduped,
        ...(mergedLocalWakes.length > 0 ? { localWakes: mergedLocalWakes } : {}),
      },
      created.deduped ? 200 : 201,
      forumProfileScope,
      created.deduped ? undefined : (created.authorResourceProfile ? [created.authorResourceProfile] : undefined),
    )
    const combinedBroadcast =
      created.broadcast || replyResult?.broadcast
        ? async () => {
            if (created.broadcast) {
              try {
                await created.broadcast()
              } catch (err) {
                log.warn("forum_opener_broadcast_failed", {
                  channelId: target.channelId,
                  threadId: created.thread.id,
                  messageId: created.message.id,
                  err: String(err),
                })
              }
            }
            if (replyResult?.broadcast) {
              try {
                await replyResult.broadcast()
              } catch (err) {
                log.warn("forum_reply_broadcast_failed", {
                  channelId: target.channelId,
                  threadId: created.thread.id,
                  messageId: replyResult.row.id,
                  err: String(err),
                })
              }
            }
          }
        : undefined
    await scheduleDeferredBroadcast(deps.executionCtx, created.message.id, combinedBroadcast)
    return response
  }

  if (!isDirectChannelId && clientNonce !== undefined) {
    const rateLimited = checkSettledRateLimitResponse()
    if (rateLimited) return rateLimited
  }
  const replay = isDirectChannelId
    ? prefetchedReplay
    : await getCommunityMessageReplay({
        db,
        authorId: userId,
        channelId: target.channelId,
        clientNonce,
      })
  if (replay) {
    const rateLimited = await ensureRateLimitAllowed()
    if (rateLimited) return rateLimited
    if (!replay.ok) return Response.json({ error: replay.error }, { status: replay.status })
    return humanMessageConfirmation(
      db,
      contract,
      target.channelId,
      {
        ...(await mapPostedMessageForApi(
          db,
          target.channelId,
          { ...replay.row, clientNonce },
          contract,
        )),
        deduped: true,
      },
      200,
      scopeForChannel(userId, {
        serverId: resolved.value.access.channel?.serverId ?? null,
        type: resolved.value.access.channel?.type ?? target.kind,
      }),
    )
  }

  if (options.prepare) {
    const rateLimited = await ensureRateLimitAllowed()
    if (rateLimited) return rateLimited
    const prepared = await options.prepare()
    raw = { ...(raw && typeof raw === "object" ? raw : {}), ...prepared }
    attachmentIds = prepared.attachments
  }

  const archivedForumPost = resolved.value.archivedForumPost
  const resolvedChannel = resolved.value.access.channel
  let pageEmbeds: string | undefined
  let pageExtraStatements: ((messageId: string) => unknown[]) | undefined
  if (requestedPageId) {
    const rateLimited = await ensureRateLimitAllowed()
    if (rateLimited) return rateLimited
    const readablePage = await queries.communityPage.getReadableResource(db, requestedPageId, userId)
    if (!readablePage) {
      return apiErrorResponse(404, "page_not_found", "Page not found")
    }
    if (readablePage.ownerUserId !== userId && !readablePage.publicShareToken) {
      const canShare = await queries.communityPage.canHumanSharePageToChannel(
        db,
        readablePage.id,
        userId,
        target.channelId,
      )
      if (!canShare) {
        return apiErrorResponse(
          403,
          "private_page_share_forbidden",
          "Only the Page owner can share a private 1:1 DM Page to another chat",
        )
      }
    }
    const storedExcerpt = readablePage.excerpt !== null && readablePage.excerpt !== undefined
      ? (readablePage.excerpt || undefined)
      : undefined
    const docMeta = isDocBackedPageType(readablePage.type) && readablePage.excerpt == null
      ? await headDocMetadataFromR2(env, readablePage.id).catch(() => null)
      : null
    const excerpt = storedExcerpt ?? docMeta?.excerpt
    const pageEmbed = {
      kind: ALOOK_PAGE_EMBED_KIND,
      id: readablePage.id,
      type: readablePage.type,
      title: readablePage.title,
      ...(excerpt ? { excerpt } : {}),
    }
    pageEmbeds = appendOwnerMessageAuthEmbed([pageEmbed], parsedOwnerMessageAuth)
    pageExtraStatements = (messageId: string) => [
      queries.communityPage.pageBindingStatement(db, {
        id: readablePage.id,
        messageId,
        authorId: userId,
        targetChannelId: target.channelId,
      }),
    ]
  }

  const effectiveResolvedChannel =
    resolvedChannel && archivedForumPost ? { ...resolvedChannel, archived: 0 } : resolvedChannel
  const resolvedChannelAccess =
    resolved.value.access.surface === "channel" ? resolved.value.access : undefined
  const result = await createCommunityMessage(deps, {
    authorId: userId,
    authorKind: "human",
    target,
    body: raw as Record<string, unknown>,
    source: "web",
    clientNonce,
    skipNoncePrecheck: true,
    deferBroadcast: true,
    ...(effectiveResolvedChannel ? { resolvedChannel: effectiveResolvedChannel } : {}),
    ...(archivedForumPost ? { unarchiveForumOpenerMessageId: archivedForumPost.opener.id } : {}),
    ...(resolvedChannelAccess?.isPrivate !== undefined
      ? { resolvedChannelIsPrivate: resolvedChannelAccess.isPrivate }
      : {}),
    ...(resolvedChannelAccess?.parentChannel !== undefined
      ? { resolvedParentChannel: resolvedChannelAccess.parentChannel }
      : {}),
    ...(target.kind !== "dm"
      && !(target.kind === "thread" && target.dmOtherUserId)
      && resolved.value.canonicalRef
      ? { resolvedChannelRef: resolved.value.canonicalRef }
      : {}),
    ...(resolved.value.dmPeerIsBot !== undefined
      ? { resolvedDmPeerIsBot: resolved.value.dmPeerIsBot }
      : {}),
    ...(resolved.value.prefetchedThreadParticipant
      ? { authorAlreadyThreadParticipant: true }
      : {}),
    beforeHeavyReads: checkSettledRateLimit,
    beforeWrite: async () => toRateLimitBlocked(await rateLimitPromise),
    ...(prefetchedSeq !== undefined ? { initialSeq: prefetchedSeq } : {}),
    attachmentIds: attachmentIds.length > 0 ? attachmentIds : undefined,
    ...(pageEmbeds
      ? { embeds: pageEmbeds, allowEmbedOnly: true, extraStatementsForMessage: pageExtraStatements }
      : parsedOwnerMessageAuthEmbed
        ? { embeds: parsedOwnerMessageAuthEmbed }
        : {}),
    ...(preserveReadState ? { preserveReadState: true } : {}),
  })
  if (!result.ok) {
    if (result.status === 429) {
      return apiErrorResponse(429, "rate_limited", result.error, undefined, {
        "Retry-After": String(result.retryAfterSec ?? 60),
      })
    }
    const code = result.code ?? classifyMessageFailureCode(result.status, result.error)
    return apiErrorResponse(result.status, code, result.error)
  }
  const [prefetchedLocalBots, unblockResult] = await Promise.all([
    localBotsPromise,
    unblockTaskMessageId && !result.deduped
      ? autoUnblockTaskMarksOnHumanReply(deps, {
          userId,
          replyChannelId: target.channelId,
          replyChannel: effectiveResolvedChannel,
          taskMessageId: unblockTaskMessageId,
        })
      : Promise.resolve(undefined),
  ])
  const localWakePrefetch = buildLocalWakePrefetch(prefetchedLocalBots, effectiveResolvedChannel, {
    message: result.row,
    attentionIds: result.attentionIds,
    dmOtherUserId: target.kind === "dm" ? target.otherUserId : undefined,
    channelRef: target.kind !== "dm" ? resolved.value.canonicalRef : undefined,
    authorResourceProfile: result.authorResourceProfile,
    ...(unblockResult?.wakeHintsByBotId.size
      ? { taskAutoUnblockedByBotId: unblockResult.wakeHintsByBotId }
      : {}),
  })
  const confirmationProfileScope = scopeForChannel(userId, {
    serverId: resolvedChannel?.serverId ?? null,
    type: resolvedChannel?.type ?? target.kind,
  })
  const [mapped, localWakes] = await Promise.all([
    mapPostedMessageForApi(db, target.channelId, { ...result.row, clientNonce }, contract, {
      hasAttachments: result.deduped === true || attachmentIds.length > 0,
      profileScope: confirmationProfileScope,
    }),
    result.deduped
      ? Promise.resolve(undefined)
      : resolvePrefetchedLocalWakes(
          db,
          result.row.id,
          options.localMachineId,
          localWakePrefetch,
          async () => Boolean(await queries.communityMachine.getMachineByIdForUser(db, userId, options.localMachineId!)),
          "human_local_wakes_failed",
        ),
  ])
  const { prefetchedProfiles: _ignoredProfiles, ...mappedRest } = mapped as typeof mapped & {
    prefetchedProfiles?: CommunityResourceProfile[]
  }
  const response = await humanMessageConfirmation(
    db,
    contract,
    target.channelId,
    {
      ...mappedRest,
      deduped: result.deduped,
      ...(localWakes ? { localWakes } : {}),
    },
    201,
    confirmationProfileScope,
    collectConfirmationProfiles(result.deduped, result.authorResourceProfile, mapped),
  )
  const unarchiveBroadcast = buildAutoUnarchiveBroadcast(
    deps,
    archivedForumPost,
    target.channelId,
    result.deduped ? undefined : result.unarchivedForumTags,
  )
  const combinedBroadcast =
    unarchiveBroadcast || result.broadcast || unblockResult
      ? async () => {
          const directWokenBotIds = new Set<string>((localWakes ?? []).map((w) => w.agentId))
          if (unarchiveBroadcast) await unarchiveBroadcast()
          if (result.broadcast) {
            await result.broadcast(
              unblockResult
                ? {
                    taskAutoUnblockedByBotId: unblockResult.wakeHintsByBotId,
                    directWokenBotIdsOut: directWokenBotIds,
                  }
                : undefined,
            )
          }
          if (unblockResult) await unblockResult.dispatchSideEffects(directWokenBotIds)
        }
      : undefined
  await scheduleDeferredBroadcast(deps.executionCtx, result.row.id, combinedBroadcast)
  return response
}

export async function sendHumanForwardedMessage(
  deps: ApiMessageSendDeps,
  params: {
    authorId: string
    target: ApiMessageTarget
    content: string
    embeds: string
    attachmentIds?: string[]
    extraStatementsForMessage?: (messageId: string) => unknown[]
    clientNonce?: string
    contract: CommunityContract
    archivedForumPost?: { parent: { id: string }; opener: { id: string } }
  },
): Promise<Response> {
  if (params.clientNonce?.startsWith("srv:")) {
    return apiErrorResponse(400, "invalid_client_nonce", "invalid clientNonce")
  }
  const archivedForumPost = params.archivedForumPost
  const created = await createCommunityMessage(deps, {
    authorId: params.authorId,
    authorKind: "human",
    target: params.target,
    body: { content: params.content },
    source: "web",
    clientNonce: params.clientNonce,
    attachmentIds: params.attachmentIds,
    extraStatementsForMessage: params.extraStatementsForMessage,
    embeds: params.embeds,
    allowEmbedOnly: true,
    ...(archivedForumPost
      ? { deferBroadcast: true, unarchiveForumOpenerMessageId: archivedForumPost.opener.id }
      : {}),
  })
  if (!created.ok) {
    return Response.json({ error: created.error }, { status: created.status })
  }

  const forwardProfileScope = scopeForChannel(params.authorId, {
    serverId: "serverId" in params.target ? params.target.serverId : null,
    type: params.target.kind,
  })
  const mapped = await mapPostedMessageForApi(
    deps.db,
    params.target.channelId,
    { ...created.row, clientNonce: params.clientNonce },
    params.contract,
    {
      hasAttachments: created.deduped === true || (params.attachmentIds?.length ?? 0) > 0,
      profileScope: forwardProfileScope,
    },
  )
  const { prefetchedProfiles: _ignoredForwardProfiles, ...mappedRest } = mapped as typeof mapped & {
    prefetchedProfiles?: CommunityResourceProfile[]
  }

  const response = await humanMessageConfirmation(
    deps.db,
    params.contract,
    params.target.channelId,
    { ...mappedRest, deduped: created.deduped },
    created.deduped ? 200 : 201,
    forwardProfileScope,
    collectConfirmationProfiles(created.deduped, created.authorResourceProfile, mapped),
  )
  if (archivedForumPost) {
    const unarchiveBroadcast = buildAutoUnarchiveBroadcast(
      deps,
      archivedForumPost,
      params.target.channelId,
      created.deduped ? undefined : created.unarchivedForumTags,
    )
    const combinedBroadcast =
      unarchiveBroadcast || created.broadcast
        ? async () => {
            if (unarchiveBroadcast) await unarchiveBroadcast()
            if (created.broadcast) await created.broadcast()
          }
        : undefined
    await scheduleDeferredBroadcast(deps.executionCtx, created.row.id, combinedBroadcast)
  }
  return response
}
