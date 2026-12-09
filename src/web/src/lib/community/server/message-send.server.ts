import { NextResponse } from "next/server"
import { flattenError } from "zod"
import { queries, withD1Retry, createLogger, CommunityAgentSendRequestSchema, WS_EVENTS, PARTICIPANT_SOURCE, COMMUNITY_CONTRACT_HEADER, COMMUNITY_RESOURCE_CONTRACT_VERSION, CommunityMessagePostedSchema, communityMessageProfileIds, type AgentWakeCommand, type CommunityContract, type CommunityResourceProfile, type SendFollowResult } from "@alook/shared"
import { getDb } from "@/lib/db"
import { mapPostedMessageForApi, readCommunityMessageProfiles } from "./message-payload.server"
import { checkRateLimit } from "@/lib/rate-limit"
import { createCommunityMessage, getCommunityMessageReplay, type MessageTarget } from "./message-handler.server"
import { buildLocalMachineWakeCommands } from "./message-dispatcher.server"
import { createMessageWithThread } from "./create-channels.server"
import { resolveMessageTarget, type MessageTargetDescriptor } from "../messages/message-door"
import { fanOutToChannel, fanOutToUsers } from "./fanout.server"
import { canonicalUserImage } from "../storage"
import { isBotActivityActive } from "../bots/bot-activity-status"
import { preparePagePublication } from "./page-publish.server"
import { prepareBotDecisionCard } from "./decision-card.server"

const log = createLogger({ service: "community-message-send" })

async function resolveHumanLocalWakes(
  db: ReturnType<typeof getDb>,
  userId: string,
  messageId: string,
  localMachineId?: string,
): Promise<AgentWakeCommand[] | undefined> {
  if (!localMachineId) return undefined
  try {
    const owned = await queries.communityMachine.getMachineByIdForUser(db, userId, localMachineId)
    if (!owned) return undefined
    const wakes = await buildLocalMachineWakeCommands(db, messageId, localMachineId)
    return wakes.length > 0 ? wakes : undefined
  } catch (err) {
    log.warn("human_local_wakes_failed", { messageId, err: String(err) })
    return undefined
  }
}

function buildFollowingBotSnapshot(
  profile: Awaited<ReturnType<typeof queries.communityBotFollow.getFollowingBotPublicProfile>>,
) {
  if (!profile) return undefined
  return {
    name: profile.name,
    discriminator: profile.discriminator,
    avatar: canonicalUserImage(profile.id, profile.image, profile.avatarVersion),
    running: isBotActivityActive(profile.statusEmoji, profile.statusText),
  }
}

async function resolveBotLocalWakes(
  db: ReturnType<typeof getDb>,
  botUserId: string,
  messageId: string,
  localMachineId?: string,
): Promise<AgentWakeCommand[] | undefined> {
  if (!localMachineId) return undefined
  try {
    const binding = await queries.communityBot.getBotBinding(db, botUserId)
    if (!binding || !binding.isActive || binding.machineId !== localMachineId) return undefined
    const wakes = await buildLocalMachineWakeCommands(db, messageId, localMachineId)
    return wakes.length > 0 ? wakes : undefined
  } catch (err) {
    log.warn("bot_local_wakes_failed", { messageId, err: String(err) })
    return undefined
  }
}

/**
 * Human/web arm — real channelId in the path (id descriptor). Rate-limit +
 * nonce + 201 shape preserved from the pre-fold channels POST; the raw body is
 * now schema-tightened via the door-core descriptor + createCommunityMessage's
 * own validation (the direction Ingaborg #196 flagged).
 */
