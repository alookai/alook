import {
  CommunityAgentSendRequestSchema,
  createLogger,
  formatHandle,
  formatSeq,
  PARTICIPANT_SOURCE,
  WS_EVENTS,
  type CommunityAgentCursor,
  type CommunityCliAckResponse,
} from "@alook/shared"
import { queries, withD1Retry } from "@alook/shared/db"
import { type OwnerMessageAuthInput } from "@alook/shared/owner-auth"
import { preparePagePublication } from "@alook/shared/page-publish"
import { flattenError } from "zod"
import { recordAnalyticsEvent } from "./analytics"
import { applyBotAckCursors, mergeAckCursorResults } from "./bot-inbox-ack"
import { resolveBotSendMentionHint } from "./bot-mention-hint"
import { createMessageWithThread } from "./create-channels"
import { fanOutToUsers } from "./fanout"
import {
  CLIENT_NONCE_CONFLICT_ERROR,
  createCommunityMessage,
  getCommunityMessageReplay,
  type ApiMentionResolution,
} from "./message-create"
import {
  buildLocalWakePrefetch,
  prefetchLocalMachineBotIds,
  scheduleDeferredBroadcast,
} from "./message-dispatcher"
import { appendOwnerMessageAuthEmbed } from "./message-payload"
import {
  prepareBotDecisionCard,
  resolveBotLocalWakes,
  type ApiMessageSendDeps,
  type ApiPreparedBotDecisionCard,
} from "./message-send-bot-helpers"
import {
  resolveMessageTarget,
  type ApiDoorTarget,
  type ApiMessageTargetDescriptor,
} from "./resolve-ref"

const log = createLogger({ service: "api-community-message-send" })

interface BotDeliveryPayload {
  resolved: ApiDoorTarget
  channelRef: string
  text: string
  attachments: string[]
  question?: Parameters<typeof prepareBotDecisionCard>[2]
  page?: { id: string }
  replyToSeq?: number
  seenUpToSeq?: number
  ackCursors?: CommunityAgentCursor[]
  skipAlignment?: boolean
  nonce?: string
  ownerMessageAuth?: OwnerMessageAuthInput
  forwardEmbeds?: string
  forwardExtraStatementsForMessage?: (messageId: string) => unknown[]
  localBotsPromise?: ReturnType<typeof prefetchLocalMachineBotIds>
}

export interface BotSendOptions {
  requireAlignment?: boolean
  ownerUserId?: string
  localMachineId?: string
  verifiedBotBinding?: { machineId: string; isActive: boolean }
  authorKind?: "bot" | "human"
}

function startLocalBotsPrefetch(
  db: ApiMessageSendDeps["db"],
  botUserId: string,
  authorKind: "bot" | "human",
  options: BotSendOptions,
): ReturnType<typeof prefetchLocalMachineBotIds> {
  return prefetchLocalMachineBotIds(db, {
    machineId: options.localMachineId,
    ownerUserId: authorKind === "human" ? botUserId : undefined,
    excludeUserId: botUserId,
    enabled:
      authorKind === "human"
      || Boolean(
        options.verifiedBotBinding?.isActive
          && options.verifiedBotBinding.machineId === options.localMachineId,
      ),
  })
}

