import { NextResponse } from "next/server"
import { flattenError } from "zod"
import { queries, withD1Retry } from "@alook/shared/db"
import { createLogger, buildPiiRedactionsEmbed, CommunityAgentSendRequestSchema, WS_EVENTS, PARTICIPANT_SOURCE, COMMUNITY_CONTRACT_HEADER, COMMUNITY_RESOURCE_CONTRACT_VERSION, CommunityMessagePostedSchema, communityMessageProfileIds, type AgentWakeCommand, type CommunityAgentCursor, type CommunityCliAckResponse, type CommunityContract, type CommunityResourceProfile } from "@alook/shared"
import { getDb } from "@/lib/db"
import { applyBotAckCursors, mergeAckCursorResults } from "./bot-inbox-ack.server"
import { mapPostedMessageForApi, readCommunityMessageProfiles } from "./message-payload.server"
import { checkRateLimit } from "@/lib/rate-limit"
import { createCommunityMessage, getCommunityMessageReplay, type MessageTarget } from "./message-handler.server"
import { buildLocalMachineWakeCommands } from "./message-dispatcher.server"
import { createMessageWithThread } from "./create-channels.server"
import { resolveMessageTarget, type MessageTargetDescriptor } from "../messages/message-door"
import { fanOutToUsers } from "./fanout.server"
import { preparePagePublication } from "@alook/shared/page-publish"
import { prepareBotDecisionCard } from "./decision-card.server"

const log = createLogger({ service: "community-message-send" })