export async function handleHumanSend(
  db: ReturnType<typeof getDb>,
  userId: string,
  env: Env,
  descriptor: MessageTargetDescriptor,
  raw: unknown,
  contract: CommunityContract,
  options: { prepare?: () => Promise<{ content: string; attachments: string[] }>; localMachineId?: string } = {},
): Promise<NextResponse> {
  const body = raw as { nonce?: unknown; attachments?: unknown; preserveReadState?: unknown }
  const clientNonce = typeof body?.nonce === "string" ? body.nonce : undefined
  const preserveReadState = body?.preserveReadState === true
  const isDirectChannelId = descriptor.ref === undefined
  const canParallelizeTargetResolve = isDirectChannelId
    || (!descriptor.createDmIfMissing && !descriptor.createThreadIfMissing)
  let rateLimit: Awaited<ReturnType<typeof checkRateLimit>>
  let resolved: Awaited<ReturnType<typeof resolveMessageTarget>>
  let prefetchedReplay: Awaited<ReturnType<typeof getCommunityMessageReplay>> = null
  let prefetchedSeq: number | undefined
  if (isDirectChannelId) {
    ;[rateLimit, resolved, prefetchedReplay, prefetchedSeq] = await Promise.all([
      checkRateLimit(env, "community:msgSend", userId),
      resolveMessageTarget(db, userId, descriptor, "human", "communicate"),
      clientNonce !== undefined
        ? getCommunityMessageReplay({
            db,
            authorId: userId,
            channelId: descriptor.id,
            clientNonce,
          })
        : Promise.resolve(null),
      typeof queries.communityMessage.getIssuedSeq === "function"
        && typeof (db as unknown as { select?: unknown })?.select === "function"
        ? queries.communityMessage.getIssuedSeq(db, descriptor.id)
        : Promise.resolve(undefined),
    ])
  } else if (canParallelizeTargetResolve) {
    ;[rateLimit, resolved] = await Promise.all([
      checkRateLimit(env, "community:msgSend", userId),
      resolveMessageTarget(db, userId, descriptor, "human", "communicate"),
    ])
  } else {
    rateLimit = await checkRateLimit(env, "community:msgSend", userId)
    if (!rateLimit.allowed) {
      return NextResponse.json({ error: "rate limited" }, { status: 429, headers: { "Retry-After": String(rateLimit.retryAfterSec) } })
    }
    resolved = await resolveMessageTarget(db, userId, descriptor, "human", "communicate")
  }
  if (!rateLimit.allowed) {
    return NextResponse.json({ error: "rate limited" }, { status: 429, headers: { "Retry-After": String(rateLimit.retryAfterSec) } })
  }
  if (!resolved.ok) return NextResponse.json({ error: resolved.error }, { status: resolved.status })

  const target = resolved.value.target

  let attachmentIds = Array.isArray(body.attachments)
    ? (body.attachments as unknown[]).filter((x): x is string => typeof x === "string")
    : []
  // A human send into a forum uses the same canonical message door and the
  // same opener+thread primitive as the bot arm. The body is sent separately
  // through this ordinary message door after the caller receives threadId.
  if (target.kind === "forum") {
    const forumBody = raw as { content?: unknown; mentionType?: unknown }
    const content = typeof forumBody.content === "string" ? forumBody.content : ""
    if (!content.trim()) return NextResponse.json({ error: "content is required" }, { status: 400 })
    const created = await createMessageWithThread({
      db,
      authorId: userId,
      authorKind: "human",
      parentChannelId: target.channelId,
      serverId: target.serverId,
      body: { content, mentionType: forumBody.mentionType },
      clientNonce,
      ...(prefetchedSeq !== undefined ? { initialSeq: prefetchedSeq } : {}),
      source: "web",
    })
    if (!created.ok) return NextResponse.json({ error: created.error }, { status: created.status })
    const [mapped, localWakes] = await Promise.all([
      mapPostedMessageForApi(db, target.channelId, { ...created.message, clientNonce }, contract, {
        hasAttachments: created.deduped === true,
      }),
      created.deduped ? Promise.resolve(undefined) : resolveHumanLocalWakes(db, userId, created.message.id, options.localMachineId),
    ])
    const response = humanMessageConfirmation(db, contract, target.channelId, {
      ...mapped,
      threadId: created.thread.id,
      deduped: created.deduped,
      ...(localWakes ? { localWakes } : {}),
    }, created.deduped ? 200 : 201, created.deduped ? undefined : created.authorResourceProfile)
    return response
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
    return humanMessageConfirmation(db, contract, target.channelId, { ...await mapPostedMessageForApi(db, target.channelId, { ...replay.row, clientNonce }, contract), deduped: true }, 200)
  }

  if (options.prepare) {
    const prepared = await options.prepare()
    raw = { ...(raw && typeof raw === "object" ? raw : {}), ...prepared }
    attachmentIds = prepared.attachments
  }

  const resolvedChannel = resolved.value.access?.channel
  const result = await createCommunityMessage({
    db,
    authorId: userId,
    authorKind: "human",
    target,
    body: raw as Record<string, unknown>,
    source: "web",
    clientNonce,
    skipNoncePrecheck: true,
    ...(resolvedChannel ? { resolvedChannel } : {}),
    ...(prefetchedSeq !== undefined ? { initialSeq: prefetchedSeq } : {}),
    attachmentIds: attachmentIds.length > 0 ? attachmentIds : undefined,
    ...(preserveReadState ? { preserveReadState: true } : {}),
  })
  if (!result.ok) return NextResponse.json({ error: result.error }, { status: result.status })
  const [mapped, localWakes] = await Promise.all([
    mapPostedMessageForApi(db, target.channelId, { ...result.row, clientNonce }, contract, {
      hasAttachments: result.deduped === true || attachmentIds.length > 0,
    }),
    result.deduped ? Promise.resolve(undefined) : resolveHumanLocalWakes(db, userId, result.row.id, options.localMachineId),
  ])
  const response = humanMessageConfirmation(db, contract, target.channelId, {
    ...mapped,
    deduped: result.deduped,
    ...(localWakes ? { localWakes } : {}),
  }, 201, result.deduped ? undefined : result.authorResourceProfile)
  return response
}

