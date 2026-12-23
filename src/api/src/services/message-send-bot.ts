import {
  CommunityAgentSendRequestSchema,
  createLogger,
  formatCanonicalMessageRef,
  formatHandle,
  formatSeq,
  PARTICIPANT_SOURCE,
  WS_EVENTS,
  type CommunityAgentCursor,
  type CommunityCliAckResponse,
} from "@alook/shared"
import { queries, withD1Retry } from "@alook/shared/db"
import { flattenError } from "zod"
import type { ApiWorkThreadMachineActor } from "../types"
import { applyBotAckCursors, mergeAckCursorResults } from "./bot-inbox-ack"
import { createMessageWithThread } from "./create-channels"
import { fanOutToUsers } from "./fanout"
import {
  CLIENT_NONCE_CONFLICT_ERROR,
  createCommunityMessage,
  getCommunityMessageReplay,
} from "./message-create"
import {
  buildLocalWakePrefetch,
  prefetchLocalMachineBotIds,
  scheduleDeferredBroadcast,
} from "./message-dispatcher"
import {
  autoWakeWorkThreadForBotMessage,
  prepareBotDecisionCard,
  preparePagePublication,
  resolveBotLocalWakes,
  type ApiMessageSendDeps,
  type ApiPreparedBotDecisionCard,
} from "./message-send-bot-helpers"
import {
  resolveMessageTarget,
  type ApiMessageTargetDescriptor,
} from "./resolve-ref"
import { emitWorkThreadAckReceipt, emitWorkThreadSystemEvent } from "./work-thread-system-event"

const log = createLogger({ service: "api-community-message-send" })