export async function handleBotSend(
  deps: ApiMessageSendDeps,
  botUserId: string,
  raw: unknown,
  options: BotSendOptions = {},
): Promise<Response> {
  const { db } = deps
  const authorKind = options.authorKind ?? "bot"
  const parsed = CommunityAgentSendRequestSchema.safeParse(raw)
  if (!parsed.success) {
    return Response.json(
      { error: "invalid payload", details: flattenError(parsed.error) },
      { status: 400 },
    )
  }
  const body = parsed.data
  const localBotsPromise = startLocalBotsPrefetch(db, botUserId, authorKind, options)
  const descriptor: ApiMessageTargetDescriptor = {
    ref: body.channel,
    createDmIfMissing: true,
    createThreadIfMissing: true,
    fanoutDeps: deps,
  }
  const resolved = await resolveMessageTarget(db, botUserId, descriptor, authorKind, "communicate")
  if (!resolved.ok) {
    return Response.json(
      { error: resolved.error, ...(resolved.hint ? { hint: resolved.hint } : {}) },
      { status: resolved.status },
    )
  }
  return executeBotMessageDelivery(
    deps,
    botUserId,
    {
      resolved: resolved.value,
      channelRef: body.channel,
      text: body.content.text,
      attachments: body.attachments,
      question: body.question,
      page: body.page,
      replyToSeq: body.replyToSeq,
      seenUpToSeq: body.seenUpToSeq,
      ackCursors: body.ackCursors,
      skipAlignment: body.skipAlignment,
      nonce: body.nonce,
      ownerMessageAuth: body.ownerMessageAuth,
      localBotsPromise,
    },
    options,
  )
}

export async function sendBotForwardedMessage(
  deps: ApiMessageSendDeps,
  botUserId: string,
  params: {
    resolvedTarget: ApiDoorTarget
    targetRef: string
    content: string
    embeds: string
    attachmentIds?: string[]
    extraStatementsForMessage?: (messageId: string) => unknown[]
    seenUpToSeq?: number
    ackCursors?: CommunityAgentCursor[]
    nonce?: string
  },
  options: Omit<BotSendOptions, "authorKind"> = {},
): Promise<Response> {
  return executeBotMessageDelivery(
    deps,
    botUserId,
    {
      resolved: params.resolvedTarget,
      channelRef: params.targetRef,
      text: params.content,
      attachments: params.attachmentIds ?? [],
      seenUpToSeq: params.seenUpToSeq,
      ackCursors: params.ackCursors,
      nonce: params.nonce,
      forwardEmbeds: params.embeds,
      forwardExtraStatementsForMessage: params.extraStatementsForMessage,
    },
    { ...options, authorKind: "bot" },
  )
}