async function humanMessageConfirmation(
  db: ReturnType<typeof getDb>,
  contract: CommunityContract,
  channelId: string,
  payload: { message: unknown; relatedMessages?: import("@alook/shared").CommunityMessageResource[]; deduped?: boolean; threadId?: string; localWakes?: AgentWakeCommand[] },
  status: number,
  prefetchedAuthorProfile?: CommunityResourceProfile,
): Promise<NextResponse> {
  const message = CommunityMessagePostedSchema.shape.message.parse(payload.message)
  const allMessages = [message, ...(payload.relatedMessages ?? [])]
  const requiredProfileIds = communityMessageProfileIds(allMessages)
  const profiles = prefetchedAuthorProfile
    && requiredProfileIds.length === 1
    && requiredProfileIds[0] === prefetchedAuthorProfile.id
    ? [prefetchedAuthorProfile]
    : await readCommunityMessageProfiles(db, allMessages)
  return NextResponse.json(CommunityMessagePostedSchema.parse({ contractVersion: contract, channelId, ...payload, profiles, deduped: payload.deduped === true }), {
    status, headers: { [COMMUNITY_CONTRACT_HEADER]: String(COMMUNITY_RESOURCE_CONTRACT_VERSION) },
  })
}

/**
 * Bot arm — ref-in-body (`channel`), the former `send` verb's behavior verbatim:
 * single resolve WITH create-if-missing, channel-alignment gate, CAS via
 * `expectedSeq`, agent-message response. Target resolution +
 * per-surface auth flow through the shared door-core (single mask entry).
 */
