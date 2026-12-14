import { getCloudflareContext } from "@opennextjs/cloudflare"
import { queries, withD1Retry } from "@alook/shared/db"
import { isMentionType, DECISION_CARD_MESSAGE_TYPE, MAX_MESSAGE_CONTENT_LENGTH, WORK_TURN_PROMPT_MAX_LENGTH, MAX_ATTACHMENTS_PER_MESSAGE, PARTICIPANT_SOURCE, MENTION_KIND, createLogger, isUniqueConstraintError, reachIsParticipantSet, WS_EVENTS, CommunityResourceWsEventSchema, communityChannelResourceFromStorage } from "@alook/shared"
import type { CommunityResourceProfile, MentionType } from "@alook/shared"
import type { Database } from "@alook/shared/db"
import { nanoid } from "nanoid"
import { dispatchCommittedMessage, type CommittedMessageDispatchContext } from "./message-dispatcher.server"
import { getInFlightCommittedDispatch } from "../messages/committed-dispatch-cache"
import { attachmentThumbnailUrl, attachmentUrl } from "../storage"
import { broadcastToUserSafe, fanOutToChannel } from "./fanout.server"

import { extractChatMentionHandles } from "@alook/shared/chat-markdown"

const log = createLogger({ service: "community-message-handler" })

export type MessageTarget =
  | { kind: "channel"; channelId: string; serverId: string }
  | {
    kind: "thread"
    channelId: string
    parentChannelId: string
    serverId: string | null
  }
  | { kind: "dm"; channelId: string; otherUserId: string }
  | { kind: "group_dm"; channelId: string }
  | { kind: "work_thread"; channelId: string }
  // A top-level `forum`-type channel (parentChannelId is null — it's still
  // the addressed channel itself, not a child under it; peer to "channel",
  // not to "thread" which carries a parent). Split out from the generic
  // "channel" kind so the SEND layer can dispatch "does this send open a
  // thread" off the target's own structural kind — the same channel.type the
  // door already resolved — instead of an ad-hoc body field. A body field's
  // presence is a client choice, decoupled from the channel's actual type;
  // branching on the target's own kind here means there is only ever one
  // axis deciding this, not two that can drift apart.
  | { kind: "forum"; channelId: string; serverId: string }

export function isDmTarget<T extends { kind: string }>(target: T): target is Extract<T, { kind: "dm" }>
export function isDmTarget(kind: string): boolean
export function isDmTarget(target: { kind: string } | string): boolean {
  return (typeof target === "string" ? target : target.kind) === "dm"
}

export type IncomingMessageBody = {
  content?: unknown
  replyToId?: unknown
  mentionType?: unknown
}

type CreatedAttachment = {
  id: string
  filename: string
  url: string
  thumbnailUrl?: string
  contentType: string | null
  size: number | null
  width?: number | null
  height?: number | null
}

async function hydrateStoredAttachments(db: Database, messageId: string): Promise<CreatedAttachment[]> {
  const rows = await queries.communityAttachment.listByMessageIds(db, [messageId])
  return rows.map((row) => ({
    id: row.id,
    filename: row.filename,
    url: attachmentUrl(row.targetId, row.id),
    ...(row.thumbnailR2Key ? { thumbnailUrl: attachmentThumbnailUrl(row.targetId, row.id) } : {}),
    contentType: row.contentType,
    size: row.size,
    width: row.width,
    height: row.height,
  }))
}

export async function getCommunityMessageReplay(params: {
  db: Database
  authorId: string
  channelId: string
  clientNonce?: string
}): Promise<CreateMessageOk | null> {
  if (params.clientNonce === undefined) return null
  const existing = await withD1Retry(
    () => queries.communityMessage.getMessageByAuthorAndNonce(params.db, params.authorId, params.clientNonce!),
    { route: "message-handler:nonce-precheck" },
  )
  if (!existing || existing.channelId !== params.channelId) return null
  return {
    ok: true,
    row: existing,
    attachments: await hydrateStoredAttachments(params.db, existing.id),
    deduped: true,
  }
}