async function executeBotMessageDelivery(
  deps: ApiMessageSendDeps,
  botUserId: string,
  body: BotDeliveryPayload,
  options: BotSendOptions = {},
): Promise<Response> {
  const { db, env } = deps
  const authorKind = options.authorKind ?? "bot"
  const isRealDb = typeof (db as unknown as { select?: unknown })?.select === "function"
  const localBotsPromise =
    body.localBotsPromise ?? startLocalBotsPrefetch(db, botUserId, authorKind, options)

  const resolved = body.resolved
  const target = resolved.target
  const skipOwnerDmAlignment = Boolean(
    body.skipAlignment
    && authorKind === "bot"
    && options.ownerUserId
    && target.kind === "dm"
    && target.otherUserId === options.ownerUserId,
  )
  const requireAlignment = options.requireAlignment !== false && !skipOwnerDmAlignment
  if (body.nonce?.startsWith("srv:")) {
    return Response.json({ error: "invalid nonce" }, { status: 400 })
  }
  const channelId = target.channelId
  const normalizedBodyChannel = body.channelRef.trim().toLowerCase()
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
      if (
        !skipOwnerDmAlignment
        && !isReplay
        && committedTargetSeq !== null
        && cursor.seq < committedTargetSeq
      ) {
        coveredTargetCursors.push({ channel: cursor.channel, channelId, seq: cursor.seq })
      } else {
        unverifiedTargetCursors.push(cursor)
      }
    }
    const targetApplied: CommunityCliAckResponse | null =
      coveredTargetCursors.length > 0
        ? mergeAckCursorResults({ ok: true, applied: coveredTargetCursors, failed: [] })
        : null
    const cursorsToBump = [...unverifiedTargetCursors, ...otherAckCursors]
    if (cursorsToBump.length === 0) return targetApplied ?? undefined
    try {
      const bumpedResult = await applyBotAckCursors(db, botUserId, cursorsToBump, {
        isolateTransientErrors: true,
        callerKind: authorKind,
      })
      return mergeAckCursorResults(targetApplied, bumpedResult)
    } catch (err) {
      log.warn("bot_send_piggyback_ack_failed", { botUserId, channelId, err: String(err) })
      return targetApplied ?? undefined
    }
  }

  const resolveMentionHint = (args: {
    messageId: string
    content: string
    deduped?: boolean
    skip?: boolean
    authorProfile?: { name: string; discriminator: string }
    mentionResolution?: ApiMentionResolution
  }): string | undefined => {
    if (args.deduped || args.skip || authorKind !== "bot") return undefined
    try {
      const outcome = resolveBotSendMentionHint({
        authorId: botUserId,
        authorHandle: args.authorProfile,
        target,
        canonicalRef: resolved.canonicalRef,
        content: args.content,
        mentionResolution: args.mentionResolution,
      })
      if (!outcome) return undefined
      recordAnalyticsEvent(env, {
        kind: "operation",
        name: "message.mention_hint",
        ...(options.ownerUserId ? { actorId: options.ownerUserId } : {}),
        surface: "bot_send",
        target: target.kind,
        outcome: "ok",
        durationMs: args.mentionResolution?.durationMs ?? 0,
        value: outcome.count,
      })
      return outcome.hint
    } catch (error) {
      log.warn("bot_mention_hint_resolution_failed", {
        messageId: args.messageId,
        channelId: target.channelId,
        error: String(error),
      })
      return undefined
    }
  }

  const botSentResponse = (
    message: unknown,
    extra: {
      deduped?: boolean
      threadId?: string
      localWakes?: unknown
      piggybackAck?: CommunityCliAckResponse
      hint?: string
    },
  ) =>
    Response.json({
      state: "sent",
      message,
      ...(extra.threadId !== undefined ? { threadId: extra.threadId } : {}),
      deduped: extra.deduped,
      ...(extra.localWakes ? { localWakes: extra.localWakes } : {}),
      ...(extra.hint ? { hint: extra.hint } : {}),
      ...(extra.piggybackAck
        ? {
            ackApplied: extra.piggybackAck.applied,
            ...(extra.piggybackAck.failed.length > 0
              ? { ackFailed: extra.piggybackAck.failed }
              : {}),
          }
        : {}),
    })

  const mergeAuthEmbed = (baseEmbeds: string | undefined): string | undefined =>
    appendOwnerMessageAuthEmbed(baseEmbeds, body.ownerMessageAuth)

  let pagePublication:
    | Extract<Awaited<ReturnType<typeof preparePagePublication>>, { ok: true }>
    | undefined
  const createForumOpener = (serverId: string, expectedSeq?: number, skipNoncePrecheck = false) => {
    const mergedEmbeds = mergeAuthEmbed(pagePublication?.embeds)
    return createMessageWithThread(deps, {
      authorId: botUserId,
      authorKind,
      ...(options.ownerUserId ? { authorOwnerUserId: options.ownerUserId } : {}),
      parentChannelId: channelId,
      serverId,
      body: { content: body.text },
      clientNonce: body.nonce,
      ...(skipNoncePrecheck ? { skipNoncePrecheck: true } : {}),
      ...(expectedSeq !== undefined ? { expectedSeq } : {}),
      ...(resolvedChannelAccess?.isPrivate !== undefined
        ? { resolvedChannelIsPrivate: resolvedChannelAccess.isPrivate }
        : {}),
      source: "cli",
      ...(skipOwnerDmAlignment ? { skipAuthorWatermark: true } : {}),
      ...(mergedEmbeds ? { embeds: mergedEmbeds } : {}),
      ...(pagePublication ? { extraStatementsForMessage: pagePublication.statements } : {}),
    })
  }

  const resolvedChannel = resolved.access.channel
  const resolvedChannelAccess =
    resolved.access.surface === "channel" ? resolved.access : undefined
  const prefetchedChannels = resolvedChannel
    ? new Map([
        [
          resolvedChannel.id,
          {
            id: resolvedChannel.id,
            name: resolvedChannel.name,
            type: resolvedChannel.type,
            serverId: resolvedChannel.serverId,
            parentChannelId: resolvedChannel.parentChannelId,
            parentMessageId: resolvedChannel.parentMessageId,
          },
        ],
      ])
    : undefined
  const prefetchedScopeRefs = resolved.canonicalRef
    ? new Map([
        [
          channelId,
          {
            ref: resolved.canonicalRef,
            isThread: target.kind === "thread",
            isDm: target.kind === "dm",
            isForum: target.kind === "forum",
          },
        ],
      ])
    : undefined
  const buildAgentMessageOpts = (
    authorProfile?: { name: string; discriminator: string },
    replyRef?: { key: string; seq: string; sender: string },
  ) => {
    const prefetchedUsers = authorProfile
      ? new Map([[botUserId, { id: botUserId, name: authorProfile.name, discriminator: authorProfile.discriminator }]])
      : undefined
    const prefetchedReplyRefs = replyRef ? new Map([[replyRef.key, { seq: replyRef.seq, sender: replyRef.sender }]]) : undefined
    return prefetchedScopeRefs || prefetchedUsers || prefetchedReplyRefs
      ? { ...(prefetchedScopeRefs ? { prefetchedScopeRefs } : {}), ...(prefetchedUsers ? { prefetchedUsers } : {}), ...(prefetchedReplyRefs ? { prefetchedReplyRefs } : {}) }
      : undefined
  }

  const formatReplayResponse = async (
    replay: NonNullable<Awaited<ReturnType<typeof getCommunityMessageReplay>>>,
  ) => {
    if (!replay.ok) return Response.json({ error: replay.error }, { status: replay.status })
    if (target.kind === "forum") {
      const created = await createForumOpener(target.serverId)
      if (!created.ok) return Response.json({ error: created.error }, { status: created.status })
      const [message, piggybackAck] = await Promise.all([
        queries.communityAgentInbox.toAgentMessage(
          db,
          created.message,
          botUserId,
          undefined,
          prefetchedChannels,
        ),
        applyPiggybackedAcks(created.message.seq ?? null, created.deduped === true),
      ])
      return botSentResponse(message, {
        threadId: created.thread.id,
        deduped: created.deduped,
        piggybackAck,
      })
    }
    const orderedAttachments = replay.attachments.map((a) => ({
      id: a.id,
      filename: a.filename,
      contentType: a.contentType,
      size: a.size,
      ...(a.displayMode ? { displayMode: a.displayMode } : {}),
    }))
    const [message, piggybackAck] = await Promise.all([
      queries.communityAgentInbox.toAgentMessage(
        db,
        replay.row,
        botUserId,
        orderedAttachments,
        prefetchedChannels,
        buildAgentMessageOpts(),
      ),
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
  const canBatchPreflight =
    isRealDb
    && typeof (db as unknown as { $client?: { batch?: unknown } })?.$client?.batch === "function"
    && typeof queries.communityBatchReads?.batchBotSendPreflight === "function"
  let latestSeq: number | undefined
  let seen = 0
  let prefetchedReplyTarget:
    | (NonNullable<Awaited<ReturnType<typeof queries.communityMessage.getMessageByChannelAndSeq>>> & {
        authorName?: string | null
        authorDiscriminator?: string | null
      })
    | null
    | undefined
  let hasPrefetchedReplyTarget = false

  let currentLatestSeq: number | undefined
  let readState: { lastReadSeq: number } | null = null

  if (isRealDb) {
    const shouldPrefetchReply = body.replyToSeq !== undefined && target.kind !== "forum"
    let initialReplay: Awaited<ReturnType<typeof getCommunityMessageReplay>> = null
    let replyTargetRow: typeof prefetchedReplyTarget
    const canReuseKernelPreflight =
      !shouldPrefetchReply
      && body.question === undefined
      && body.page === undefined
      && resolved.prefetchedSeq !== undefined
      && (!requireAlignment || resolved.prefetchedReadSeq !== undefined)

    if (canReuseKernelPreflight) {
      currentLatestSeq = resolved.prefetchedSeq
      readState = resolved.prefetchedReadSeq !== undefined
        ? { lastReadSeq: resolved.prefetchedReadSeq }
        : null
    } else if (canBatchPreflight) {
      const preflight = await withD1Retry(
        () =>
          queries.communityBatchReads.batchBotSendPreflight(db, {
            authorId: botUserId,
            channelId,
            clientNonce: body.nonce,
            requireAlignment,
            replyToSeq: shouldPrefetchReply ? body.replyToSeq : undefined,
          }),
        { route: "community/messages:bot-preflight" },
      )
      currentLatestSeq = preflight.latestSeq
      readState = preflight.readState
      replyTargetRow = preflight.replyTarget
      if (preflight.replayRow) {
        if (preflight.replayRow.channelId !== channelId) {
          initialReplay = { ok: false, status: 409, error: CLIENT_NONCE_CONFLICT_ERROR }
        } else {
          const storedAtts = await queries.communityAttachment.listByMessageIds(db, [preflight.replayRow.id])
          initialReplay = {
            ok: true,
            row: preflight.replayRow,
            attachments: storedAtts.map((a) => ({
              id: a.id,
              filename: a.filename,
              url: "",
              contentType: a.contentType,
              size: a.size,
              width: a.width,
              height: a.height,
            })),
            deduped: true,
          }
        }
      }
    } else {
      initialReplay = await getCommunityMessageReplay({
        db,
        authorId: botUserId,
        channelId,
        clientNonce: body.nonce,
      })
    }
    if (initialReplay) return formatReplayResponse(initialReplay)
    if (shouldPrefetchReply && canBatchPreflight) {
      prefetchedReplyTarget = replyTargetRow
      hasPrefetchedReplyTarget = true
    }
  } else {
    const replay = await replayResponse()
    if (replay) return replay
  }

  const hasDeliverableUnread = (scopeLatestSeq: number) =>
    scopeLatestSeq > seen
      ? withD1Retry(
          () =>
            target.kind === "thread"
              ? queries.communityAgentInbox.hasDeliverableUnreadForAgentScope(
                  db,
                  botUserId,
                  channelId,
                  seen,
                  { ignoreParticipation: true },
                )
              : queries.communityAgentInbox.hasDeliverableUnreadForAgentScope(
                  db,
                  botUserId,
                  channelId,
                  seen,
                ),
          { route: "community/messages:has-unread" },
        )
      : Promise.resolve(false)

  const blockUnalignedResponse = async (scopeLatestSeq: number): Promise<Response> => {
    const replay = await replayResponse()
    if (replay) return replay
    if (target.kind === "thread" && resolved.prefetchedThreadParticipant !== true) {
      const joined = await withD1Retry(
        () =>
          queries.communityThread.addThreadParticipant(db, {
            threadChannelId: channelId,
            userId: botUserId,
            source: PARTICIPANT_SOURCE.ADDED,
            floorMode: "zero",
            initialHasUnread: true,
          }),
        { route: "community/messages:thread-alignment-join" },
      )
      if (joined) {
        const event = {
          type: WS_EVENTS.CHANNEL_MEMBERSHIP_CHANGE,
          relation: "notify",
          present: true,
          serverId: target.serverId,
          channelId,
          userId: botUserId,
        } as const
        const work = queries.communityThread
          .listThreadParticipantUserIds(db, channelId)
          .then((recipients) => fanOutToUsers(deps, [...new Set(recipients)], event))
          .catch((err) =>
            log.warn("bot_thread_auto_join_fanout_failed", { botUserId, channelId, err: String(err) }),
          )
        deps.executionCtx?.waitUntil(work)
      }
    }
    return Response.json({
      state: "blocked",
      reason: "unaligned",
      unreadCount: Math.max(1, scopeLatestSeq - seen),
      latestSeq: scopeLatestSeq,
    })
  }

  if (requireAlignment) {
    if (currentLatestSeq === undefined) {
      ;[currentLatestSeq, readState] = await Promise.all([
        withD1Retry(() => queries.communityAgentInbox.getLatestSeqForScope(db, channelId), {
          route: "community/messages:latest-seq",
        }),
        withD1Retry(
          async () => ({
            lastReadSeq: await queries.communityReadState.getEffectiveWatermarkSeq(db, {
              userId: botUserId,
              ...scopeTarget,
            }),
          }),
          { route: "community/messages:read-state" },
        ),
      ])
    }
    if (currentLatestSeq !== undefined) {
      latestSeq = currentLatestSeq
      seen = Math.max(readState?.lastReadSeq ?? 0, body.seenUpToSeq ?? 0, targetAckSeq)
      if (await hasDeliverableUnread(latestSeq)) {
        return blockUnalignedResponse(latestSeq)
      }
    }
  }

  let preparedQuestion: Extract<ApiPreparedBotDecisionCard, { ok: true }> | null = null
  if (body.question !== undefined) {
    const prepared = await prepareBotDecisionCard(db, target, body.question)
    if (!prepared.ok) {
      return Response.json({ error: prepared.error }, { status: prepared.status })
    }
    preparedQuestion = prepared
  }

  const effectiveContent = preparedQuestion ? preparedQuestion.content : body.text

  if (body.page) {
    const prepared = await preparePagePublication(
      db,
      botUserId,
      body.page.id,
      target.channelId,
      env,
    )
    if (!prepared.ok) {
      return Response.json(
        { error: prepared.error, ...("code" in prepared && prepared.code ? { code: prepared.code } : {}) },
        { status: prepared.status },
      )
    }
    pagePublication = prepared
  }

  const retryOrBlockOnSeqConflict = async <
    T extends { ok: true } | { ok: false; status: number; error: string; code?: string; hint?: string },
  >(
    initial: T,
    retryWithSeq: (expectedSeq: number) => Promise<T>,
    route: string,
  ): Promise<{ kind: "result"; value: T } | { kind: "blocked"; response: Response }> => {
    if (initial.ok || !requireAlignment || initial.status !== 409 || initial.error !== "seq_conflict") {
      return { kind: "result", value: initial }
    }
    const freshLatestSeq = await withD1Retry(
      () => queries.communityAgentInbox.getLatestSeqForScope(db, channelId),
      { route },
    )
    if (await hasDeliverableUnread(freshLatestSeq)) {
      return { kind: "blocked", response: await blockUnalignedResponse(freshLatestSeq) }
    }
    const retried = await retryWithSeq(freshLatestSeq)
    if (!retried.ok && retried.status === 409 && retried.error === "seq_conflict") {
      const blockSeq = await withD1Retry(
        () => queries.communityAgentInbox.getLatestSeqForScope(db, channelId),
        { route },
      )
      return { kind: "blocked", response: await blockUnalignedResponse(blockSeq) }
    }
    return { kind: "result", value: retried }
  }

  if (target.kind === "forum") {
    if (body.replyToSeq !== undefined) {
      return Response.json(
        { error: "forum openers cannot reply to another message" },
        { status: 400 },
      )
    }
    if (body.question !== undefined) {
      return Response.json(
        { error: "forum openers cannot include decision cards; post them inside the forum thread" },
        { status: 400 },
      )
    }
    if (body.ownerMessageAuth && body.attachments.length > 0) {
      return Response.json(
        { error: "forum openers cannot include attachments; attach files inside the forum thread" },
        { status: 400 },
      )
    }
    const attempt = await retryOrBlockOnSeqConflict(
      await createForumOpener(target.serverId, latestSeq, true),
      (nextSeq) => createForumOpener(target.serverId, nextSeq, true),
      "community/messages:forum-fresh-latest-seq",
    )
    if (attempt.kind === "blocked") return attempt.response
    const created = attempt.value
    if (!created.ok) {
      return Response.json(
        {
          error: created.error,
          ...(created.code ? { code: created.code } : {}),
          ...(created.hint ? { hint: created.hint } : {}),
        },
        { status: created.status },
      )
    }
    const forumAgentMsgOpts = buildAgentMessageOpts(
      created.deduped ? undefined : created.authorResourceProfile,
    )
    const [message, localWakes, piggybackAck] = await Promise.all([
      queries.communityAgentInbox.toAgentMessage(
        db,
        created.message,
        botUserId,
        undefined,
        prefetchedChannels,
        forumAgentMsgOpts,
      ),
      created.deduped
        ? Promise.resolve(undefined)
        : resolveBotLocalWakes(
            db,
            botUserId,
            created.message.id,
            options.localMachineId,
            options.verifiedBotBinding,
            authorKind,
          ),
      applyPiggybackedAcks(created.message.seq ?? null, created.deduped === true),
    ])
    const hint = resolveMentionHint({
      messageId: created.message.id,
      content: body.text,
      deduped: created.deduped,
      authorProfile: created.authorResourceProfile,
      mentionResolution: created.mentionResolution,
    })
    return botSentResponse(message, {
      threadId: created.thread.id,
      deduped: created.deduped,
      localWakes,
      piggybackAck,
      hint,
    })
  }

  let replyToId: string | undefined
  let resolvedReplyMessage:
    | { id: string; authorId?: string | null; type?: string | null }
    | undefined
  if (body.replyToSeq !== undefined) {
    const replyTarget = hasPrefetchedReplyTarget
      ? prefetchedReplyTarget
      : await withD1Retry(
          () =>
            queries.communityMessage.getMessageByChannelAndSeq(db, scopeTarget, body.replyToSeq!),
          { route: "community/messages:reply-lookup" },
        )
    if (!replyTarget || replyTarget.deletedAt) {
      return Response.json(
        { error: `reply target #${body.replyToSeq} not found in ${body.channelRef}` },
        { status: 400 },
      )
    }
    replyToId = replyTarget.id
    resolvedReplyMessage = replyTarget
  }

  const extraStatementsForMessage = body.forwardExtraStatementsForMessage
    ?? (pagePublication ? (messageId: string) => pagePublication.statements(messageId) : undefined)

  const sendMessageOnce = (expectedSeq?: number) =>
    createCommunityMessage(deps, {
      authorId: botUserId,
      authorKind,
      ...(options.ownerUserId ? { authorOwnerUserId: options.ownerUserId } : {}),
      target,
      body: { content: effectiveContent, replyToId },
      source: "cli",
      deferBroadcast: true,
      ...(skipOwnerDmAlignment ? { skipAuthorWatermark: true } : {}),
      ...(resolvedChannel ? { resolvedChannel } : {}),
      ...(resolvedChannelAccess?.isPrivate !== undefined
        ? { resolvedChannelIsPrivate: resolvedChannelAccess.isPrivate }
        : {}),
      ...(resolvedChannelAccess?.parentChannel !== undefined
        ? { resolvedParentChannel: resolvedChannelAccess.parentChannel }
        : {}),
      ...(target.kind !== "dm"
        && !(target.kind === "thread" && target.dmOtherUserId)
        && resolved.canonicalRef
        ? { resolvedChannelRef: resolved.canonicalRef }
        : {}),
      ...(resolved.dmPeerIsBot !== undefined
        ? { resolvedDmPeerIsBot: resolved.dmPeerIsBot }
        : {}),
      ...(resolved.prefetchedThreadParticipant
        ? { authorAlreadyThreadParticipant: true }
        : {}),
      ...(expectedSeq !== undefined ? { expectedSeq } : {}),
      attachmentIds: body.attachments.length > 0 ? body.attachments : undefined,
      clientNonce: body.nonce,
      skipNoncePrecheck: true,
      ...(resolvedReplyMessage ? { resolvedReplyMessage } : {}),
      ...(preparedQuestion
        ? {
            type: preparedQuestion.type,
            embeds: mergeAuthEmbed(preparedQuestion.embeds),
            explicitMentionedUserIds: preparedQuestion.explicitMentionedUserIds,
          }
        : {}),
      ...(!preparedQuestion && body.forwardEmbeds
        ? { embeds: mergeAuthEmbed(body.forwardEmbeds), allowEmbedOnly: true }
        : !preparedQuestion && (pagePublication?.embeds || body.ownerMessageAuth)
          ? { embeds: mergeAuthEmbed(pagePublication?.embeds) }
          : {}),
      ...(extraStatementsForMessage ? { extraStatementsForMessage } : {}),
    })

  const sendAttempt = await retryOrBlockOnSeqConflict(
    await sendMessageOnce(latestSeq),
    (nextSeq) => sendMessageOnce(nextSeq),
    "community/messages:fresh-latest-seq",
  )
  if (sendAttempt.kind === "blocked") return sendAttempt.response
  const result = sendAttempt.value
  if (!result.ok) {
    return Response.json(
      {
        error: result.error,
        ...(result.code ? { code: result.code } : {}),
        ...(result.hint ? { hint: result.hint } : {}),
      },
      { status: result.status },
    )
  }

  const orderedAttachments = (result.attachments ?? []).map((a) => ({
    id: a.id,
    filename: a.filename,
    contentType: a.contentType,
    size: a.size,
    ...(a.displayMode ? { displayMode: a.displayMode } : {}),
  }))
  const prefetchedReplyRef =
    replyToId
    && prefetchedReplyTarget
    && prefetchedReplyTarget.id === replyToId
    && !prefetchedReplyTarget.deletedAt
    && prefetchedReplyTarget.seq > 0
    && typeof prefetchedReplyTarget.authorName === "string"
    && typeof prefetchedReplyTarget.authorDiscriminator === "string"
      ? {
          key: `${channelId}\u0000${replyToId}`,
          seq: formatSeq(prefetchedReplyTarget.seq),
          sender: `@${formatHandle(prefetchedReplyTarget.authorName, prefetchedReplyTarget.authorDiscriminator)}`,
        }
      : undefined
  const agentMsgOpts = buildAgentMessageOpts(
    result.deduped ? undefined : result.authorResourceProfile,
    prefetchedReplyRef,
  )
  const prefetchedLocalBots = await localBotsPromise
  const localWakePrefetch = buildLocalWakePrefetch(prefetchedLocalBots, resolvedChannel, {
    message: result.row,
    attentionIds: result.attentionIds,
    dmOtherUserId: target.kind === "dm" ? target.otherUserId : undefined,
    channelRef: target.kind !== "dm" ? resolved.canonicalRef : undefined,
    authorResourceProfile: result.authorResourceProfile,
  })
  const [message, localWakes, piggybackAck] = await Promise.all([
    queries.communityAgentInbox.toAgentMessage(
      db,
      result.row,
      botUserId,
      orderedAttachments,
      prefetchedChannels,
      agentMsgOpts,
    ),
    result.deduped
      ? Promise.resolve(undefined)
      : resolveBotLocalWakes(
          db,
          botUserId,
          result.row.id,
          options.localMachineId,
          options.verifiedBotBinding,
          authorKind,
          localWakePrefetch,
        ),
    applyPiggybackedAcks(result.row.seq ?? null, result.deduped === true),
  ])
  const hint = resolveMentionHint({
    messageId: result.row.id,
    content: effectiveContent,
    deduped: result.deduped,
    skip: Boolean(preparedQuestion),
    authorProfile: result.authorResourceProfile,
    mentionResolution: result.mentionResolution,
  })
  const response = botSentResponse(message, {
    deduped: result.deduped,
    localWakes,
    piggybackAck,
    hint,
  })
  await scheduleDeferredBroadcast(deps.executionCtx, result.row.id, result.broadcast)
  return response
}