export async function handleBotSend(
  db: ReturnType<typeof getDb>,
  botUserId: string,
  _env: RuntimeEnv,
  raw: unknown,
  options: { requireAlignment?: boolean; localMachineId?: string } = {},
): Promise<NextResponse> {
  const requireAlignment = options.requireAlignment !== false
  const parsed = CommunityAgentSendRequestSchema.safeParse(raw)
  if (!parsed.success) {
    return NextResponse.json({ error: "invalid payload", details: flattenError(parsed.error) }, { status: 400 })
  }
  const body = parsed.data

  const descriptor: MessageTargetDescriptor = {
    ref: body.channel,
    createDmIfMissing: true,
    createThreadIfMissing: true,
  }
  const resolved = await resolveMessageTarget(db, botUserId, descriptor, "bot", "communicate")
  if (!resolved.ok) {
    return NextResponse.json(
      { error: resolved.error, ...(resolved.hint ? { hint: resolved.hint } : {}) },
      { status: resolved.status },
    )
  }
  const target = resolved.value.target
  const channelId = target.channelId
  let pagePublication: Extract<Awaited<ReturnType<typeof preparePagePublication>>, { ok: true }> | undefined
  const createForumOpener = (serverId: string, expectedSeq?: number, skipNoncePrecheck = false) =>
    createMessageWithThread({
      db,
      authorId: botUserId,
      authorKind: "bot",
      parentChannelId: channelId,
      serverId,
      body: { content: body.content.text },
      clientNonce: body.nonce,
      ...(skipNoncePrecheck ? { skipNoncePrecheck: true } : {}),
      ...(expectedSeq !== undefined ? { expectedSeq } : {}),
      source: "cli",
      ...(pagePublication ? { embeds: pagePublication.embeds, extraStatementsForMessage: pagePublication.statements } : {}),
      ...(body.follow === "start"
        ? {
            extraStatementsForThread: (threadId: string) => [
              queries.communityBotFollow.buildSetBotChannelFollowStatement(db, {
                botId: botUserId,
                channelId: threadId,
                serverId,
              }),
            ],
          }
        : {}),
    })

  const buildChannelFollowResult = (
    followChannelId: string,
    followChannelRef: string,
  ): SendFollowResult | undefined => {
    if (!body.follow) return undefined
    return {
      state: body.follow === "start" ? "following" : "unfollowed",
      channelId: followChannelId,
      channel: followChannelRef,
    }
  }
  const buildForumFollowResult = (
    threadId: string,
    messageChannel: string,
    messageSeq: string,
  ): SendFollowResult | undefined => {
    if (body.follow !== "start") return undefined
    return {
      state: "following",
      channelId: threadId,
      channel: `${messageChannel}/${messageSeq}`,
    }
  }

  const replayResponse = async () => {
    const replay = await getCommunityMessageReplay({
      db,
      authorId: botUserId,
      channelId,
      clientNonce: body.nonce,
    })
    if (!replay) return null
    if (target.kind === "forum") {
      const created = await createForumOpener(target.serverId)
      if (!created.ok) return NextResponse.json({ error: created.error }, { status: created.status })
      const message = await queries.communityAgentInbox.toAgentMessage(db, created.message, botUserId)
      const follow = buildForumFollowResult(created.thread.id, message.channel, message.seq)
      return NextResponse.json({
        state: "sent",
        message,
        threadId: created.thread.id,
        deduped: created.deduped,
        ...(follow ? { follow } : {}),
      })
    }
    const orderedAttachments = replay.attachments.map((a) => ({ id: a.id, filename: a.filename, contentType: a.contentType, size: a.size }))
    const message = await queries.communityAgentInbox.toAgentMessage(db, replay.row, botUserId, orderedAttachments)
    const follow = buildChannelFollowResult(channelId, message.channel)
    return NextResponse.json({ state: "sent", message, deduped: true, ...(follow ? { follow } : {}) })
  }
  const replay = await replayResponse()
  if (replay) return replay

  if (target.kind === "thread") {
    const created = await withD1Retry(
      () => queries.communityThread.addThreadParticipant(db, {
        threadChannelId: channelId,
        userId: botUserId,
        source: PARTICIPANT_SOURCE.ADDED,
      }),
      { route: "community/messages:thread-auto-join" },
    )
    if (created) {
      const event = {
        type: WS_EVENTS.CHANNEL_MEMBERSHIP_CHANGE,
    relation: "notify",
    present: true,
        serverId: target.serverId,
        channelId,
        userId: botUserId,
      } as const
      const recipients = await queries.communityThread.listThreadParticipantUserIds(db, channelId)
      await fanOutToUsers([...new Set(recipients)], event)
    }
  }

  const scopeTarget = { channelId }
  let latestSeq: number | undefined
  let seen = 0
  if (requireAlignment) {
    const [currentLatestSeq, readState] = await Promise.all([
      withD1Retry(() => queries.communityAgentInbox.getLatestSeqForScope(db, channelId), { route: "community/messages:latest-seq" }),
      withD1Retry(() => queries.communityReadState.getReadState(db, { userId: botUserId, ...scopeTarget }), { route: "community/messages:read-state" }),
    ])
    latestSeq = currentLatestSeq
    seen = body.seenUpToSeq ?? readState?.lastReadSeq ?? 0
    const hasUnread = latestSeq > seen
      ? await withD1Retry(
          () => queries.communityAgentInbox.hasDeliverableUnreadForAgentScope(db, botUserId, channelId, seen),
          { route: "community/messages:has-unread" },
        )
      : false
    if (hasUnread) {
      const replay = await replayResponse()
      if (replay) return replay
      return NextResponse.json({ state: "blocked", reason: "unaligned", unreadCount: Math.max(0, latestSeq - seen), latestSeq })
    }
  }

  if (body.follow) {
    if (target.kind === "forum") {
      if (body.follow === "end") {
        return NextResponse.json(
          {
            error: "cannot unfollow a forum channel",
            code: "not_following",
            hint: "Forum posts live in threads. Pass --unfollow on the post thread /<server>/<forum>/#N.",
          },
          { status: 409 },
        )
      }
    } else {
      const currentlyFollowing = await withD1Retry(
        () => queries.communityBotFollow.hasBotChannelFollow(db, { botId: botUserId, channelId }),
        { route: "community/messages:follow-check" },
      )
      if (body.follow === "start" && currentlyFollowing) {
        return NextResponse.json(
          {
            error: "channel is already followed",
            code: "already_following",
            hint: "This channel is already being followed. Resend without --follow, or pass --unfollow when work is done.",
          },
          { status: 409 },
        )
      }
      if (body.follow === "end" && !currentlyFollowing) {
        return NextResponse.json(
          {
            error: "channel is not followed",
            code: "not_following",
            hint: "This channel is not currently being followed. Verify the target ref (for example, thread vs parent channel) or resend without --unfollow.",
          },
          { status: 409 },
        )
      }
    }
  }

  let preparedQuestion: Extract<Awaited<ReturnType<typeof prepareBotDecisionCard>>, { ok: true }> | null = null
  if (body.question !== undefined) {
    const prepared = await prepareBotDecisionCard(db, target, body.question)
    if (!prepared.ok) {
      return NextResponse.json({ error: prepared.error }, { status: prepared.status })
    }
    preparedQuestion = prepared
  }

  const effectiveContent = preparedQuestion ? preparedQuestion.content : body.content.text

  if (body.page) {
    const prepared = await preparePagePublication(db, botUserId, body.page.id)
    if (!prepared.ok) return NextResponse.json({ error: prepared.error }, { status: prepared.status })
    pagePublication = prepared
  }

  if (target.kind === "forum") {
    const created = await createForumOpener(target.serverId, latestSeq, true)
    if (!created.ok) {
      if (requireAlignment && created.status === 409) {
        const freshLatestSeq = await withD1Retry(
          () => queries.communityAgentInbox.getLatestSeqForScope(db, channelId),
          { route: "community/messages:forum-fresh-latest-seq" },
        )
        return NextResponse.json({
          state: "blocked",
          reason: "unaligned",
          unreadCount: Math.max(0, freshLatestSeq - seen),
          latestSeq: freshLatestSeq,
        })
      }
      return NextResponse.json({ error: created.error }, { status: created.status })
    }
    const [message, localWakes, followBotProfile] = await Promise.all([
      queries.communityAgentInbox.toAgentMessage(db, created.message, botUserId),
      created.deduped ? Promise.resolve(undefined) : resolveBotLocalWakes(db, botUserId, created.message.id, options.localMachineId),
      body.follow === "start" && !created.deduped
        ? queries.communityBotFollow.getFollowingBotPublicProfile(db, botUserId).catch((err) => {
            log.warn("bot_follow_update_profile_lookup_failed", { botUserId, err: String(err) })
            return null
          })
        : Promise.resolve(null),
    ])
    const follow = buildForumFollowResult(created.thread.id, message.channel, message.seq)
    if (follow && !created.deduped) {
      const followChannelId = follow.channelId ?? created.thread.id
      const bot = follow.state === "following" ? buildFollowingBotSnapshot(followBotProfile) : undefined
      void fanOutToChannel(followChannelId, {
        type: WS_EVENTS.BOT_FOLLOW_UPDATE,
        channelId: followChannelId,
        serverId: target.serverId,
        botId: botUserId,
        state: follow.state,
        updatedAt: created.message.createdAt,
        ...(bot ? { bot } : {}),
      })
    }
    return NextResponse.json({
      state: "sent",
      message,
      threadId: created.thread.id,
      deduped: created.deduped,
      ...(follow ? { follow } : {}),
      ...(localWakes ? { localWakes } : {}),
    })
  }

  let replyToId: string | undefined
  let resolvedReplyMessage: { id: string; authorId?: string | null; type?: string | null } | undefined
  if (body.replyToSeq !== undefined) {
    const replyTarget = await withD1Retry(
      () => queries.communityMessage.getMessageByChannelAndSeq(db, scopeTarget, body.replyToSeq!),
      { route: "community/messages:reply-lookup" },
    )
    if (!replyTarget) {
      return NextResponse.json({ error: `reply target #${body.replyToSeq} not found in ${body.channel}` }, { status: 400 })
    }
    replyToId = replyTarget.id
    resolvedReplyMessage = replyTarget
  }

  const followStatements = body.follow
    ? [
        body.follow === "start"
          ? queries.communityBotFollow.buildSetBotChannelFollowStatement(db, {
              botId: botUserId,
              channelId,
              serverId: "serverId" in target ? target.serverId : null,
            })
          : queries.communityBotFollow.buildClearBotChannelFollowStatement(db, { botId: botUserId, channelId }),
      ]
    : []
  const extraStatementsForMessage = pagePublication || followStatements.length > 0
    ? (messageId: string) => [
        ...(pagePublication ? pagePublication.statements(messageId) : []),
        ...followStatements,
      ]
    : undefined

  const resolvedChannel = resolved.value.access?.channel
  let result: Awaited<ReturnType<typeof createCommunityMessage>>
  try {
    result = await createCommunityMessage({
      db,
      authorId: botUserId,
      authorKind: "bot",
      target,
      body: { content: effectiveContent, replyToId },
      source: "cli",
      ...(resolvedChannel ? { resolvedChannel } : {}),
      ...(latestSeq !== undefined ? { expectedSeq: latestSeq } : {}),
      attachmentIds: body.attachments.length > 0 ? body.attachments : undefined,
      clientNonce: body.nonce,
      skipNoncePrecheck: true,
      ...(resolvedReplyMessage ? { resolvedReplyMessage } : {}),
      ...(preparedQuestion ? {
        type: preparedQuestion.type,
        embeds: preparedQuestion.embeds,
        explicitMentionedUserIds: preparedQuestion.explicitMentionedUserIds,
      } : {}),
      ...(pagePublication ? { embeds: pagePublication.embeds } : {}),
      ...(extraStatementsForMessage ? { extraStatementsForMessage } : {}),
    })
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err)
    if (
      body.follow === "start"
      && errMsg.includes("UNIQUE constraint failed")
      && errMsg.includes("community_bot_channel_follow")
    ) {
      return NextResponse.json(
        {
          error: "channel is already followed",
          code: "already_following",
          hint: "This channel is already being followed. Resend without --follow, or pass --unfollow when work is done.",
        },
        { status: 409 },
      )
    }
    throw err
  }
  if (!result.ok) {
    if (requireAlignment && result.status === 409) {
      const freshLatestSeq = await withD1Retry(
        () => queries.communityAgentInbox.getLatestSeqForScope(db, channelId),
        { route: "community/messages:fresh-latest-seq" },
      )
      return NextResponse.json({ state: "blocked", reason: "unaligned", unreadCount: Math.max(0, freshLatestSeq - seen), latestSeq: freshLatestSeq })
    }
    return NextResponse.json({ error: result.error }, { status: result.status })
  }

  const orderedAttachments = (result.attachments ?? []).map((a) => ({ id: a.id, filename: a.filename, contentType: a.contentType, size: a.size }))
  const [message, localWakes, followBotProfile] = await Promise.all([
    queries.communityAgentInbox.toAgentMessage(db, result.row, botUserId, orderedAttachments),
    result.deduped ? Promise.resolve(undefined) : resolveBotLocalWakes(db, botUserId, result.row.id, options.localMachineId),
    body.follow === "start" && !result.deduped
      ? queries.communityBotFollow.getFollowingBotPublicProfile(db, botUserId).catch((err) => {
          log.warn("bot_follow_update_profile_lookup_failed", { botUserId, err: String(err) })
          return null
        })
      : Promise.resolve(null),
  ])
  const follow = buildChannelFollowResult(channelId, message.channel)
  if (follow && !result.deduped) {
    const followChannelId = follow.channelId ?? channelId
    const bot = follow.state === "following" ? buildFollowingBotSnapshot(followBotProfile) : undefined
    const serverId = target.kind === "dm" || target.kind === "group_dm" ? null : target.serverId
    void fanOutToChannel(followChannelId, {
      type: WS_EVENTS.BOT_FOLLOW_UPDATE,
      channelId: followChannelId,
      serverId,
      botId: botUserId,
      state: follow.state,
      updatedAt: result.row.createdAt,
      ...(bot ? { bot } : {}),
    })
  }
  return NextResponse.json({
    state: "sent",
    message,
    deduped: result.deduped,
    ...(follow ? { follow } : {}),
    ...(localWakes ? { localWakes } : {}),
  })
}