export async function handleBotSend(
  deps: ApiMessageSendDeps,
  botUserId: string,
  raw: unknown,
  options: {
    requireAlignment?: boolean
    ownerUserId?: string
    localMachineId?: string
    verifiedBotBinding?: { machineId: string; isActive: boolean }
    authorKind?: "bot" | "human"
    workThreadActor?: ApiWorkThreadMachineActor
  } = {},
): Promise<Response> {
  const { db, env } = deps
  const authorKind = options.authorKind ?? "bot"
  const workThreadActor = options.workThreadActor
  const parsed = CommunityAgentSendRequestSchema.safeParse(raw)
  if (!parsed.success) {
    return Response.json(
      { error: "invalid payload", details: flattenError(parsed.error) },
      { status: 400 },
    )
  }
  const body = parsed.data

  const isRealDb = typeof (db as unknown as { select?: unknown })?.select === "function"
  const localBotsPromise = prefetchLocalMachineBotIds(db, {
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
  const target = resolved.value.target
  const skipOwnerDmAlignment = Boolean(
    body.skipAlignment
    && authorKind === "bot"
    && options.ownerUserId
    && target.kind === "dm"
    && target.otherUserId === options.ownerUserId,
  )
  const requireAlignment = options.requireAlignment !== false && !skipOwnerDmAlignment
  if (workThreadActor && target.kind === "work_thread") {
    return Response.json(
      {
        error: "cannot send message to a work thread via CLI; reply directly in your thread instead",
        code: "work_thread_send_forbidden",
      },
      { status: 403 },
    )
  }
  let targetWorkThread:
    | Awaited<ReturnType<typeof queries.communityWorkThread.getWorkThreadByChannelId>>
    | null = null
  if (target.kind === "work_thread") {
    targetWorkThread = await withD1Retry(
      () => queries.communityWorkThread.getWorkThreadByChannelId(db, target.channelId),
      { route: "community/messages:work-thread-meta" },
    )
    if (!targetWorkThread) {
      return Response.json({ error: "work thread not found" }, { status: 404 })
    }
  }
  if (body.nonce?.startsWith("srv:")) {
    return Response.json({ error: "invalid nonce" }, { status: 400 })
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

  const piggybackChangedChannelIds = workThreadActor ? new Set<string>() : undefined
  const applyPiggybackedAcks = async (
    committedTargetSeq: number | null,
    isReplay: boolean,
  ): Promise<CommunityCliAckResponse | undefined> => {
    if (requestAckCursors.length === 0) return undefined
    const coveredTargetCursors: CommunityAgentCursor[] = []
    const unverifiedTargetCursors: CommunityAgentCursor[] = []
    for (const cursor of targetAckCursors) {
      if (
        !workThreadActor
        && !skipOwnerDmAlignment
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
        ...(workThreadActor
          ? { syncOwnerReadState: { fanoutDeps: deps, changedChannelIds: piggybackChangedChannelIds } }
          : {}),
      })
      return mergeAckCursorResults(targetApplied, bumpedResult)
    } catch (err) {
      log.warn("bot_send_piggyback_ack_failed", { botUserId, channelId, err: String(err) })
      return targetApplied ?? undefined
    }
  }

  const emitWorkThreadSendReceipts = async (
    channelRef: string,
    seq: number,
    piggybackAck: CommunityCliAckResponse | undefined,
  ) => {
    if (!workThreadActor) return
    const msgRef = formatCanonicalMessageRef(channelRef, seq)
    await emitWorkThreadSystemEvent(deps, workThreadActor, `Sent message to ${msgRef}`)
    if (piggybackAck) {
      await emitWorkThreadAckReceipt(deps, workThreadActor, piggybackAck.applied, piggybackChangedChannelIds)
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
  ) =>
    Response.json({
      state: "sent",
      message,
      ...(extra.threadId !== undefined ? { threadId: extra.threadId } : {}),
      deduped: extra.deduped,
      ...(extra.localWakes ? { localWakes: extra.localWakes } : {}),
      ...(extra.piggybackAck
        ? {
            ackApplied: extra.piggybackAck.applied,
            ...(extra.piggybackAck.failed.length > 0
              ? { ackFailed: extra.piggybackAck.failed }
              : {}),
          }
        : {}),
    })

  let pagePublication:
    | Extract<Awaited<ReturnType<typeof preparePagePublication>>, { ok: true }>
    | undefined
  const createForumOpener = (serverId: string, expectedSeq?: number, skipNoncePrecheck = false) =>
    createMessageWithThread(deps, {
      authorId: botUserId,
      authorKind,
      parentChannelId: channelId,
      serverId,
      body: { content: body.content.text },
      clientNonce: body.nonce,
      ...(skipNoncePrecheck ? { skipNoncePrecheck: true } : {}),
      ...(expectedSeq !== undefined ? { expectedSeq } : {}),
      source: "cli",
      ...(workThreadActor || skipOwnerDmAlignment ? { skipAuthorWatermark: true } : {}),
      ...(pagePublication?.embeds ? { embeds: pagePublication.embeds } : {}),
      ...(pagePublication ? { extraStatementsForMessage: pagePublication.statements } : {}),
    })

  const resolvedChannel = resolved.value.access.channel
  const resolvedChannelAccess =
    resolved.value.access.surface === "channel" ? resolved.value.access : undefined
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
  const prefetchedScopeRefs = resolved.value.canonicalRef
    ? new Map([[channelId, { ref: resolved.value.canonicalRef, isThread: target.kind === "thread", isDm: target.kind === "dm", isForum: target.kind === "forum" }]])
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
      && resolved.value.prefetchedSeq !== undefined
      && (!requireAlignment || resolved.value.prefetchedReadSeq !== undefined)

    if (canReuseKernelPreflight) {
      currentLatestSeq = resolved.value.prefetchedSeq
      readState = resolved.value.prefetchedReadSeq !== undefined
        ? { lastReadSeq: resolved.value.prefetchedReadSeq }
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
    if (target.kind === "thread" && resolved.value.prefetchedThreadParticipant !== true) {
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

  const effectiveContent = preparedQuestion ? preparedQuestion.content : body.content.text

  if (body.page) {
    const prepared = await preparePagePublication(db, botUserId, body.page.id, env)
    if (!prepared.ok) return Response.json({ error: prepared.error }, { status: prepared.status })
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
    if (!created.deduped) {
      await emitWorkThreadSendReceipts(message.channel, created.message.seq, piggybackAck)
    }
    return botSentResponse(message, {
      threadId: created.thread.id,
      deduped: created.deduped,
      localWakes,
      piggybackAck,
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
        { error: `reply target #${body.replyToSeq} not found in ${body.channel}` },
        { status: 400 },
      )
    }
    replyToId = replyTarget.id
    resolvedReplyMessage = replyTarget
  }

  const workMentionedBotUserIds =
    targetWorkThread && effectiveContent.includes("@")
      ? (
          await withD1Retry(
            () =>
              queries.communityWorkThread.resolveActiveOwnerBotMentionsForWorkThread(db, {
                ownerUserId: targetWorkThread!.ownerUserId,
                content: effectiveContent,
                authorId: botUserId,
              }),
            { route: "community/messages:work-thread-bot-mentions" },
          )
        ).mentionedBotUserIds
      : undefined

  const extraStatementsForMessage =
    pagePublication || (targetWorkThread && workMentionedBotUserIds && workMentionedBotUserIds.length > 0)
      ? (messageId: string) => [
          ...(pagePublication ? pagePublication.statements(messageId) : []),
          ...(targetWorkThread && workMentionedBotUserIds && workMentionedBotUserIds.length > 0
            ? queries.communityWorkThread.buildEnrollOwnerBotStatements(db, {
                channelId,
                ownerUserId: targetWorkThread.ownerUserId,
                botUserIds: workMentionedBotUserIds,
              })
            : []),
        ]
      : undefined

  const sendMessageOnce = (expectedSeq?: number) =>
    createCommunityMessage(deps, {
      authorId: botUserId,
      authorKind,
      target,
      body: { content: effectiveContent, replyToId },
      source: "cli",
      deferBroadcast: true,
      ...(workThreadActor || skipOwnerDmAlignment ? { skipAuthorWatermark: true } : {}),
      ...(resolvedChannel ? { resolvedChannel } : {}),
      ...(resolvedChannelAccess?.isPrivate !== undefined
        ? { resolvedChannelIsPrivate: resolvedChannelAccess.isPrivate }
        : {}),
      ...(resolvedChannelAccess?.parentChannel !== undefined
        ? { resolvedParentChannel: resolvedChannelAccess.parentChannel }
        : {}),
      ...(target.kind !== "dm" && resolved.value.canonicalRef
        ? { resolvedChannelRef: resolved.value.canonicalRef }
        : {}),
      ...(resolved.value.dmPeerIsBot !== undefined
        ? { resolvedDmPeerIsBot: resolved.value.dmPeerIsBot }
        : {}),
      ...(resolved.value.prefetchedThreadParticipant
        ? { authorAlreadyThreadParticipant: true }
        : {}),
      ...(expectedSeq !== undefined ? { expectedSeq } : {}),
      attachmentIds: body.attachments.length > 0 ? body.attachments : undefined,
      ...(workThreadActor ? { attachmentUploadScope: "work_thread" as const } : {}),
      clientNonce: body.nonce,
      skipNoncePrecheck: true,
      ...(resolvedReplyMessage ? { resolvedReplyMessage } : {}),
      ...(preparedQuestion
        ? {
            type: preparedQuestion.type,
            embeds: preparedQuestion.embeds,
            explicitMentionedUserIds: preparedQuestion.explicitMentionedUserIds,
          }
        : targetWorkThread
          ? { explicitMentionedUserIds: workMentionedBotUserIds ?? [] }
          : {}),
      ...(!preparedQuestion && pagePublication?.embeds ? { embeds: pagePublication.embeds } : {}),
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

  if (
    authorKind === "bot"
    && targetWorkThread
    && !result.deduped
    && (workMentionedBotUserIds?.length ?? 0) === 0
  ) {
    await autoWakeWorkThreadForBotMessage(deps, {
      channelId,
      messageId: result.row.id,
      botUserId,
      authorResourceProfile: result.authorResourceProfile,
      content: effectiveContent,
      attachments: result.attachments,
    })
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
    channelRef: target.kind !== "dm" ? resolved.value.canonicalRef : undefined,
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
  if (!result.deduped) {
    await emitWorkThreadSendReceipts(message.channel, result.row.seq, piggybackAck)
  }
  const response = botSentResponse(message, { deduped: result.deduped, localWakes, piggybackAck })
  await scheduleDeferredBroadcast(deps.executionCtx, result.row.id, result.broadcast)
  return response
}
