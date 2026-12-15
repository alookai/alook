import { buildPiiRedactionsEmbed, CommunityAgentSendRequestSchema, createLogger, formatHandle, formatSeq, PARTICIPANT_SOURCE, WS_EVENTS, type CommunityAgentCursor, type CommunityCliAckResponse, type WorkAttachmentRef } from "@alook/shared"
import { queries, withD1Retry } from "@alook/shared/db"
import { flattenError } from "zod"
import { applyBotAckCursors, mergeAckCursorResults } from "./bot-inbox-ack"
import { createMessageWithThread } from "./create-channels"
import { broadcastToUserSafe, fanOutToUsers } from "./fanout"
import { generateApiId } from "./member-dto"
import {
  createCommunityMessage,
  getCommunityMessageReplay,
} from "./message-create"
import {
  mergeSerializedEmbeds,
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
import { dispatchWorkCommand } from "./work-thread"

const log = createLogger({ service: "api-community-message-send" })

export async function handleBotSend(
  deps: ApiMessageSendDeps,
  botUserId: string,
  raw: unknown,
  options: {
    requireAlignment?: boolean
    localMachineId?: string
    verifiedBotBinding?: { machineId: string; isActive: boolean }
  } = {},
): Promise<Response> {
  const { db, env } = deps
  const requireAlignment = options.requireAlignment !== false
  const parsed = CommunityAgentSendRequestSchema.safeParse(raw)
  if (!parsed.success) {
    return Response.json(
      { error: "invalid payload", details: flattenError(parsed.error) },
      { status: 400 },
    )
  }
  const body = parsed.data

  const descriptor: ApiMessageTargetDescriptor = {
    ref: body.channel,
    createDmIfMissing: true,
    createThreadIfMissing: true,
    fanoutDeps: deps,
  }
  const resolved = await resolveMessageTarget(db, botUserId, descriptor, "bot", "communicate")
  if (!resolved.ok) {
    return Response.json(
      { error: resolved.error, ...(resolved.hint ? { hint: resolved.hint } : {}) },
      { status: resolved.status },
    )
  }
  const target = resolved.value.target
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
    const targetApplied: CommunityCliAckResponse | null =
      coveredTargetCursors.length > 0
        ? mergeAckCursorResults({ ok: true, applied: coveredTargetCursors, failed: [] })
        : null
    const cursorsToBump = [...unverifiedTargetCursors, ...otherAckCursors]
    if (cursorsToBump.length === 0) return targetApplied ?? undefined
    try {
      const bumpedResult = await applyBotAckCursors(db, botUserId, cursorsToBump, {
        isolateTransientErrors: true,
      })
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
  let botEmbedsJson: string | undefined
  const createForumOpener = (serverId: string, expectedSeq?: number, skipNoncePrecheck = false) =>
    createMessageWithThread(deps, {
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
  const fanoutThreadAutoJoin = () => {
    const event = {
      type: WS_EVENTS.CHANNEL_MEMBERSHIP_CHANGE,
      relation: "notify",
      present: true,
      serverId: target.kind === "thread" ? target.serverId : null,
      channelId,
      userId: botUserId,
    } as const
    const work = queries.communityThread
      .listThreadParticipantUserIds(db, channelId)
      .then((recipients) => fanOutToUsers(deps, [...new Set(recipients)], event))
      .catch((err) => log.warn("bot_thread_auto_join_fanout_failed", { botUserId, channelId, err: String(err) }))
    deps.executionCtx?.waitUntil(work)
  }

  const formatReplayResponse = async (
    replay: NonNullable<Awaited<ReturnType<typeof getCommunityMessageReplay>>>,
  ) => {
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
  const isRealDb = typeof (db as unknown as { select?: unknown })?.select === "function"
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

    if (canBatchPreflight) {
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
      if (preflight.replayRow && preflight.replayRow.channelId === channelId) {
        const storedAtts = await queries.communityAttachment.listByMessageIds(db, [preflight.replayRow.id])
        initialReplay = {
          ok: true,
          row: preflight.replayRow,
          attachments: storedAtts.map((a) => ({ id: a.id, filename: a.filename, url: "", contentType: a.contentType, size: a.size, width: a.width, height: a.height })),
          deduped: true,
        }
      }
    } else {
      ;[initialReplay, currentLatestSeq, readState, replyTargetRow] = await Promise.all([
        getCommunityMessageReplay({
          db,
          authorId: botUserId,
          channelId,
          clientNonce: body.nonce,
        }),
        requireAlignment
          ? withD1Retry(() => queries.communityAgentInbox.getLatestSeqForScope(db, channelId), {
              route: "community/messages:latest-seq",
            })
          : Promise.resolve(undefined),
        requireAlignment
          ? withD1Retry(
              () => queries.communityReadState.getReadState(db, { userId: botUserId, ...scopeTarget }),
              { route: "community/messages:read-state" },
            )
          : Promise.resolve(null),
        shouldPrefetchReply
          ? withD1Retry(
              () =>
                queries.communityMessage.getMessageByChannelAndSeq(db, scopeTarget, body.replyToSeq!),
              { route: "community/messages:reply-lookup" },
            )
          : Promise.resolve(undefined),
      ])
    }
    if (initialReplay) return formatReplayResponse(initialReplay)
    if (shouldPrefetchReply) {
      prefetchedReplyTarget = replyTargetRow
      hasPrefetchedReplyTarget = true
    }
  } else {
    const replay = await replayResponse()
    if (replay) return replay
  }

  if (target.kind === "thread") {
    const created = await withD1Retry(
      () =>
        queries.communityThread.addThreadParticipant(db, {
          threadChannelId: channelId,
          userId: botUserId,
          source: PARTICIPANT_SOURCE.ADDED,
        }),
      { route: "community/messages:thread-auto-join" },
    )
    if (created) fanoutThreadAutoJoin()
  }

  if (requireAlignment) {
    if (!isRealDb) {
      ;[currentLatestSeq, readState] = await Promise.all([
        withD1Retry(() => queries.communityAgentInbox.getLatestSeqForScope(db, channelId), {
          route: "community/messages:latest-seq",
        }),
        withD1Retry(
          () => queries.communityReadState.getReadState(db, { userId: botUserId, ...scopeTarget }),
          { route: "community/messages:read-state" },
        ),
      ])
    }
    if (currentLatestSeq !== undefined) {
      latestSeq = currentLatestSeq
      seen = Math.max(readState?.lastReadSeq ?? 0, body.seenUpToSeq ?? 0, targetAckSeq)
      const hasUnread =
        latestSeq > seen
          ? await withD1Retry(
              () =>
                queries.communityAgentInbox.hasDeliverableUnreadForAgentScope(
                  db,
                  botUserId,
                  channelId,
                  seen,
                ),
              { route: "community/messages:has-unread" },
            )
          : false
      if (hasUnread) {
        const replay = await replayResponse()
        if (replay) return replay
        return Response.json({
          state: "blocked",
          reason: "unaligned",
          unreadCount: Math.max(0, latestSeq - seen),
          latestSeq,
        })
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
        return Response.json({
          state: "blocked",
          reason: "unaligned",
          unreadCount: Math.max(0, freshLatestSeq - seen),
          latestSeq: freshLatestSeq,
        })
      }
      return Response.json({ error: created.error }, { status: created.status })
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
          ),
      applyPiggybackedAcks(created.message.seq ?? null, created.deduped === true),
    ])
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

  const extraStatementsForMessage = pagePublication
    ? (messageId: string) => pagePublication!.statements(messageId)
    : undefined

  const workMentionedBotUserIds =
    targetWorkThread && effectiveContent.includes("@")
      ? (
          await withD1Retry(
            () =>
              queries.communityWorkThread.enrollAndExtractOwnerBotMentions(db, {
                channelId,
                ownerUserId: targetWorkThread!.ownerUserId,
                content: effectiveContent,
                authorId: botUserId,
              }),
            { route: "community/messages:work-thread-bot-mentions" },
          )
        ).mentionedBotUserIds
      : undefined

  const result = await createCommunityMessage(deps, {
    authorId: botUserId,
    authorKind: "bot",
    target,
    body: { content: effectiveContent, replyToId },
    source: "cli",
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
    ...(latestSeq !== undefined ? { expectedSeq: latestSeq } : {}),
    attachmentIds: body.attachments.length > 0 ? body.attachments : undefined,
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
    ...(!preparedQuestion && botEmbedsJson ? { embeds: botEmbedsJson } : {}),
    ...(extraStatementsForMessage ? { extraStatementsForMessage } : {}),
  })
  if (!result.ok) {
    if (requireAlignment && result.status === 409) {
      const freshLatestSeq = await withD1Retry(
        () => queries.communityAgentInbox.getLatestSeqForScope(db, channelId),
        { route: "community/messages:fresh-latest-seq" },
      )
      return Response.json({
        state: "blocked",
        reason: "unaligned",
        unreadCount: Math.max(0, freshLatestSeq - seen),
        latestSeq: freshLatestSeq,
      })
    }
    return Response.json({ error: result.error }, { status: result.status })
  }

  // Auto-wake idle online Thread Agent (work:send) or steer a currently running turn (work:steer)
  // when a participating bot posts without mentioning another owner bot (bounded by
  // MAX_CONSECUTIVE_BOT_WORK_TURNS = 3 since last human message; waiting_input/offline persists in history).
  const isWaitingInput =
    Boolean(targetWorkThread)
    && targetWorkThread!.status === "waiting_input"
    && Boolean(targetWorkThread!.activeTurnId)
  const isRunning =
    Boolean(targetWorkThread)
    && targetWorkThread!.status === "running"
    && Boolean(targetWorkThread!.activeTurnId)
  if (
    targetWorkThread
    && !result.deduped
    && !isWaitingInput
    && targetWorkThread.machineId
    && (workMentionedBotUserIds?.length ?? 0) === 0
  ) {
    const maxBotHops = queries.communityWorkThread.MAX_CONSECUTIVE_BOT_WORK_TURNS ?? 3
    try {
      const consecutiveBotTurns = await queries.communityWorkThread.countConsecutiveBotWorkTurnsSinceLastHuman(
        db,
        channelId,
      )
      if (consecutiveBotTurns < maxBotHops) {
        const ownerUserId = targetWorkThread.ownerUserId
        const [botUser, ownerUser, machine] = await Promise.all([
          result.authorResourceProfile
            ? Promise.resolve({
                name: result.authorResourceProfile.name,
                discriminator: result.authorResourceProfile.discriminator,
              })
            : queries.user.getUserSelf(db, botUserId),
          queries.user.getUserSelf(db, ownerUserId),
          queries.communityMachine.getMachineByIdForUser(db, ownerUserId, targetWorkThread.machineId),
        ])
        if (machine && machine.status === "online") {
          const botHandle = botUser?.name
            ? formatHandle(botUser.name, botUser.discriminator ?? "0000")
            : botUserId
          const botAttachments: WorkAttachmentRef[] = (result.attachments ?? []).map((att) => ({
            id: att.id,
            filename: att.filename,
            contentType: att.contentType ?? "application/octet-stream",
            size: att.size ?? 0,
          }))
          if (isRunning && targetWorkThread.activeTurnId) {
            const mentionHandle = botHandle.startsWith("@") ? botHandle : `@${botHandle}`
            await dispatchWorkCommand(env, machine.id, {
              type: "work:steer",
              channelId,
              turnId: targetWorkThread.activeTurnId,
              steerId: generateApiId(),
              prompt: `[Bot ${mentionHandle} — NOT the owner]\n${effectiveContent}`,
              ...(botAttachments.length > 0 ? { attachments: botAttachments } : {}),
            })
          } else {
            const turnId = generateApiId()
            const claimed = await queries.communityWorkThread.startWorkTurn(db, {
              channelId,
              ownerUserId,
              turnId,
            })
            if (claimed && "thread" in claimed) {
              const updated = claimed.thread
              const ownerHandle = ownerUser?.name
                ? formatHandle(ownerUser.name, ownerUser.discriminator ?? "0000")
                : undefined
              const [, dispatched] = await Promise.all([
                broadcastToUserSafe(deps, ownerUserId, {
                  type: WS_EVENTS.WORK_THREAD_UPDATED,
                  channelId,
                  thread: queries.communityWorkThread.toWorkThreadSummary(updated),
                }),
                dispatchWorkCommand(env, machine.id, {
                  type: "work:send",
                  channelId,
                  turnId,
                  cwd: updated.cwd,
                  runtime: updated.runtime,
                  model: updated.model,
                  effort: updated.effort,
                  externalSessionId: updated.externalSessionId,
                  prompt: effectiveContent,
                  ...(botAttachments.length > 0 ? { attachments: botAttachments } : {}),
                  sender: {
                    role: "bot",
                    handle: botHandle,
                    ...(botUser?.name ? { displayName: botUser.name } : {}),
                  },
                  ...(ownerHandle ? { ownerHandle } : {}),
                }),
              ])
              if (!dispatched.ok || dispatched.data.sent === 0) {
                const failed = await queries.communityWorkThread.failWorkTurn(db, {
                  channelId,
                  ownerUserId,
                  turnId,
                  error: dispatched.ok ? "Target machine is offline" : dispatched.error,
                })
                if (failed) {
                  await broadcastToUserSafe(deps, ownerUserId, {
                    type: WS_EVENTS.WORK_THREAD_UPDATED,
                    channelId,
                    thread: queries.communityWorkThread.toWorkThreadSummary(failed),
                  })
                }
              }
            }
          }
        }
      }
    } catch (err) {
      log.warn("work_thread_bot_auto_wake_failed", { channelId, botUserId, err: String(err) })
    }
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
        ),
    applyPiggybackedAcks(result.row.seq ?? null, result.deduped === true),
  ])
  return botSentResponse(message, { deduped: result.deduped, localWakes, piggybackAck })
}