export async function postChannelSystemMessage(
  db: ReturnType<typeof getDb>,
  params: {
    channelId: string
    serverId: string
    authorId: string
    authorKind?: "human" | "bot"
    content: string
  },
): Promise<{ createdAt: string; content: string } | null> {
  const res = await createCommunityMessage({
    db,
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

export async function sendHumanForwardedMessage(params: {
  db: ReturnType<typeof getDb>
  authorId: string
  target: MessageTarget
  content: string
  embeds: string
  attachmentIds?: string[]
  clientNonce?: string
  contract: CommunityContract
}): Promise<NextResponse> {
  const created = await createCommunityMessage({
    db: params.db,
    authorId: params.authorId,
    authorKind: "human",
    target: params.target,
    body: { content: params.content },
    source: "web",
    clientNonce: params.clientNonce,
    attachmentIds: params.attachmentIds,
    embeds: params.embeds,
    allowEmbedOnly: true,
  })
  if (!created.ok) {
    return NextResponse.json({ error: created.error }, { status: created.status })
  }

  const mapped = await mapPostedMessageForApi(
    params.db,
    params.target.channelId,
    { ...created.row, clientNonce: params.clientNonce },
    params.contract,
    { hasAttachments: created.deduped === true || (params.attachmentIds?.length ?? 0) > 0 },
  )

  return humanMessageConfirmation(
    params.db,
    params.contract,
    params.target.channelId,
    { ...mapped, deduped: created.deduped },
    created.deduped ? 200 : 201,
    created.deduped ? undefined : created.authorResourceProfile,
  )
}