type FullMessageRow = NonNullable<
  Awaited<ReturnType<typeof queries.communityMessage.getMessageByAuthorAndNonce>>
>

type CreateMessageError = {
  ok: false
  status: 400 | 404 | 409
  error: string
}

type CreateMessageOk = {
  ok: true
  row: FullMessageRow
  attachments: CreatedAttachment[]
  /**
   * Author profile resource fetched inside `insertMessageRow`'s atomic batch so
   * callers can skip the post-insert `readCommunityMessageProfiles` round-trip
   * on plain messages.
   */
  authorResourceProfile?: CommunityResourceProfile
  /**
   * Present ONLY when the caller passed `deferBroadcast: true`. Invoking it
   * dispatches the committed message through the same D1-rehydrated delivery
   * plan that `createCommunityMessage` would otherwise schedule immediately.
   * Deferred producers invoke it only after their dependent row has committed.
   */
  broadcast?: () => Promise<void>
  /**
   * True when this result is an idempotent replay: a `clientNonce` matched an
   * already-committed message, so NO new seq was claimed and NO WS fan-out
   * fired — the returned `row` is the original. Absent/false on a fresh insert.
   */
  deduped?: boolean
}

export type CreateMessageResult = CreateMessageOk | CreateMessageError

export async function createCommunityMessage(params: {
  db: Database
  authorId: string
  /** Human writers mint/broadcast a bounded account read-state revision hint. */
  authorKind: "human" | "bot"
  target: MessageTarget
  body: IncomingMessageBody
  /** Provenance tag included in diagnostics when a requested reply target is out of scope. */
  source?: "cli" | "daemon-http" | "web"
  /**
   * CAS guard for the agent-send race fix. Only the agent `send` route
   * passes this — it's the `latestSeq` snapshot that route's own alignment
   * check already computed. Omitted by every other caller (web/human sends,
   * thread posts), which keep the unconditional, always-succeeds claim.
   */
  expectedSeq?: number
  /**
   * Non-aligned prefetched seq hint from parallel preflight (`handleHumanSend`).
   * Used on attempt 0 to skip `getIssuedSeq`; on CAS conflict `createMessage`
   * refreshes from `community_message_seq` and retries normally.
   */
  initialSeq?: number
  attachmentIds?: string[]
  /**
   * Do NOT run any WS side effect inline. Instead, on success, return a
   * `broadcast` thunk on the OK result the caller can invoke once its own
   * follow-up writes have committed. Used by the DM-card producers, which
   * persist an approval-request row after the message and roll it back on
   * conflict — broadcasting before that commit would show a phantom card.
   */
  deferBroadcast?: boolean
  /**
   * Idempotency key (mutation-idempotency plan). When present, the handler
   * dedupes on (author, nonce) BEFORE claiming a seq: a resend carrying a
   * nonce that already committed returns the original row with `deduped: true`
   * and fires no side effects. Absent = today's behavior (no dedup lookup).
   */
  clientNonce?: string
  skipNoncePrecheck?: boolean
  resolvedReplyMessage?: { id: string; authorId?: string | null; type?: string | null }
  resolvedChannel?: CommittedMessageDispatchContext["channel"]
  extraStatementsForMessage?: (messageId: string) => unknown[]
  forumThread?: Parameters<typeof queries.communityMessage.createMessage>[1]["forumThread"]
  type?: string
  embeds?: string
  allowEmbedOnly?: boolean
  /**
   * Trusted server override for mention targets (e.g., decision cards). When
   * provided, bypasses text `@` scanning and `@everyone` expansion so mention
   * strings inside question/option prose cannot notify unintended users.
   */
  explicitMentionedUserIds?: readonly string[]
  /**
   * When true and replying to a `question` (Decision Card) message from Inbox,
   * mark the author's unread mention on that card as read and only advance the
   * channel's `lastReadSeq` if no other unread peer messages remain.
   */
  preserveReadState?: boolean
}): Promise<CreateMessageResult> {
  const {
    db,
    authorId,
    authorKind,
    target,
    body,
    source,
    expectedSeq,
    initialSeq,
    deferBroadcast,
    attachmentIds,
    clientNonce,
    skipNoncePrecheck,
    resolvedReplyMessage,
    resolvedChannel,
    extraStatementsForMessage,
    type,
    embeds,
    allowEmbedOnly,
    explicitMentionedUserIds,
    preserveReadState,
  } = params

  const content = typeof body.content === "string" ? body.content : ""
  const maxContentLength = target.kind === "work_thread" ? WORK_TURN_PROMPT_MAX_LENGTH : MAX_MESSAGE_CONTENT_LENGTH
  if (content.length > maxContentLength) {
    return {
      ok: false,
      status: 400,
      error: `content must be ≤ ${maxContentLength} characters`,
    }
  }

  const attachmentIdCount = Array.isArray(attachmentIds) ? attachmentIds.length : 0
  if (attachmentIdCount > MAX_ATTACHMENTS_PER_MESSAGE) {
    return {
      ok: false,
      status: 400,
      error: `too many attachments (max ${MAX_ATTACHMENTS_PER_MESSAGE})`,
    }
  }

  // A message needs either text content OR at least one attachment. Empty
  // both means the client wired something wrong — but a bare
  // attachments-only send is a legitimate flow (drop an image, hit Enter).
  const hasAttachments = attachmentIdCount > 0
  if (content.trim().length === 0 && !hasAttachments && !allowEmbedOnly) {
    return { ok: false, status: 400, error: "content or attachments required" }
  }

  // Idempotency pre-check (mutation-idempotency plan): a resend carrying a
  // nonce this author already committed must NOT claim a new seq or re-fire WS
  // fan-out. Look it up BEFORE the seq claim and short-circuit with the
  // original row. Absent nonce = today's behavior (no lookup at all). The
  // race where two concurrent first-sends both pass this check is caught at
  // insert time by the partial-unique-index handler below.
  if (clientNonce !== undefined && !skipNoncePrecheck) {
    const replay = await getCommunityMessageReplay({ db, authorId, channelId: target.channelId, clientNonce })
    if (replay) return replay
  }

  // A client-supplied `replyToId` must reference a message IN THE TARGET
  // channel. Validate on the WRITE path (not just the preview path below at
  // ~:520, which only *skips the preview* for an out-of-scope id while still
  // persisting the dangling reference). Without this, any client — web, CLI,
  // or bot (#204, bots ride the same send codepath as users) — could POST a
  // cross-scope `replyToId`; it would insert, then render as an unresolvable
  // "unknown" reply because `getMessageInScope` can't resolve it. We drop the
  // out-of-scope id (store as a plain message) rather than 400 — lenient,
  // matching the send path's "never fail the send on an edge case" posture —
  // and warn-log it as a likely client bug. `getMessageInScope` is scoped
  // `WHERE id = ? AND channelId = ?`, so a private source channel the author
  // can't otherwise see is denied here too (no leak of its content/existence).
  const rawReplyToId =
    typeof body.replyToId === "string" ? body.replyToId : undefined
  let replyToId = rawReplyToId

  let resolvedReplyMsg:
    | { id: string; authorId?: string | null; type?: string | null; deletedAt?: string | null }
    | null = null
  if (rawReplyToId !== undefined) {
    resolvedReplyMsg = resolvedReplyMessage && resolvedReplyMessage.id === rawReplyToId
      ? resolvedReplyMessage
      : await withD1Retry(
          () => queries.communityMessage.getMessageInScope(db, rawReplyToId, { channelId: target.channelId }),
          { route: "message-handler:reply-scope" },
        )
    if (!resolvedReplyMsg || resolvedReplyMsg.deletedAt) {
      if (preserveReadState && authorKind === "human") {
        return { ok: false, status: 404, error: "question message not found" }
      }
      log.warn("reply_to_out_of_scope_dropped", {
        authorId,
        channelId: target.channelId,
        replyToId: rawReplyToId,
        source: source ?? "web",
      })
      replyToId = undefined
      resolvedReplyMsg = null
    }
  }
  if (
    preserveReadState
    && authorKind === "human"
    && (!resolvedReplyMsg || resolvedReplyMsg.type !== DECISION_CARD_MESSAGE_TYPE)
  ) {
    return { ok: false, status: 404, error: "question message not found" }
  }
  const skipMentions = isDmTarget(target) || target.kind === "work_thread"
  const mentionType: MentionType | undefined =
    explicitMentionedUserIds === undefined && !skipMentions && isMentionType(body.mentionType)
      ? body.mentionType
      : undefined

  // Reply target for mention broadcasts. Scoped at the query level (not a
  // post-hoc `.filter()`) so a caller can't attach a preview of a message
  // from a different DM/channel by passing its id. The payload-side reply
  // preview is rebuilt from this same persisted relation by the dispatcher.
  const replyTargets = new Set<string>()

  if (replyToId && resolvedReplyMsg) {
    // single-id path — see `dm/[id]/messages/route.ts` / `channels/[id]/messages/route.ts` for the batched N-id path
    if (resolvedReplyMsg.authorId && resolvedReplyMsg.authorId !== authorId) {
      replyTargets.add(resolvedReplyMsg.authorId)
    }
  }

  // Mention extraction is channel/thread only — DMs have no member roster
  // and no @-anyone semantics.
  //
  // Candidate scoping: a message can only mention/notify users in the unit's
  // OWN audience. For a private channel/post/thread that's the (climb-based)
  // audience — a channel/post can only mention its own members; a thread climbs
  // to its parent channel's audience. `@everyone` and reply targets are
  // likewise clamped to that audience. There is NO invite-by-mention at the
  // channel level (roster changes only via owner-add). Public/uncategorized
  // channels are unchanged (whole-server candidates).
  const mentionTargets = new Set<string>()
  // Subset of `mentionTargets` that came from an EXPLICIT `@user` (not a mass
  // `@everyone`). Only explicit mentions enroll someone as a permanent
  // thread participant — a broadcast `@everyone` notifies once but must not
  // subscribe the whole channel/server to every future reply (that would defeat
  // the notification dimension). See the thread-participation block below.
  const explicitMentionTargets = new Set<string>()
  if (!skipMentions) {
    if (explicitMentionedUserIds !== undefined) {
      const candidatesToCheck = [...new Set([...explicitMentionedUserIds, ...replyTargets])].filter((uid) => uid !== authorId)
      const visibleIds = candidatesToCheck.length > 0
        ? await withD1Retry(
            () => queries.communityChannel.filterChannelVisibleUserIds(db, target.channelId, candidatesToCheck),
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
    } else {
      const mentionedHandles = typeof content === "string" && content.includes("@")
        ? extractChatMentionHandles(content)
        : []
      const needsPrivacyScope =
        mentionedHandles.length > 0
        || mentionType === "everyone"
        || replyTargets.size > 0
      const isGroupScoped = target.kind === "group_dm" || (target.kind === "thread" && target.serverId === null)
      const groupAnchorId = target.kind === "thread" ? target.parentChannelId : target.channelId
      const [audienceIds, matchedMembers] = await Promise.all([
        needsPrivacyScope
          ? isGroupScoped
            ? withD1Retry(
                () => queries.communityChannel.getPrivateChannelAudienceUserIds(db, groupAnchorId),
                { route: "message-handler:group-dm-audience" },
              ).then((ids) => new Set(ids))
            : withD1Retry(
                () => queries.communityChannel.isChannelPrivate(db, target.channelId),
                { route: "message-handler:is-private" },
              ).then(async (isPrivate) =>
                isPrivate
                  ? new Set(
                      await withD1Retry(
                        () => queries.communityChannel.getPrivateChannelAudienceUserIds(db, target.channelId),
                        { route: "message-handler:private-audience" },
                      ),
                    )
                  : null,
              )
          : Promise.resolve(null),
        mentionedHandles.length > 0
          ? isGroupScoped
            ? withD1Retry(
                () => queries.communityGroupDm.findGroupDmMembersByHandles(db, groupAnchorId, mentionedHandles),
                { route: "message-handler:find-group-members-by-handles" },
              )
            : withD1Retry(
                () => queries.communityMember.findServerMembersByHandles(db, target.serverId!, mentionedHandles),
                { route: "message-handler:find-members-by-handles" },
              )
          : Promise.resolve([]),
      ])
      const matchedCandidateIds = matchedMembers
        .map((member) => member.userId)
        .filter((uid) => uid !== authorId && (!audienceIds || audienceIds.has(uid)))
      if (matchedCandidateIds.length > 0) {
        const readableMentionIds = isGroupScoped
          ? new Set(matchedCandidateIds)
          : await withD1Retry(
              () => queries.communityChannel.filterChannelVisibleUserIds(db, target.channelId, matchedCandidateIds),
              { route: "message-handler:filter-explicit-mentions" },
            )
        for (const uid of matchedCandidateIds) {
          if (!readableMentionIds.has(uid)) continue
          mentionTargets.add(uid)
          explicitMentionTargets.add(uid)
        }
      }
      if (mentionType === "everyone") {
        const serverId = target.kind === "group_dm" ? null : target.serverId
        const rawEveryoneIds = audienceIds
          ? [...audienceIds]
          : !serverId
            ? []
            : await withD1Retry(
                () => queries.communityMember.listMemberUserIds(db, serverId),
                { route: "message-handler:list-member-ids" },
              )
        const filteredEveryoneIds = !isGroupScoped && rawEveryoneIds.length > 0 && typeof queries.communityChannel.filterChannelBulkWakeUserIds === "function"
          ? await withD1Retry(
              () => queries.communityChannel.filterChannelBulkWakeUserIds(db, target.channelId, rawEveryoneIds),
              { route: "message-handler:filter-everyone-bulk-wake" },
            )
          : rawEveryoneIds
        for (const uid of filteredEveryoneIds) {
          if (uid !== authorId) mentionTargets.add(uid)
        }
      }

      // Reply targets outside the readable/bulk-wake audience are dropped (a
      // former member or a bot with `none` / `read` permission must not be
      // woken by non-mention replies).
      if (replyTargets.size > 0) {
        const replyCandidateIds = [...replyTargets].filter((id) => !audienceIds || audienceIds.has(id))
        const allowedReplyIds = !isGroupScoped && replyCandidateIds.length > 0 && typeof queries.communityChannel.filterChannelBulkWakeUserIds === "function"
          ? new Set(
              await withD1Retry(
                () => queries.communityChannel.filterChannelBulkWakeUserIds(db, target.channelId, replyCandidateIds),
                { route: "message-handler:filter-reply-targets" },
              ),
            )
          : new Set(replyCandidateIds)
        for (const id of [...replyTargets]) {
          if (!allowedReplyIds.has(id)) replyTargets.delete(id)
        }
      }
    }
  }

  // Snapshot the (audience-filtered) reply targets for thread enrollment BEFORE
  // the mention-row dedup below strips them. A direct reply always enrolls the
  // replied-to user as a participant — even when a co-occurring `@everyone`
  // also caught them (in which case they'd otherwise vanish from `replyTargets`
  // AND be absent from `explicitMentionTargets`).
  const replyParticipants = new Set(replyTargets)

  // Mention beats reply — never double-count the same user.
  for (const id of mentionTargets) replyTargets.delete(id)

  // Thread participation (notification dimension). A thread's NOTIFY set is
  // its participant rows — join by:
  //   - speaking: the author becomes a participant (source "spoke").
  //   - @mention: an explicitly mentioned/replied audience member becomes a
  //     participant (source "mention"). `mentionTargets`/`replyTargets` are
  //     already scoped to the unit's audience by the block above.
  // Only actual speaking, explicit mentions and replies enroll participants.
  // Enroll gate = the REACH axis (B2): a message enrolls participants iff its
  // channel's reach is `participant-set`. This is the WRITE side of red-line ③ —
  // it keys on the SAME reach value that the fan-out recipient set and the
  // agent-inbox deliverable narrowing (the READ side, who's-participant) key on,
  // so who-enrolls and who's-read can never drift (the class of bug the agent
  // thread-inbox deadlock was). `target.kind` is the channel's stored type here
  // (channel/thread/forum/dm). NOT folded with parent-channel delivery: that
  // is a distinct STRUCTURAL fact ("has a parent channel" → railChannelId /
  // parent CHILD_CHANNEL_UPDATE tick), which merely coincides with participant-set
  // for today's types — a future type could have a parent but server reach, or
  // participant reach without a parent, so the two rules stay separate.
  let participants: { userId: string; source: string }[] = []
  if (reachIsParticipantSet(target.kind)) {
    const rows: { userId: string; source: typeof PARTICIPANT_SOURCE.SPOKE | typeof PARTICIPANT_SOURCE.MENTION }[] = [
      { userId: authorId, source: PARTICIPANT_SOURCE.SPOKE },
    ]
    // Only EXPLICIT `@user` mentions + reply targets enroll as participants. A
    // mass `@everyone` is in `mentionTargets` (so everyone is notified
    // once) but NOT in `explicitMentionTargets`, so it doesn't permanently
    // subscribe the whole channel/server to the thread. `replyParticipants` is
    // the pre-dedup snapshot so a reply still enrolls even under `@everyone`.
    for (const id of new Set([...explicitMentionTargets, ...replyParticipants])) {
      if (id !== authorId) rows.push({ userId: id, source: PARTICIPANT_SOURCE.MENTION })
    }

    participants = rows
  }

  const qualifiesForFirstAgentReply = authorKind === "bot"
    && (source === "cli" || source === "daemon-http")
  const messageId = qualifiesForFirstAgentReply || extraStatementsForMessage ? nanoid() : undefined
  const messageStatements = messageId ? extraStatementsForMessage?.(messageId) ?? [] : []
  const conversationType = target.kind === "dm" || target.kind === "group_dm"
    ? "dm"
    : target.kind === "thread" || target.kind === "forum"
      ? "thread"
      : "channel"
  const funnelStatements = qualifiesForFirstAgentReply && messageId
    ? [queries.communityFunnelAnalytics.recordFirstAgentReplyPersistedStatement(db, {
        botUserId: authorId,
        messageId,
        conversationType,
      })]
    : []
  const isPreservedQuestionReply = Boolean(
    preserveReadState
    && authorKind === "human"
    && replyToId
    && resolvedReplyMsg?.type === DECISION_CARD_MESSAGE_TYPE,
  )
  const questionAssigneeUserIds = type === DECISION_CARD_MESSAGE_TYPE
    ? (isDmTarget(target)
      ? (target.otherUserId !== authorId ? [target.otherUserId] : [])
      : [...mentionTargets].filter((userId) => userId !== authorId))
    : undefined

  const baseMessageData: Omit<Parameters<typeof queries.communityMessage.createMessage>[1], "expectedSeq" | "initialSeq"> = {
    ...(messageId ? { id: messageId } : {}),
    authorId,
    authorKind,
    content,
    channelId: target.channelId,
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
    participants,
    mentions: [
      ...[...mentionTargets].map((userId) => ({ userId, kind: MENTION_KIND.MENTION })),
      ...[...replyTargets].map((userId) => ({ userId, kind: MENTION_KIND.REPLY })),
    ],
    forumThread: params.forumThread,
    ...(isPreservedQuestionReply
      ? {
          preserveReadStateWhenOtherUnread:
            target.kind === "dm" || target.kind === "group_dm" || target.kind === "work_thread" || !target.serverId
              ? {}
              : { serverId: target.serverId },
          markReplyMentionRead: true,
        }
      : {}),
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
    if (clientNonce !== undefined && (attachmentConflict || isUniqueConstraintError(err))) {
      const replay = await getCommunityMessageReplay({ db, authorId, channelId: target.channelId, clientNonce })
      if (replay) return replay
    }
    if (attachmentConflict) {
      return { ok: false, status: 400, error: "attachment not found or not attachable to this target" }
    }
    throw err
  }

  if (created === null) {
    const replay = await getCommunityMessageReplay({ db, authorId, channelId: target.channelId, clientNonce })
    if (replay) return replay
    return { ok: false, status: 409, error: "seq_conflict" }
  }

  const joinedParticipantUserIds = created.joinedParticipantUserIds ?? []

  const createdAuthorProfile = (created as typeof created & {
    authorProfile?: {
      name: string
      email: string
      image: string | null
      avatarVersion: number
      resourceProfile: CommunityResourceProfile
    }
  }).authorProfile

  const buildRowFromCreated = (): (FullMessageRow & { friendshipId: string | null }) | null => {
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
  }

  const inlineRow = buildRowFromCreated()
  const committedContext: CommittedMessageDispatchContext = {
    ...(inlineRow ? { message: inlineRow } : {}),
    ...(resolvedChannel && resolvedChannel.id === target.channelId && !resolvedChannel.parentChannelId
      ? { channel: resolvedChannel }
      : {}),
    ...(!hasAttachments ? { attachments: [] } : {}),
    ...(created.clientNonce !== undefined ? { clientNonce: created.clientNonce } : {}),
    ...(createdAuthorProfile?.resourceProfile
      ? { authorResourceProfile: createdAuthorProfile.resourceProfile }
      : {}),
  }
  const hasCommittedContext = Object.keys(committedContext).length > 0

  // Delivery is planned from committed D1 facts. The handler contributes only
  // structural outcomes that cannot be safely reconstructed later.
  const readStateRevision = (created as typeof created & {
    readStateRevision?: number
  }).readStateRevision
  const doBroadcast = async (): Promise<void> => {
    const structuralOutcome = {
      ...(joinedParticipantUserIds.length ? { joinedParticipantUserIds } : {}),
    }
    const deliveries: Promise<void>[] = [
      hasCommittedContext
        ? dispatchCommittedMessage(db, created.id, structuralOutcome, committedContext)
        : dispatchCommittedMessage(db, created.id, structuralOutcome),
    ]
    if (readStateRevision !== undefined) {
      deliveries.push(broadcastToUserSafe(authorId, {
        type: WS_EVENTS.READ_STATE_ADVANCED,
        revision: readStateRevision,
        inboxChanged: true,
      }))
    }
    if (created.createdThread) {
      const child = await queries.communityChannel.getThreadChannelByParentMessage(db, target.channelId, created.id)
      const event = {
        type: WS_EVENTS.CHILD_CHANNEL_CREATE,
        parentChannelId: target.channelId,
        parentMessageId: created.id,
        channel: communityChannelResourceFromStorage(child),
      }
      deliveries.push(fanOutToChannel(target.channelId, CommunityResourceWsEventSchema.parse(event)))
    }
    await Promise.all(deliveries)
  }

  if (!deferBroadcast) {
    const broadcastWork = doBroadcast().catch((error) => {
      log.warn("post_commit_notification_failed", { messageId: created.id, error: String(error) })
    })
    try {
      getCloudflareContext().ctx?.waitUntil(broadcastWork)
    } catch {
      // Unit tests and non-Cloudflare callers may not expose a request context.
    }
  }

  const inFlightMessagePromise = inlineRow
    ? undefined
    : getInFlightCommittedDispatch<
        unknown,
        unknown,
        unknown,
        Awaited<ReturnType<typeof queries.communityMessage.getMessage>>
      >(db, created.id)?.messagePromise
  const [attachments, row] = await Promise.all([
    attachmentIds?.length ? hydrateStoredAttachments(db, created.id) : Promise.resolve([]),
    inlineRow
      ? Promise.resolve(inlineRow)
      : inFlightMessagePromise ?? withD1Retry(
          () => queries.communityMessage.getMessage(db, created.id),
          { route: "message-handler:read-back" },
        ),
  ])
  if (!row) {
    // createMessage just inserted this row; getMessage returning null means
    // the DB is gone — surface that to the caller instead of inventing data.
    throw new Error("message not found after insert")
  }

  const postedRow = { ...row, clientNonce: created.clientNonce }
  const authorResourceProfile = createdAuthorProfile?.resourceProfile
  if (deferBroadcast) {
    return {
      ok: true,
      row: postedRow,
      attachments,
      ...(authorResourceProfile ? { authorResourceProfile } : {}),
      broadcast: doBroadcast,
    }
  }
  return {
    ok: true,
    row: postedRow,
    attachments,
    ...(authorResourceProfile ? { authorResourceProfile } : {}),
  }
}