function mergeSerializedEmbeds(existingJson: string | undefined, extraEmbed: unknown): string {
  if (!existingJson) return JSON.stringify([extraEmbed])
  const parsed: unknown = JSON.parse(existingJson)
  return JSON.stringify(Array.isArray(parsed) ? [...parsed, extraEmbed] : [extraEmbed])
}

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
  if (target.kind === "work_thread") {
    return NextResponse.json({ error: "use /api/work/threads/[id]/send for work threads" }, { status: 400 })
  }
  if (clientNonce?.startsWith("srv:")) {
    return NextResponse.json({ error: "invalid clientNonce" }, { status: 400 })
  }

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
  env: RuntimeEnv,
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
  if (target.kind === "work_thread") {
    return NextResponse.json({ error: "use /api/work/threads/[id]/send for work threads" }, { status: 400 })
  }
  if (body.nonce?.startsWith("srv:")) {
    return NextResponse.json({ error: "invalid nonce" }, { status: 400 })
  }
  const channelId = target.channelId
  const normalizedBodyChannel = body.channel.trim().toLowerCase()
  const requestAckCursors = body.ackCursors ?? []
  let targetAckSeq = 0
  const targetAckCursors: CommunityAgentCursor[] = []
  const otherAckCursors: CommunityAgentCursor[] = []
  for (const cursor of requestAckCursors) {
    const matchesTarget = cursor.channelId
      ? cursor.channelId === channelId
      : cursor.channel.trim().toLowerCase() === normalizedBodyChannel
    if (matchesTarget) {
      targetAckSeq = Math.max(targetAckSeq, cursor.seq)
      targetAckCursors.push({ ...cursor, channelId })
    } else {
      otherAckCursors.push(cursor)
    }
  }

  const applyPiggybackedAcks = async (
    committedTargetSeq: number | null,
    isReplay: boolean,
  ): Promise<CommunityCliAckResponse | undefined> => {
    if (requestAckCursors.length === 0) return undefined
    const coveredTargetCursors: CommunityAgentCursor[] = []
    const unverifiedTargetCursors: CommunityAgentCursor[] = []
    for (const cursor of targetAckCursors) {
      if (!isReplay && committedTargetSeq !== null && cursor.seq < committedTargetSeq) {
        coveredTargetCursors.push({ channel: cursor.channel, channelId, seq: cursor.seq })
      } else {
        unverifiedTargetCursors.push(cursor)
      }
    }
    const targetApplied: CommunityCliAckResponse | null = coveredTargetCursors.length > 0
      ? mergeAckCursorResults({ ok: true, applied: coveredTargetCursors, failed: [] })
      : null
    const cursorsToBump = [...unverifiedTargetCursors, ...otherAckCursors]
    if (cursorsToBump.length === 0) return targetApplied ?? undefined
    try {
      const bumpedResult = await applyBotAckCursors(db, botUserId, cursorsToBump, { isolateTransientErrors: true })
      return mergeAckCursorResults(targetApplied, bumpedResult)
    } catch (err) {
      log.warn("bot_send_piggyback_ack_failed", { botUserId, channelId, err: String(err) })
      return targetApplied ?? undefined
    }
  }

  const botSentResponse = (
    message: unknown,
    extra: {
      deduped?: boolean
      threadId?: string
      localWakes?: unknown
      piggybackAck?: CommunityCliAckResponse
    },
  ) => NextResponse.json({
    state: "sent",
    message,
    ...(extra.threadId !== undefined ? { threadId: extra.threadId } : {}),
    deduped: extra.deduped,
    ...(extra.localWakes ? { localWakes: extra.localWakes } : {}),
    ...(extra.piggybackAck
      ? {
          ackApplied: extra.piggybackAck.applied,
          ...(extra.piggybackAck.failed.length > 0 ? { ackFailed: extra.piggybackAck.failed } : {}),
        }
      : {}),
  })

  let pagePublication: Extract<Awaited<ReturnType<typeof preparePagePublication>>, { ok: true }> | undefined
  let botEmbedsJson: string | undefined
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
      ...(botEmbedsJson ? { embeds: botEmbedsJson } : {}),
      ...(pagePublication ? { extraStatementsForMessage: pagePublication.statements } : {}),
    })

  const resolvedChannel = resolved.value.access?.channel
  const prefetchedChannels = resolvedChannel
    ? new Map([[
        resolvedChannel.id,
        {
          id: resolvedChannel.id,
          name: resolvedChannel.name,
          type: resolvedChannel.type,
          serverId: resolvedChannel.serverId,
          parentChannelId: resolvedChannel.parentChannelId,
          parentMessageId: resolvedChannel.parentMessageId,
        },
      ]])
    : undefined

  const formatReplayResponse = async (replay: NonNullable<Awaited<ReturnType<typeof getCommunityMessageReplay>>>) => {
    if (target.kind === "forum") {
      const created = await createForumOpener(target.serverId)
      if (!created.ok) return NextResponse.json({ error: created.error }, { status: created.status })
      const [message, piggybackAck] = await Promise.all([
        queries.communityAgentInbox.toAgentMessage(db, created.message, botUserId, undefined, prefetchedChannels),
        applyPiggybackedAcks(created.message.seq ?? null, created.deduped === true),
      ])
      return botSentResponse(message, { threadId: created.thread.id, deduped: created.deduped, piggybackAck })
    }
    const orderedAttachments = replay.attachments.map((a) => ({ id: a.id, filename: a.filename, contentType: a.contentType, size: a.size }))
    const [message, piggybackAck] = await Promise.all([
      queries.communityAgentInbox.toAgentMessage(db, replay.row, botUserId, orderedAttachments, prefetchedChannels),
      applyPiggybackedAcks(replay.row.seq ?? null, true),
    ])
    return botSentResponse(message, { deduped: true, piggybackAck })
  }

  const replayResponse = async () => {
    const replay = await getCommunityMessageReplay({
      db,
      authorId: botUserId,
      channelId,
      clientNonce: body.nonce,
    })
    if (!replay) return null
    return formatReplayResponse(replay)
  }

  const scopeTarget = { channelId }
  const isRealDb = typeof (db as { select?: unknown })?.select === "function"
  let latestSeq: number | undefined
  let seen = 0
  let prefetchedReplyTarget: Awaited<ReturnType<typeof queries.communityMessage.getMessageByChannelAndSeq>> | undefined
  let hasPrefetchedReplyTarget = false

  if (isRealDb) {
    const shouldPrefetchReply = body.replyToSeq !== undefined && target.kind !== "forum"
    const [initialReplay, currentLatestSeq, readState, replyTargetRow] = await Promise.all([
      getCommunityMessageReplay({
        db,
        authorId: botUserId,
        channelId,
        clientNonce: body.nonce,
      }),
      requireAlignment
        ? withD1Retry(() => queries.communityAgentInbox.getLatestSeqForScope(db, channelId), { route: "community/messages:latest-seq" })
        : Promise.resolve(undefined),
      requireAlignment
        ? withD1Retry(() => queries.communityReadState.getReadState(db, { userId: botUserId, ...scopeTarget }), { route: "community/messages:read-state" })
        : Promise.resolve(null),
      shouldPrefetchReply
        ? withD1Retry(
            () => queries.communityMessage.getMessageByChannelAndSeq(db, scopeTarget, body.replyToSeq!),
            { route: "community/messages:reply-lookup" },
          )
        : Promise.resolve(undefined),
    ])
    if (initialReplay) return formatReplayResponse(initialReplay)
    if (shouldPrefetchReply) {
      prefetchedReplyTarget = replyTargetRow
      hasPrefetchedReplyTarget = true
    }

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
        void fanOutToUsers([...new Set(recipients)], event)
      }
    }

    if (requireAlignment && currentLatestSeq !== undefined) {
      latestSeq = currentLatestSeq
      seen = Math.max(readState?.lastReadSeq ?? 0, body.seenUpToSeq ?? 0, targetAckSeq)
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
  } else {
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
        void fanOutToUsers([...new Set(recipients)], event)
      }
    }

    if (requireAlignment) {
      const [currentLatestSeq, readState] = await Promise.all([
        withD1Retry(() => queries.communityAgentInbox.getLatestSeqForScope(db, channelId), { route: "community/messages:latest-seq" }),
        withD1Retry(() => queries.communityReadState.getReadState(db, { userId: botUserId, ...scopeTarget }), { route: "community/messages:read-state" }),
      ])
      latestSeq = currentLatestSeq
      seen = Math.max(readState?.lastReadSeq ?? 0, body.seenUpToSeq ?? 0, targetAckSeq)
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
    const prepared = await preparePagePublication(db, botUserId, body.page.id, env)
    if (!prepared.ok) return NextResponse.json({ error: prepared.error }, { status: prepared.status })
    pagePublication = prepared
  }

  botEmbedsJson = pagePublication?.embeds
  if (!preparedQuestion && body.piiSpans && body.piiSpans.length > 0) {
    const piiEmbed = buildPiiRedactionsEmbed(body.piiSpans, effectiveContent.length)
    botEmbedsJson = mergeSerializedEmbeds(botEmbedsJson, piiEmbed)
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
    const [message, localWakes, piggybackAck] = await Promise.all([
      queries.communityAgentInbox.toAgentMessage(db, created.message, botUserId, undefined, prefetchedChannels),
      created.deduped ? Promise.resolve(undefined) : resolveBotLocalWakes(db, botUserId, created.message.id, options.localMachineId),
      applyPiggybackedAcks(created.message.seq ?? null, created.deduped === true),
    ])
    return botSentResponse(message, { threadId: created.thread.id, deduped: created.deduped, localWakes, piggybackAck })
  }

  let replyToId: string | undefined
  let resolvedReplyMessage: { id: string; authorId?: string | null; type?: string | null } | undefined
  if (body.replyToSeq !== undefined) {
    const replyTarget = hasPrefetchedReplyTarget
      ? prefetchedReplyTarget
      : await withD1Retry(
          () => queries.communityMessage.getMessageByChannelAndSeq(db, scopeTarget, body.replyToSeq!),
          { route: "community/messages:reply-lookup" },
        )
    if (!replyTarget || replyTarget.deletedAt) {
      return NextResponse.json({ error: `reply target #${body.replyToSeq} not found in ${body.channel}` }, { status: 400 })
    }
    replyToId = replyTarget.id
    resolvedReplyMessage = replyTarget
  }

  const extraStatementsForMessage = pagePublication
    ? (messageId: string) => pagePublication.statements(messageId)
    : undefined

  const result = await createCommunityMessage({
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
    ...(!preparedQuestion && botEmbedsJson ? { embeds: botEmbedsJson } : {}),
    ...(extraStatementsForMessage ? { extraStatementsForMessage } : {}),
  })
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
  const [message, localWakes, piggybackAck] = await Promise.all([
    queries.communityAgentInbox.toAgentMessage(db, result.row, botUserId, orderedAttachments, prefetchedChannels),
    result.deduped ? Promise.resolve(undefined) : resolveBotLocalWakes(db, botUserId, result.row.id, options.localMachineId),
    applyPiggybackedAcks(result.row.seq ?? null, result.deduped === true),
  ])
  return botSentResponse(message, { deduped: result.deduped, localWakes, piggybackAck })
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
  if (params.clientNonce?.startsWith("srv:")) {
    return NextResponse.json({ error: "invalid clientNonce" }, { status: 400 })
  }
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
