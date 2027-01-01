import {
  ATTACHMENT_DISPLAY_MODE_STICKER,
  communityChannelResourceFromStorage,
  CommunityResourceWsEventSchema,
  createLogger,
  DECISION_CARD_MESSAGE_TYPE,
  isMentionType,
  isSystemMessageType,
  isUniqueConstraintError,
  MAX_ATTACHMENTS_PER_MESSAGE,
  MAX_MESSAGE_CONTENT_LENGTH,
  MENTION_KIND,
  PARTICIPANT_SOURCE,
  reachIsParticipantSet,
  resolveAttachmentMediaUrls,
  WS_EVENTS,
  type AttachmentDisplayMode,
  type CommunityResourceProfile,
  type MentionType,
} from "@alook/shared"
import { queries, withD1Retry, type Database } from "@alook/shared/db"
import { extractChatMentionHandles } from "@alook/shared/chat-markdown"
import { OWNER_MESSAGE_AUTH_EMBED_KIND } from "@alook/shared/owner-auth"
import { ATTACHMENT_REUPLOAD_HINT } from "./attachment-upload"
import { getInFlightCommittedDispatch } from "./committed-dispatch-cache"
import { emitBotDmSystemEvents } from "./bot-dm-system-event"
import { broadcastToUserSafe, fanOutToChannel, fanOutToUsers } from "./fanout"
import { attachmentThumbnailUrl, attachmentUrl, generateApiId } from "./member-dto"
import { dispatchCommittedMessage, type ApiDispatchDeps } from "./message-dispatcher"
import type { ApiCommittedMessageDispatchContext } from "./message-dispatcher-core"

const log = createLogger({ service: "api-community-message-create" })

export type ApiMessageTarget =
  | { kind: "channel"; channelId: string; serverId: string }
  | { kind: "thread"; channelId: string; parentChannelId: string; serverId: string | null; dmOtherUserId?: string }
  | { kind: "dm"; channelId: string; otherUserId: string }
  | { kind: "group_dm"; channelId: string }
  | { kind: "forum"; channelId: string; serverId: string }

export interface ApiIncomingMessageBody {
  content?: unknown
  replyToId?: unknown
  mentionType?: unknown
}

export interface ApiCreatedAttachment {
  id: string
  filename: string
  url: string
  thumbnailUrl?: string
  contentType: string | null
  size: number | null
  width?: number | null
  height?: number | null
  displayMode?: AttachmentDisplayMode
}

type FullMessageRow = NonNullable<
  Awaited<ReturnType<typeof queries.communityMessage.getMessageByAuthorAndNonce>>
>
type CreatedThreadRow = NonNullable<Awaited<ReturnType<typeof queries.communityChannel.getChannel>>>

export interface ApiMentionResolution {
  mentionedHandles: Array<{ name: string; discriminator: string }>
  matchedMembers: Array<{ userId: string; userName: string; discriminator: string }>
  mentionTargets: ReadonlySet<string>
  suppressedHiddenMentionIds?: ReadonlySet<string>
  durationMs?: number
}

type ApiBroadcastWakeOverrides = Pick<
  ApiCommittedMessageDispatchContext,
  "taskAutoUnblockedByBotId" | "directWokenBotIdsOut"
>

export type ApiCreateMessageResult =
  | {
      ok: true
      row: FullMessageRow
      attachments: ApiCreatedAttachment[]
      authorResourceProfile?: CommunityResourceProfile
      attentionIds?: string[]
      mentionResolution?: ApiMentionResolution
      createdThread?: CreatedThreadRow
      unarchivedForumTags?: string[]
      broadcast?: (wakeOverrides?: ApiBroadcastWakeOverrides) => Promise<void>
      deduped?: boolean
    }
  | {
      ok: false
      status: 400 | 403 | 404 | 409 | 429
      error: string
      code?: string
      hint?: string
      retryAfterSec?: number
    }

function isDmTarget(target: ApiMessageTarget): target is Extract<ApiMessageTarget, { kind: "dm" }> {
  return target.kind === "dm"
}

async function hydrateStoredAttachments(
  db: Database,
  messageId: string,
): Promise<ApiCreatedAttachment[]> {
  const rows = await queries.communityAttachment.listByMessageIds(db, [messageId])
  return rows.map((row) => {
    const { url, thumbnailUrl, isSticker } = resolveAttachmentMediaUrls(row, attachmentUrl, attachmentThumbnailUrl)
    return {
      id: row.id,
      filename: row.filename,
      url,
      ...(thumbnailUrl ? { thumbnailUrl } : {}),
      contentType: row.contentType,
      size: row.size,
      width: row.width,
      height: row.height,
      ...(isSticker ? { displayMode: ATTACHMENT_DISPLAY_MODE_STICKER } : {}),
    }
  })
}

export const CLIENT_NONCE_CONFLICT_ERROR = "clientNonce already used in another channel"

export async function getCommunityMessageReplay(params: {
  db: Database
  authorId: string
  channelId: string
  clientNonce?: string
}): Promise<ApiCreateMessageResult | null> {
  if (params.clientNonce === undefined) return null
  const existing = await withD1Retry(
    () =>
      queries.communityMessage.getMessageByAuthorAndNonce(
        params.db,
        params.authorId,
        params.clientNonce!,
      ),
    { route: "message-handler:nonce-precheck" },
  )
  if (!existing) return null
  if (existing.channelId !== params.channelId) {
    return { ok: false, status: 409, error: CLIENT_NONCE_CONFLICT_ERROR }
  }
  return {
    ok: true,
    row: existing,
    attachments: await hydrateStoredAttachments(params.db, existing.id),
    deduped: true,
  }
}

export async function createCommunityMessage(
  deps: ApiDispatchDeps,
  params: {
    authorId: string
    authorKind: "human" | "bot"
    authorOwnerUserId?: string
    target: ApiMessageTarget
    body: ApiIncomingMessageBody
    source?: "cli" | "daemon-http" | "web"
    expectedSeq?: number
    initialSeq?: number
    attachmentIds?: string[]
    attachmentUploadScope?: "bot"
    deferBroadcast?: boolean
    clientNonce?: string
    skipNoncePrecheck?: boolean
    resolvedReplyMessage?: { id: string; authorId?: string | null; type?: string | null }
    resolvedChannel?: ApiCommittedMessageDispatchContext["channel"]
    resolvedChannelIsPrivate?: boolean
    resolvedParentChannel?: ApiCommittedMessageDispatchContext["parentChannel"]
    authorAlreadyThreadParticipant?: boolean
    resolvedChannelRef?: string
    resolvedDmPeerIsBot?: boolean
    beforeHeavyReads?: () => Extract<ApiCreateMessageResult, { ok: false }> | null
    beforeWrite?: () => Promise<Extract<ApiCreateMessageResult, { ok: false }> | null>
    extraStatementsForMessage?: (messageId: string) => unknown[]
    forumThread?: Parameters<typeof queries.communityMessage.createMessage>[1]["forumThread"]
    type?: string
    embeds?: string
    allowEmbedOnly?: boolean
    explicitMentionedUserIds?: readonly string[]
    preserveReadState?: boolean
    skipAuthorWatermark?: boolean
    unarchiveForumOpenerMessageId?: string
  },
): Promise<ApiCreateMessageResult> {
  const { db } = deps
  const {
    authorId,
    authorKind,
    authorOwnerUserId,
    target,
    body,
    source,
    expectedSeq,
    initialSeq,
    deferBroadcast,
    attachmentIds,
    attachmentUploadScope,
    clientNonce,
    skipNoncePrecheck,
    resolvedReplyMessage,
    resolvedChannel,
    resolvedChannelIsPrivate,
    resolvedParentChannel,
    resolvedChannelRef,
    resolvedDmPeerIsBot,
    authorAlreadyThreadParticipant,
    beforeHeavyReads,
    beforeWrite,
    extraStatementsForMessage,
    type,
    embeds,
    allowEmbedOnly,
    explicitMentionedUserIds,
    preserveReadState,
    skipAuthorWatermark,
  } = params

  const finishEarlyError = async (
    errResult: Extract<ApiCreateMessageResult, { ok: false }>,
  ): Promise<ApiCreateMessageResult> =>
    beforeWrite ? ((await beforeWrite()) ?? errResult) : errResult

  const content = typeof body.content === "string" ? body.content : ""
  if (content.length > MAX_MESSAGE_CONTENT_LENGTH) {
    return finishEarlyError({
      ok: false,
      status: 400,
      error: `content must be ≤ ${MAX_MESSAGE_CONTENT_LENGTH} characters`,
    })
  }

  const attachmentIdCount = Array.isArray(attachmentIds) ? attachmentIds.length : 0
  if (attachmentIdCount > MAX_ATTACHMENTS_PER_MESSAGE) {
    return finishEarlyError({
      ok: false,
      status: 400,
      error: `too many attachments (max ${MAX_ATTACHMENTS_PER_MESSAGE})`,
    })
  }

  const hasAttachments = attachmentIdCount > 0
  if (content.trim().length === 0 && !hasAttachments && !allowEmbedOnly) {
    return finishEarlyError({ ok: false, status: 400, error: "content or attachments required" })
  }

  const lookupReplay = () =>
    getCommunityMessageReplay({
      db,
      authorId,
      channelId: target.channelId,
      clientNonce,
    })

  if (clientNonce !== undefined && !skipNoncePrecheck) {
    const preReplayBlocked = beforeHeavyReads?.()
    if (preReplayBlocked) return preReplayBlocked
    const replay = await lookupReplay()
    if (replay) {
      if (beforeWrite) {
        const blocked = await beforeWrite()
        if (blocked) return blocked
      }
      return replay
    }
  }

  const rawReplyToId = typeof body.replyToId === "string" ? body.replyToId : undefined
  let replyToId = rawReplyToId
  const hasOwnerMessageAuth =
    typeof embeds === "string" && embeds.includes(`"kind":"${OWNER_MESSAGE_AUTH_EMBED_KIND}"`)
  const isSystemType = isSystemMessageType(type)
  const skipMentions = isDmTarget(target) || isSystemType
  const mentionType: MentionType | undefined =
    explicitMentionedUserIds === undefined
    && !skipMentions
    && isMentionType(body.mentionType)
      ? body.mentionType
      : undefined

  const resolveReplyLookup = () =>
    rawReplyToId === undefined
      ? Promise.resolve(null)
      : resolvedReplyMessage && resolvedReplyMessage.id === rawReplyToId
        ? Promise.resolve(resolvedReplyMessage)
        : withD1Retry(
            () =>
              queries.communityMessage.getMessageInScope(db, rawReplyToId, {
                channelId: target.channelId,
              }),
            { route: "message-handler:reply-scope" },
          )

  const validateReplyMsg = (
    fetched: {
      id: string
      authorId?: string | null
      type?: string | null
      deletedAt?: string | null
    } | null,
  ):
    | { ok: true; msg: typeof fetched }
    | { ok: false; result: Extract<ApiCreateMessageResult, { ok: false }> } => {
    let msg = fetched
    if (rawReplyToId !== undefined && (!msg || msg.deletedAt)) {
      if (preserveReadState && authorKind === "human") {
        return { ok: false, result: { ok: false, status: 404, error: "question message not found" } }
      }
      if (msg && msg.deletedAt && hasOwnerMessageAuth) return { ok: true, msg: null }
      log.warn("reply_to_out_of_scope_dropped", {
        authorId,
        channelId: target.channelId,
        replyToId: rawReplyToId,
        source: source ?? "web",
      })
      replyToId = undefined
      msg = null
    }
    if (
      preserveReadState
      && authorKind === "human"
      && (!msg || msg.type !== DECISION_CARD_MESSAGE_TYPE)
    ) {
      return { ok: false, result: { ok: false, status: 404, error: "question message not found" } }
    }
    return { ok: true, msg }
  }

  let resolvedReplyMsg: {
    id: string
    authorId?: string | null
    type?: string | null
    deletedAt?: string | null
  } | null = null
  const replyTargets = new Set<string>()
  const mentionTargets = new Set<string>()
  const explicitMentionTargets = new Set<string>()
  let mentionResolution: ApiMentionResolution | undefined

  const preReadBlocked = beforeHeavyReads?.()
  if (preReadBlocked) return preReadBlocked

  if (skipMentions || explicitMentionedUserIds !== undefined) {
    const validated = validateReplyMsg(await resolveReplyLookup())
    if (!validated.ok) return finishEarlyError(validated.result)
    resolvedReplyMsg = validated.msg
    if (
      !isSystemType
      && replyToId
      && resolvedReplyMsg?.authorId
      && resolvedReplyMsg.authorId !== authorId
    ) {
      replyTargets.add(resolvedReplyMsg.authorId)
    }
    if (!skipMentions && explicitMentionedUserIds !== undefined) {
      const preFilterBlocked = beforeHeavyReads?.()
      if (preFilterBlocked) return preFilterBlocked
      const candidatesToCheck = [...new Set([...explicitMentionedUserIds, ...replyTargets])].filter(
        (uid) => uid !== authorId,
      )
      const visibleIds =
        candidatesToCheck.length > 0
          ? await withD1Retry(
              () =>
                queries.communityChannel.filterChannelVisibleUserIds(
                  db,
                  target.channelId,
                  candidatesToCheck,
                ),
              { route: "message-handler:filter-visible" },
            )
          : new Set<string>()
      for (const uid of explicitMentionedUserIds) {
        if (uid === authorId || !visibleIds.has(uid)) continue
        mentionTargets.add(uid)
        explicitMentionTargets.add(uid)
      }
      for (const id of [...replyTargets]) {
        if (!visibleIds.has(id)) replyTargets.delete(id)
      }
    }
  } else {
    const mentionedHandles = content.includes("@") ? extractChatMentionHandles(content) : []
    const mentionStartedAt = authorKind === "bot" && mentionedHandles.length > 0 ? Date.now() : 0
    const needsPrivacyScope =
      mentionedHandles.length > 0 || mentionType === "everyone" || rawReplyToId !== undefined
    const isGroupScoped =
      target.kind === "group_dm" || (target.kind === "thread" && target.serverId === null)
    const groupAnchorId = target.kind === "thread" ? target.parentChannelId : target.channelId
    const serverIdForEveryone =
      mentionType === "everyone" && !isGroupScoped
        ? target.serverId
        : null
    const loadPrivateAudience = (channelId: string, route: string) =>
      withD1Retry(
        () => queries.communityChannel.getPrivateChannelAudienceUserIds(db, channelId),
        { route },
      ).then((ids) => new Set(ids))
    const audiencePromise = !needsPrivacyScope
      ? Promise.resolve(null)
      : isGroupScoped
        ? loadPrivateAudience(groupAnchorId, "message-handler:group-dm-audience")
        : resolvedChannelIsPrivate === false
          ? Promise.resolve(null)
          : resolvedChannelIsPrivate === true
            ? loadPrivateAudience(target.channelId, "message-handler:private-audience")
            : withD1Retry(() => queries.communityChannel.isChannelPrivate(db, target.channelId), {
                route: "message-handler:is-private",
              }).then((isPrivate) =>
                isPrivate
                  ? loadPrivateAudience(target.channelId, "message-handler:private-audience")
                  : null,
              )
    const [fetchedReplyMsg, audienceIds, matchedMembers, serverMemberIds] = await Promise.all([
      resolveReplyLookup(),
      audiencePromise,
      mentionedHandles.length > 0
        ? isGroupScoped
          ? withD1Retry(
              () =>
                queries.communityGroupDm.findGroupDmMembersByHandles(
                  db,
                  groupAnchorId,
                  mentionedHandles,
                ),
              { route: "message-handler:find-group-members-by-handles" },
            )
          : withD1Retry(
              () =>
                queries.communityMember.findServerMembersByHandles(
                  db,
                  target.serverId!,
                  mentionedHandles,
                ),
              { route: "message-handler:find-members-by-handles" },
            )
        : Promise.resolve([]),
      serverIdForEveryone
        ? withD1Retry(() => queries.communityMember.listMemberUserIds(db, serverIdForEveryone), {
            route: "message-handler:list-member-ids",
          })
        : Promise.resolve([] as string[]),
    ])
    const validated = validateReplyMsg(fetchedReplyMsg)
    if (!validated.ok) return finishEarlyError(validated.result)
    resolvedReplyMsg = validated.msg
    if (replyToId && resolvedReplyMsg?.authorId && resolvedReplyMsg.authorId !== authorId) {
      replyTargets.add(resolvedReplyMsg.authorId)
    }

    const matchedCandidateIds = matchedMembers
      .map((member) => member.userId)
      .filter((uid) => uid !== authorId && (!audienceIds || audienceIds.has(uid)))
    const rawEveryoneIds =
      mentionType === "everyone"
        ? audienceIds
          ? [...audienceIds]
          : serverMemberIds
        : []
    const replyCandidateIds =
      replyTargets.size > 0
        ? [...replyTargets].filter((id) => !audienceIds || audienceIds.has(id))
        : []
    const visibilityCandidates = !isGroupScoped
      ? [...new Set([...matchedCandidateIds, ...rawEveryoneIds, ...replyCandidateIds])]
      : []

    const wave2Blocked = beforeHeavyReads?.()
    if (wave2Blocked) return wave2Blocked

    const collectHiddenSuppression =
      authorKind === "bot" && audienceIds !== null && matchedCandidateIds.length > 0
    const { visibleIds: readableUserIds, suppressedHiddenIds } = isGroupScoped
      ? {
          visibleIds: new Set([...matchedCandidateIds, ...rawEveryoneIds, ...replyCandidateIds]),
          suppressedHiddenIds: undefined,
        }
      : visibilityCandidates.length === 0
        ? { visibleIds: new Set<string>(), suppressedHiddenIds: undefined }
        : await withD1Retry(
            async () =>
              collectHiddenSuppression
                ? queries.communityChannel.filterChannelVisibleUserIdsWithSuppression(
                    db,
                    target.channelId,
                    visibilityCandidates,
                    authorOwnerUserId ?? authorId,
                  )
                : {
                    visibleIds: await queries.communityChannel.filterChannelVisibleUserIds(
                      db,
                      target.channelId,
                      visibilityCandidates,
                    ),
                    suppressedHiddenIds: undefined,
                  },
            { route: "message-handler:filter-visible-recipients" },
          )

    for (const uid of matchedCandidateIds) {
      if (!readableUserIds.has(uid)) continue
      mentionTargets.add(uid)
      explicitMentionTargets.add(uid)
    }
    if (authorKind === "bot" && mentionedHandles.length > 0) {
      mentionResolution = {
        mentionedHandles,
        matchedMembers,
        mentionTargets,
        ...(suppressedHiddenIds?.size ? { suppressedHiddenMentionIds: suppressedHiddenIds } : {}),
        durationMs: Math.max(0, Date.now() - mentionStartedAt),
      }
    }
    if (mentionType === "everyone") {
      for (const uid of rawEveryoneIds) {
        if (uid === authorId) continue
        if (!readableUserIds.has(uid)) continue
        mentionTargets.add(uid)
      }
    }
    if (replyTargets.size > 0) {
      const allowedReplyIds = new Set(replyCandidateIds.filter((id) => readableUserIds.has(id)))
      for (const id of [...replyTargets]) {
        if (!allowedReplyIds.has(id)) replyTargets.delete(id)
      }
    }
  }

  const replyParticipants = new Set(replyTargets)
  for (const id of mentionTargets) replyTargets.delete(id)

  let participants: { userId: string; source: string }[] = []
  if (reachIsParticipantSet(target.kind)) {
    const rows: {
      userId: string
      source: typeof PARTICIPANT_SOURCE.SPOKE | typeof PARTICIPANT_SOURCE.MENTION
    }[] = authorAlreadyThreadParticipant ? [] : [{ userId: authorId, source: PARTICIPANT_SOURCE.SPOKE }]
    for (const id of new Set([...explicitMentionTargets, ...replyParticipants])) {
      if (id !== authorId) rows.push({ userId: id, source: PARTICIPANT_SOURCE.MENTION })
    }
    participants = rows
  }

  const qualifiesForFirstAgentReply =
    authorKind === "bot" && !isSystemType && (source === "cli" || source === "daemon-http")
  const messageId =
    qualifiesForFirstAgentReply || extraStatementsForMessage ? generateApiId() : undefined
  const messageStatements = messageId ? (extraStatementsForMessage?.(messageId) ?? []) : []
  const conversationType =
    target.kind === "dm" || target.kind === "group_dm"
      ? "dm"
      : target.kind === "thread" || target.kind === "forum"
        ? "thread"
        : "channel"
  const funnelStatements =
    qualifiesForFirstAgentReply && messageId
      ? [
          queries.communityFunnelAnalytics.recordFirstAgentReplyPersistedStatement(db, {
            botUserId: authorId,
            messageId,
            conversationType,
          }),
        ]
      : []
  const isPreservedQuestionReply = Boolean(
    preserveReadState
      && authorKind === "human"
      && replyToId
      && resolvedReplyMsg?.type === DECISION_CARD_MESSAGE_TYPE,
  )
  const questionAssigneeUserIds =
    type === DECISION_CARD_MESSAGE_TYPE
      ? isDmTarget(target)
        ? target.otherUserId !== authorId ? [target.otherUserId] : []
        : mentionTargets.size > 0
          ? [...mentionTargets].filter((userId) => userId !== authorId)
          : target.kind === "thread" && target.dmOtherUserId && target.dmOtherUserId !== authorId ? [target.dmOtherUserId] : []
      : undefined

  const baseMessageData: Omit<
    Parameters<typeof queries.communityMessage.createMessage>[1],
    "expectedSeq" | "initialSeq"
  > = {
    ...(messageId ? { id: messageId } : {}),
    authorId,
    authorKind,
    content,
    channelId: target.channelId,
    channelType:
      target.kind === "channel"
        ? (resolvedChannel?.type === "forum" ? "forum" : "text")
        : target.kind,
    ...(resolvedChannelIsPrivate !== undefined ? { channelIsPrivate: resolvedChannelIsPrivate } : {}),
    ...(resolvedChannel?.archived !== undefined
      ? { channelArchived: Boolean(resolvedChannel.archived) }
      : {}),
    ...(params.unarchiveForumOpenerMessageId
      ? { unarchiveForumOpenerMessageId: params.unarchiveForumOpenerMessageId }
      : {}),
    ...(type ? { type } : {}),
    ...(embeds !== undefined ? { embeds } : {}),
    ...(questionAssigneeUserIds?.length ? { questionAssigneeUserIds } : {}),
    replyToId,
    mentionType,
    clientNonce,
    includeAuthorProfile: true,
    ...(messageStatements.length || funnelStatements.length
      ? { extraStatements: [...messageStatements, ...funnelStatements] }
      : {}),
    attachmentIds,
    ...(attachmentUploadScope ? { attachmentUploadScope } : {}),
    participants,
    mentions: [
      ...[...mentionTargets].map((userId) => ({ userId, kind: MENTION_KIND.MENTION })),
      ...[...replyTargets].map((userId) => ({ userId, kind: MENTION_KIND.REPLY })),
    ],
    forumThread: params.forumThread,
    ...(skipAuthorWatermark ? { skipAuthorWatermark: true } : {}),
    ...(isPreservedQuestionReply
      ? {
          preserveReadStateWhenOtherUnread:
            target.kind === "dm"
            || target.kind === "group_dm"
            || !target.serverId
              ? {}
              : { serverId: target.serverId },
          markReplyMentionRead: true,
        }
      : {}),
  }

  if (beforeWrite) {
    const blocked = await beforeWrite()
    if (blocked) return blocked
  }

  let created: Awaited<ReturnType<typeof queries.communityMessage.createMessage>>
  try {
    created =
      expectedSeq !== undefined
        ? await queries.communityMessage.createMessage(db, { ...baseMessageData, expectedSeq })
        : initialSeq !== undefined
          ? await queries.communityMessage.createMessage(db, { ...baseMessageData, initialSeq })
          : await queries.communityMessage.createMessage(db, baseMessageData)
  } catch (err) {
    const attachmentConflict = queries.communityMessage.isMessageAttachmentConflict(err)
    const pageConflict = queries.communityMessage.isMessagePageConflict(err)
    if (clientNonce !== undefined && (attachmentConflict || pageConflict || isUniqueConstraintError(err))) {
      const replay = await lookupReplay()
      if (replay) return replay
    }
    if (attachmentConflict) {
      if (authorKind === "bot" || attachmentUploadScope !== undefined) {
        return {
          ok: false,
          status: 403,
          code: "ATTACHMENT_FORWARD_FORBIDDEN",
          error: "attachment cannot be forwarded outward from a 1:1 DM or is not attachable to this target",
          hint: ATTACHMENT_REUPLOAD_HINT,
        }
      }
      return {
        ok: false,
        status: 400,
        error: "attachment not found or not attachable to this target",
      }
    }
    if (pageConflict) {
      if (authorKind === "bot") {
        return {
          ok: false,
          status: 403,
          code: "PAGE_FORWARD_FORBIDDEN",
          error: queries.communityPage.BOT_PAGE_PUBLISH_FORBIDDEN_ERROR,
        }
      }
      return {
        ok: false,
        status: 400,
        error: "page not found or not attachable to this target",
      }
    }
    throw err
  }

  if (created === null) {
    const replay = await lookupReplay()
    if (replay) return replay
    return { ok: false, status: 409, error: "seq_conflict" }
  }

  const joinedParticipantUserIds = created.joinedParticipantUserIds ?? []
  const createdAuthorProfile = (
    created as typeof created & {
      authorProfile?: {
        name: string
        email: string
        image: string | null
        avatarVersion: number
        resourceProfile: CommunityResourceProfile
      }
    }
  ).authorProfile

  const inlineRow: (FullMessageRow & { friendshipId: string | null }) | null = (() => {
    if (!createdAuthorProfile) return null
    let parsedEmbeds: unknown = undefined
    if (created.embeds) {
      try {
        parsedEmbeds = JSON.parse(created.embeds)
      } catch (err) {
        log.warn("embeds_parse_failed", { messageId: created.id, err })
      }
    }
    return {
      id: created.id,
      authorId: created.authorId,
      authorRole: created.authorRole,
      content: created.content,
      type: created.type,
      mentionType: created.mentionType,
      replyToId: created.replyToId,
      embeds: parsedEmbeds,
      createdAt: created.createdAt,
      deletedAt: created.deletedAt ?? null,
      channelId: created.channelId,
      seq: created.seq,
      friendshipId: created.friendshipId ?? null,
      clientNonce: created.clientNonce,
      authorName: createdAuthorProfile.name,
      authorEmail: createdAuthorProfile.email,
      authorImage: createdAuthorProfile.image,
      authorAvatarVersion: createdAuthorProfile.avatarVersion,
      authorOwnerUserId: createdAuthorProfile.resourceProfile.ownerUserId ?? null,
    }
  })()

  const updatedChannelMetrics = (
    created as typeof created & {
      updatedChannelMetrics?: { messageCount: number; lastMessageAt: string | null }
    }
  ).updatedChannelMetrics
  const dispatchChannel =
    resolvedChannel && resolvedChannel.id === target.channelId
      ? !resolvedChannel.parentChannelId
        ? resolvedChannel
        : updatedChannelMetrics
          ? {
              ...resolvedChannel,
              messageCount: updatedChannelMetrics.messageCount,
              lastMessageAt: updatedChannelMetrics.lastMessageAt,
            }
          : undefined
      : undefined
  const committedAttentionIds = [...new Set([...mentionTargets, ...replyTargets])].filter(
    (id) => id !== authorId,
  )

  const committedContext: ApiCommittedMessageDispatchContext = {
    ...(inlineRow ? { message: inlineRow } : {}),
    ...(dispatchChannel ? { channel: dispatchChannel } : {}),
    ...(resolvedChannelIsPrivate !== undefined
      ? { channelIsPrivate: resolvedChannelIsPrivate }
      : {}),
    ...(resolvedParentChannel !== undefined ? { parentChannel: resolvedParentChannel } : {}),
    ...(target.kind !== "dm"
      && !(target.kind === "thread" && target.dmOtherUserId)
      && resolvedChannelRef
      ? { channelRef: resolvedChannelRef }
      : {}),
    attentionIds: committedAttentionIds,
    ...(!hasAttachments ? { attachments: [] } : {}),
    ...(created.clientNonce !== undefined ? { clientNonce: created.clientNonce } : {}),
    ...(createdAuthorProfile?.resourceProfile
      ? { authorResourceProfile: createdAuthorProfile.resourceProfile }
      : {}),
  }
  const hasCommittedContext = Object.keys(committedContext).length > 0
  const readStateRevision = (created as typeof created & { readStateRevision?: number })
    .readStateRevision

  const createdThreadRow: CreatedThreadRow | undefined =
    created.createdThread && params.forumThread
      ? {
          id: created.createdThread.id,
          serverId: params.forumThread.serverId,
          categoryId: null,
          name: created.createdThread.name,
          type: "thread",
          topic: "",
          position: 0,
          parentChannelId: target.channelId,
          creatorId: params.forumThread.creatorId ?? authorId,
          messageCount: 0,
          archived: false,
          postingPolicy: "everyone",
          botDefaultPermission: "write",
          defaultNotificationLevel: null,
          parentMessageId: created.id,
          lastMessageAt: null,
          createdAt: created.createdThread.createdAt,
        }
      : undefined

  const doBroadcast = async (wakeOverrides?: ApiBroadcastWakeOverrides): Promise<void> => {
    const structuralOutcome = {
      ...(joinedParticipantUserIds.length ? { joinedParticipantUserIds } : {}),
    }
    const effectiveContext = wakeOverrides ? { ...committedContext, ...wakeOverrides } : committedContext
    const deliveries: Promise<void>[] = [
      hasCommittedContext || Boolean(wakeOverrides)
        ? dispatchCommittedMessage(deps, created.id, structuralOutcome, effectiveContext)
        : dispatchCommittedMessage(deps, created.id, structuralOutcome),
    ]
    if (readStateRevision !== undefined) {
      deliveries.push(
        broadcastToUserSafe(deps, authorId, {
          type: WS_EVENTS.READ_STATE_ADVANCED,
          revision: readStateRevision,
          inboxChanged: true,
        }),
      )
    }
    if (authorKind === "bot" && target.kind === "thread" && joinedParticipantUserIds.includes(authorId)) {
      deliveries.push(
        queries.communityThread
          .listThreadParticipantUserIds(db, target.channelId)
          .then((recipients) =>
            fanOutToUsers(deps, [...new Set(recipients)], {
              type: WS_EVENTS.CHANNEL_MEMBERSHIP_CHANGE,
              relation: "notify",
              present: true,
              serverId: target.serverId,
              channelId: target.channelId,
              userId: authorId,
            }),
          )
          .catch((error) => {
            log.warn("bot_thread_auto_join_fanout_failed", {
              botUserId: authorId,
              channelId: target.channelId,
              error: String(error),
            })
          }),
      )
    }
    if (created.createdThread) {
      const child =
        createdThreadRow
        ?? (await queries.communityChannel.getThreadChannelByParentMessage(
          db,
          target.channelId,
          created.id,
        ))
      const event = {
        type: WS_EVENTS.CHILD_CHANNEL_CREATE,
        parentChannelId: target.channelId,
        parentMessageId: created.id,
        channel: communityChannelResourceFromStorage(child),
      }
      deliveries.push(fanOutToChannel(deps, target.channelId, CommunityResourceWsEventSchema.parse(event)))
    }
    await Promise.all(deliveries)
  }

  const scheduleBackground = (
    run: () => Promise<unknown>,
    warnEvent: string,
    meta: Record<string, unknown>,
  ) => {
    deps.executionCtx?.waitUntil(
      Promise.resolve()
        .then(run)
        .catch((error) => {
          log.warn(warnEvent, { ...meta, error: String(error) })
        }),
    )
  }

  if (!deferBroadcast) {
    scheduleBackground(doBroadcast, "post_commit_notification_failed", { messageId: created.id })
  }

  const [attachments, row] =
    inlineRow && !attachmentIds?.length
      ? [[] as Awaited<ReturnType<typeof hydrateStoredAttachments>>, inlineRow]
      : await Promise.all([
          attachmentIds?.length ? hydrateStoredAttachments(db, created.id) : Promise.resolve([]),
          inlineRow
            ? Promise.resolve(inlineRow)
            : getInFlightCommittedDispatch<
                unknown,
                unknown,
                unknown,
                Awaited<ReturnType<typeof queries.communityMessage.getMessage>>
              >(db, created.id)?.messagePromise
              ?? withD1Retry(() => queries.communityMessage.getMessage(db, created.id), {
                route: "message-handler:read-back",
              }),
        ])
  if (!row) throw new Error("message not found after insert")

  const stickerAttachmentIds =
    authorKind === "human"
      ? attachments
          .filter((attachment) => attachment.displayMode === ATTACHMENT_DISPLAY_MODE_STICKER)
          .map((attachment) => attachment.id)
      : []
  if (
    stickerAttachmentIds.length > 0
    && typeof queries.communityMeme?.touchUserMemesLastUsed === "function"
  ) {
    scheduleBackground(
      () => queries.communityMeme.touchUserMemesLastUsed(db, authorId, stickerAttachmentIds, Date.now()),
      "meme_last_used_touch_failed",
      { messageId: created.id, authorId },
    )
  }

  const postedRow = { ...row, clientNonce: created.clientNonce }
  const authorResourceProfile = createdAuthorProfile?.resourceProfile
  const botDmMirror =
    target.kind === "dm"
    && !isSystemType
    && target.otherUserId !== authorId
    && (authorKind === "bot" || resolvedDmPeerIsBot !== false)
      ? () =>
          emitBotDmSystemEvents(deps, {
            authorId,
            otherUserId: target.otherUserId,
            content: row.content,
            embeds: row.embeds,
            attachments,
          })
      : null
  const runBroadcastAndSideEffects = async (wakeOverrides?: ApiBroadcastWakeOverrides): Promise<void> => {
    const tasks: Promise<unknown>[] = [doBroadcast(wakeOverrides)]
    if (botDmMirror) {
      tasks.push(
        botDmMirror().catch((error) => {
          log.warn("bot_dm_system_event_unhandled", { messageId: created.id, error: String(error) })
        }),
      )
    }
    await Promise.all(tasks)
  }

  if (!deferBroadcast && botDmMirror) {
    scheduleBackground(botDmMirror, "bot_dm_system_event_unhandled", { messageId: created.id })
  }

  return {
    ok: true,
    row: postedRow,
    attachments,
    attentionIds: committedAttentionIds,
    ...(mentionResolution ? { mentionResolution } : {}),
    ...(authorResourceProfile ? { authorResourceProfile } : {}),
    ...(createdThreadRow ? { createdThread: createdThreadRow } : {}),
    ...(created.unarchivedForumTags !== undefined
      ? { unarchivedForumTags: created.unarchivedForumTags }
      : {}),
    ...(deferBroadcast ? { broadcast: runBroadcastAndSideEffects } : {}),
  }
}

export async function postChannelSystemMessage(
  deps: ApiDispatchDeps,
  params: {
    channelId: string
    serverId: string
    authorId: string
    authorKind?: "human" | "bot"
    content: string
  },
): Promise<{ createdAt: string; content: string } | null> {
  const res = await createCommunityMessage(deps, {
    authorId: params.authorId,
    authorKind: params.authorKind ?? "human",
    target: { kind: "channel", channelId: params.channelId, serverId: params.serverId },
    type: "system",
    body: { content: params.content },
    source: "web",
  })
  if (!res.ok) return null
  return { createdAt: res.row.createdAt, content: params.content }
}
