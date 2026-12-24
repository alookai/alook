import {
  createLogger,
  hasWorkTurnEmbed,
  SendWorkTurnSchema,
  WORK_LOCAL_MACHINE_HEADER,
  deriveWorkThreadAutoTitle,
  WORK_TURN_NONCE_PREFIX,
  WS_EVENTS,
  type WorkAttachmentRef,
  type WorkTurnSender,
} from "@alook/shared"
import { queries, type Database } from "@alook/shared/db"
import { Hono, type Context } from "hono"
import { requireHumanAuth } from "../../middleware/auth"
import { getPrimaryDb } from "../../services/db"
import { broadcastToUserSafe } from "../../services/fanout"
import { cleanupOrEnqueueCommunityMedia } from "../../services/media-cleanup"
import { generateApiId } from "../../services/member-dto"
import { createCommunityMessage, getCommunityMessageReplay } from "../../services/message-create"
import {
  broadcastWorkThreadUpdated,
  formatWorkActorHandle,
  toWorkAttachmentRefs,
} from "../../services/message-send-bot-helpers"
import { dispatchWorkCommand } from "../../services/work-thread"
import type { AppEnv } from "../../types"
import { makeDispatchDeps, makeFanoutDeps, parseJsonBody, tryGetExecutionCtx } from "../route-helpers"

const log = createLogger({ service: "api-work-threads-send" })

type ResolvedWorkUserMessage = {
  row: {
    id: string
    seq: number
    channelId: string
    content: string
    createdAt: string
  }
  attachments: Array<{
    id: string
    filename: string
    contentType: string | null
    size: number | null
  }>
  authorResourceProfile?: {
    name?: string | null
    discriminator?: string | null
  }
  deduped?: boolean
}

function isValidRetryCandidateMessage(candidate: {
  type: string
  content: string
  embeds: unknown
  clientNonce: string | null
  deletedAt: string | null
  attachments: readonly unknown[]
}): boolean {
  if (candidate.deletedAt || candidate.type !== "default") return false
  const isWorkTurnMessage =
    Boolean(candidate.clientNonce?.startsWith(WORK_TURN_NONCE_PREFIX))
    || hasWorkTurnEmbed(Array.isArray(candidate.embeds) ? candidate.embeds : undefined)
  if (isWorkTurnMessage) return false
  return Boolean(candidate.content.trim() || candidate.attachments.length > 0)
}

async function clearFailedWorkTurnMessagesAfterRetry(
  c: Context<AppEnv>,
  db: Database,
  fanoutDeps: ReturnType<typeof makeFanoutDeps>,
  params: { channelId: string; userId: string; afterSeq: number; excludeTurnId?: string },
): Promise<string[]> {
  let candidates: Array<{ id: string; seq: number }>
  try {
    candidates = await queries.communityWorkThread.listFailedWorkTurnMessagesAfterSeq(db, {
      channelId: params.channelId,
      afterSeq: params.afterSeq,
      ...(params.excludeTurnId ? { excludeTurnId: params.excludeTurnId } : {}),
    })
  } catch (err) {
    log.warn("work_retry_list_failed_turns_failed", {
      channelId: params.channelId,
      afterSeq: params.afterSeq,
      err: String(err),
    })
    return []
  }

  const clearedMessageIds: string[] = []
  for (const failedMsg of candidates) {
    try {
      const del = await queries.communityMessageDelete.softDeleteMessage(db, {
        messageId: failedMsg.id,
        channelId: params.channelId,
      })
      if (!del.deleted) continue
      clearedMessageIds.push(failedMsg.id)
      await cleanupOrEnqueueCommunityMedia(db, c.env.COMMUNITY_MEDIA, tryGetExecutionCtx(c), {
        keys: del.orphanedR2Keys,
        warning: {
          event: "work_retry_media_cleanup_failed",
          fields: { messageId: failedMsg.id, channelId: params.channelId },
        },
      })
      await broadcastToUserSafe(fanoutDeps, params.userId, {
        type: WS_EVENTS.MESSAGE_DELETE,
        channelId: params.channelId,
        serverId: null,
        messageId: failedMsg.id,
        seq: failedMsg.seq,
        deletedAt: del.deletedAt ?? new Date().toISOString(),
        lastMessageAt: del.lastMessageAt,
        wasPinned: del.wasPinned,
      })
    } catch (err) {
      log.warn("work_retry_clear_failed_turn_error", {
        channelId: params.channelId,
        messageId: failedMsg.id,
        err: String(err),
      })
    }
  }
  return clearedMessageIds
}

export const workThreadsSendRoutes = new Hono<AppEnv>().post(
  "/:id/send",
  requireHumanAuth(),
  async (c) => {
    const { userId } = c.get("humanAuth")!
    const channelId = c.req.param("id")
    if (!channelId) return c.json({ error: "missing thread id" }, 400)
    const [body, bodyErr] = await parseJsonBody<unknown>(c.req.raw)
    if (bodyErr) return bodyErr
    const parsed = SendWorkTurnSchema.safeParse(body)
    if (!parsed.success) {
      return c.json({ error: parsed.error.issues[0]?.message ?? "Invalid work turn payload" }, 400)
    }
    const retryMessageId = parsed.data.retryMessageId
    if (!retryMessageId && !parsed.data.content.trim() && !parsed.data.attachments?.length) {
      return c.json({ error: "Message content or attachment is required" }, 400)
    }

    const db = getPrimaryDb(c.env.DB)
    const fanoutDeps = makeFanoutDeps(c, db)
    const dispatchDeps = makeDispatchDeps(c, db)
    const loadWorkThread = async () => {
      if (
        typeof (db as unknown as { select?: unknown })?.select === "function"
        && typeof queries.communityWorkThread?.getWorkThreadForOwnerWithMachine === "function"
      ) {
        const joined = await queries.communityWorkThread.getWorkThreadForOwnerWithMachine(db, userId, channelId)
        return { thread: joined?.thread ?? null, machine: joined ? joined.machine : undefined }
      }
      return {
        thread: await queries.communityWorkThread.getWorkThreadForOwner(db, userId, channelId),
        machine: undefined as { id: string; status: string } | null | undefined,
      }
    }
    const initialLoad = await loadWorkThread()
    let thread = initialLoad.thread
    let prefetchedMachine = initialLoad.machine
    if (!thread) return c.json({ error: "work thread not found" }, 404)

    const deferWorkBroadcast = (work: () => Promise<unknown>) => {
      const execCtx = tryGetExecutionCtx(c)
      if (execCtx) {
        execCtx.waitUntil(
          Promise.resolve().then(work).catch((err) => {
            log.warn("work_thread_broadcast_failed", { channelId, err: String(err) })
          }),
        )
        return Promise.resolve()
      }
      return work()
    }

    const mode = parsed.data.mode ?? "send"
    const prepareOwnerBotMentionEnrollment = async () => {
      if (retryMessageId || !parsed.data.content.includes("@") || !queries.communityWorkThread?.resolveActiveOwnerBotMentionsForWorkThread) {
        return { explicitMentionedUserIds: [] as string[] }
      }
      const { mentionedBotUserIds } = await queries.communityWorkThread.resolveActiveOwnerBotMentionsForWorkThread(db, {
        ownerUserId: userId,
        content: parsed.data.content,
        authorId: userId,
      })
      if (mentionedBotUserIds.length === 0) return { explicitMentionedUserIds: [] as string[] }
      return {
        explicitMentionedUserIds: mentionedBotUserIds,
        extraStatementsForMessage: () =>
          queries.communityWorkThread.buildEnrollOwnerBotStatements(db, {
            channelId,
            ownerUserId: userId,
            botUserIds: mentionedBotUserIds,
          }),
      }
    }
    const resolveOwnerSenderContext = async (
      prefetchedProfile?: { name?: string | null; discriminator?: string | null },
    ): Promise<{ ownerSender?: WorkTurnSender; ownerHandle?: string }> => {
      const ownerSelf = prefetchedProfile?.name
        ? prefetchedProfile
        : queries.user?.getUserSelf
          ? await queries.user.getUserSelf(db, userId).catch(() => null)
          : null
      const ownerHandle = formatWorkActorHandle(ownerSelf)
      const ownerSender: WorkTurnSender | undefined = ownerHandle
        ? { role: "owner", handle: ownerHandle, ...(ownerSelf?.name ? { displayName: ownerSelf.name } : {}) }
        : undefined
      return { ownerSender, ownerHandle }
    }

    if (!thread.machineId) return c.json({ error: "Work thread has no bound machine" }, 409)
    let machineId: string = thread.machineId

    const isThreadStarted = (t: NonNullable<typeof thread>) =>
      t.externalSessionId !== null
      || t.lastMessageAt !== null
      || t.activeTurnId !== null
      || t.status === "running"
      || t.status === "waiting_input"
    const rejectsRuntimeSwitch = (t: NonNullable<typeof thread>) =>
      isThreadStarted(t) && parsed.data.runtime !== undefined && parsed.data.runtime !== t.runtime
    if (rejectsRuntimeSwitch(thread)) {
      return c.json({ error: "Cannot change agent after a thread has started" }, 400)
    }

    let isBusy =
      (thread.status === "running" || thread.status === "waiting_input")
      && Boolean(thread.activeTurnId)
    const localMachineHeader = c.req.raw.headers.get(WORK_LOCAL_MACHINE_HEADER)?.trim() || null

    if (mode === "queue" && isBusy) {
      const attachmentIds = parsed.data.attachments ?? []
      const ownedRows =
        attachmentIds.length > 0
          ? await queries.communityAttachment.listOwnedAttachmentsByIds(db, attachmentIds, userId)
          : []
      const ownedById = new Map(ownedRows.map((att) => [att.id, att]))
      const resolvedAttachments: WorkAttachmentRef[] = []
      for (const attId of attachmentIds) {
        const att = ownedById.get(attId)
        if (!att) return c.json({ error: "attachment not found" }, 404)
        resolvedAttachments.push({
          id: att.id,
          filename: att.filename,
          contentType: att.contentType ?? "application/octet-stream",
          size: att.size ?? 0,
        })
      }
      const item = {
        id: generateApiId(),
        content: parsed.data.content,
        ...(resolvedAttachments.length > 0 ? { attachments: resolvedAttachments } : {}),
        createdAt: new Date().toISOString(),
      }
      const queued = await queries.communityWorkThread.enqueueWorkPrompt(db, {
        channelId,
        ownerUserId: userId,
        item,
      })
      if (!queued.ok) {
        if (queued.reason === "not_busy") {
          const refreshed = await loadWorkThread()
          if (!refreshed.thread) return c.json({ error: "work thread not found" }, 404)
          if (!refreshed.thread.machineId) {
            return c.json({ error: "Work thread has no bound machine" }, 409)
          }
          thread = refreshed.thread
          machineId = refreshed.thread.machineId
          prefetchedMachine = refreshed.machine
          if (rejectsRuntimeSwitch(thread)) {
            return c.json({ error: "Cannot change agent after a thread has started" }, 400)
          }
          isBusy =
            (thread.status === "running" || thread.status === "waiting_input")
            && Boolean(thread.activeTurnId)
        } else if (queued.reason === "queue_full") {
          return c.json({ error: "Follow-up queue is full (max 8)" }, 409)
        } else if (queued.reason === "conflict") {
          return c.json({ error: "Follow-up queue changed concurrently, please retry" }, 409)
        } else {
          return c.json({ error: "work thread not found" }, 404)
        }
      } else {
        const summary = queries.communityWorkThread.toWorkThreadSummary(queued.thread)
        await broadcastToUserSafe(fanoutDeps, userId, {
          type: WS_EVENTS.WORK_THREAD_UPDATED,
          channelId,
          thread: summary,
        })
        return c.json({ mode: "queue", queuedPrompt: item, thread: summary }, 201)
      }
    }

    const createWorkUserMessage = async (clientNonce: string | undefined) => {
      const mentionEnrollment = await prepareOwnerBotMentionEnrollment()
      return createCommunityMessage(dispatchDeps, {
        authorId: userId,
        authorKind: "human",
        target: { kind: "work_thread", channelId },
        body: { content: parsed.data.content, replyToId: parsed.data.replyToId },
        source: "web",
        attachmentIds: parsed.data.attachments,
        clientNonce,
        ...mentionEnrollment,
      })
    }
    const formatWorkMessage = (row: { id: string; seq: number; channelId: string; createdAt: string }) => ({
      id: row.id,
      seq: row.seq,
      channelId: row.channelId,
      createdAt: row.createdAt,
    })
    const applyBestEffortAutoTitle = async (
      current: NonNullable<typeof thread>,
      content: string,
    ): Promise<NonNullable<typeof thread>> => {
      const autoTitle = deriveWorkThreadAutoTitle(content)
      if (!current.title.trim() && autoTitle) {
        try {
          const titled = await queries.communityWorkThread.updateWorkThreadMeta(
            db,
            userId,
            channelId,
            { title: autoTitle },
          )
          if (titled.ok) return titled.thread
        } catch {
          // Best-effort auto-title must never abort an already-claimed turn.
        }
      }
      return current
    }
    const clearRetryMessages = (afterSeq: number, excludeTurnId?: string | null) =>
      retryMessageId
        ? clearFailedWorkTurnMessagesAfterRetry(c, db, fanoutDeps, {
            channelId,
            userId,
            afterSeq,
            ...(excludeTurnId ? { excludeTurnId } : {}),
          })
        : Promise.resolve([] as string[])
    const buildWorkSendPayload = (
      current: NonNullable<typeof thread>,
      turnId: string,
      prompt: string,
      opts: {
        ownerSender?: WorkTurnSender
        ownerHandle?: string
        attachments?: WorkAttachmentRef[]
        skipDaemonForward?: boolean
      },
    ) => ({
      type: "work:send" as const,
      channelId,
      turnId,
      cwd: current.cwd,
      runtime: current.runtime,
      model: current.model,
      effort: current.effort,
      externalSessionId: current.externalSessionId,
      prompt,
      ...(opts.skipDaemonForward ? { skipDaemonForward: true as const } : {}),
      ...(opts.attachments && opts.attachments.length > 0 ? { attachments: opts.attachments } : {}),
      ...(opts.ownerSender ? { sender: opts.ownerSender } : {}),
      ...(opts.ownerHandle ? { ownerHandle: opts.ownerHandle } : {}),
    })

    if (mode === "steer") {
      const machine =
        prefetchedMachine !== undefined
          ? prefetchedMachine
          : await queries.communityMachine.getMachineByIdForUser(db, userId, machineId)
      if (!machine) return c.json({ error: "machine not found" }, 404)
      const isVerifiedLocalDispatch =
        parsed.data.localDispatched === true && localMachineHeader === machine.id
      if (!isBusy || !thread.activeTurnId) {
        if (!isVerifiedLocalDispatch) {
          return c.json({ error: "No active turn to steer" }, 409)
        }
      } else if (!isVerifiedLocalDispatch && machine.status !== "online") {
        return c.json({ error: "Target machine is offline" }, 409)
      }
      const steerId = parsed.data.steerId ?? generateApiId()
      const created = await createWorkUserMessage(parsed.data.clientNonce)
      if (!created.ok) return c.json({ error: created.error }, created.status)
      const steerAttachments = toWorkAttachmentRefs(created.attachments)
      if (!created.deduped && !isVerifiedLocalDispatch && thread.activeTurnId) {
        const dispatched = await dispatchWorkCommand(c.env, machine.id, {
          type: "work:steer",
          channelId,
          turnId: thread.activeTurnId,
          steerId,
          prompt: created.row.content,
          ...(steerAttachments.length > 0 ? { attachments: steerAttachments } : {}),
        })
        if (!dispatched.ok || dispatched.data.sent === 0) {
          return c.json({ error: "Target machine is offline" }, 503)
        }
      }
      return c.json(
        {
          mode: "steer",
          message: formatWorkMessage(created.row),
          thread: queries.communityWorkThread.toWorkThreadSummary(thread),
          turnId: thread.activeTurnId ?? parsed.data.turnId ?? null,
          steerId,
          localDispatched: isVerifiedLocalDispatch,
          ...(created.deduped ? { deduped: true } : {}),
        },
        created.deduped ? 200 : 201,
      )
    }

    const effectiveClientNonce = retryMessageId
      ? undefined
      : parsed.data.clientNonce
        ?? (parsed.data.localDispatched === true && mode === "send" && parsed.data.turnId
          ? `srv:work-local-user:${parsed.data.turnId}`
          : undefined)

    const [replay, machine, priorTurnReplay, retryCandidate] = await Promise.all([
      effectiveClientNonce
        ? getCommunityMessageReplay({
            db,
            authorId: userId,
            channelId,
            clientNonce: effectiveClientNonce,
          })
        : Promise.resolve(null),
      prefetchedMachine !== undefined
        ? Promise.resolve(prefetchedMachine)
        : queries.communityMachine.getMachineByIdForUser(db, userId, machineId),
      parsed.data.localDispatched && parsed.data.turnId
        ? getCommunityMessageReplay({
            db,
            authorId: userId,
            channelId,
            clientNonce: `${WORK_TURN_NONCE_PREFIX}${parsed.data.turnId}`,
          })
        : Promise.resolve(null),
      retryMessageId
        ? queries.communityWorkThread.getWorkThreadMessageForRetry(db, {
            channelId,
            messageId: retryMessageId,
            authorId: userId,
          })
        : Promise.resolve(null),
    ])
    const isVerifiedLocalDispatch =
      Boolean(machine) && parsed.data.localDispatched === true && localMachineHeader === machine!.id

    if (replay && !replay.ok) return c.json({ error: replay.error }, replay.status)
    if (priorTurnReplay && !priorTurnReplay.ok) return c.json({ error: priorTurnReplay.error }, priorTurnReplay.status)

    if (
      (replay && (thread.status !== "failed" || isVerifiedLocalDispatch))
      || (isVerifiedLocalDispatch && (priorTurnReplay || (Boolean(parsed.data.turnId) && thread.lastSettledTurnId === parsed.data.turnId)))
    ) {
      const replayTurnId = isVerifiedLocalDispatch
        ? (parsed.data.turnId ?? thread.activeTurnId)
        : thread.activeTurnId
      const clearedMessageIds =
        retryCandidate
        && isValidRetryCandidateMessage(retryCandidate)
        && !retryCandidate.hasNewerHumanMessage
          ? await clearRetryMessages(retryCandidate.seq, replayTurnId)
          : []
      const reusedSummary = replay
        ? formatWorkMessage(replay.row)
        : retryCandidate
          ? formatWorkMessage(retryCandidate)
          : null
      return c.json(
        {
          message: reusedSummary,
          thread: queries.communityWorkThread.toWorkThreadSummary(thread),
          turnId: replayTurnId,
          deduped: true,
          localDispatched: isVerifiedLocalDispatch,
          ...(retryMessageId ? { clearedMessageIds } : {}),
        },
        200,
      )
    }

    let retryMsgResult: ResolvedWorkUserMessage | null = null
    if (retryMessageId) {
      if (thread.status !== "failed") {
        return c.json(
          {
            error: isBusy
              ? "A turn is already running in this work thread"
              : "Only failed work turns can be retried",
          },
          409,
        )
      }
      if (!retryCandidate || retryCandidate.deletedAt) {
        return c.json({ error: "Message not found" }, 404)
      }
      if (!isValidRetryCandidateMessage(retryCandidate)) {
        return c.json({ error: "Message cannot be retried" }, 400)
      }
      if (retryCandidate.hasNewerHumanMessage) {
        return c.json({ error: "Only the latest user message can be retried" }, 409)
      }
      retryMsgResult = {
        row: {
          id: retryCandidate.id,
          seq: retryCandidate.seq,
          channelId: retryCandidate.channelId,
          content: retryCandidate.content,
          createdAt: retryCandidate.createdAt,
        },
        attachments: retryCandidate.attachments,
      }
    }

    if (isBusy) {
      return c.json({ error: "A turn is already running in this work thread" }, 409)
    }
    if (!machine) return c.json({ error: "machine not found" }, 404)
    if (machine.status !== "online") return c.json({ error: "Target machine is offline" }, 409)

    if (isVerifiedLocalDispatch) {
      const turnId = parsed.data.turnId!
      let msgResult: ResolvedWorkUserMessage | null = retryMsgResult ?? replay
      if (!msgResult) {
        const created = await createWorkUserMessage(effectiveClientNonce)
        if (!created.ok) return c.json({ error: created.error }, created.status)
        msgResult = created
      }

      const claimed = await queries.communityWorkThread.startWorkTurn(db, {
        channelId,
        ownerUserId: userId,
        turnId,
        runtime: parsed.data.runtime,
        model: parsed.data.model,
        effort: parsed.data.effort,
        ...(retryMessageId ? { requireFailedStatus: true } : {}),
      })
      if (claimed && "rejected" in claimed) {
        return c.json({ error: "Cannot change agent after a thread has started" }, 400)
      }
      if (!claimed) {
        const [completedTurn, refreshed] = await Promise.all([
          getCommunityMessageReplay({
            db,
            authorId: userId,
            channelId,
            clientNonce: `${WORK_TURN_NONCE_PREFIX}${turnId}`,
          }),
          queries.communityWorkThread.getWorkThreadForOwner(db, userId, channelId),
        ])
        if (completedTurn && !completedTurn.ok) return c.json({ error: completedTurn.error }, completedTurn.status)
        if (completedTurn || refreshed?.lastSettledTurnId === turnId || (msgResult.deduped && refreshed?.activeTurnId === turnId)) {
          const clearedMessageIds = await clearRetryMessages(msgResult.row.seq, turnId)
          return c.json(
            {
              message: formatWorkMessage(msgResult.row),
              thread: queries.communityWorkThread.toWorkThreadSummary(refreshed ?? thread),
              turnId,
              deduped: true,
              localDispatched: true,
              ...(retryMessageId ? { clearedMessageIds } : {}),
            },
            200,
          )
        }
        return c.json(
          {
            error: retryMessageId && refreshed?.status !== "running" && refreshed?.status !== "waiting_input"
              ? "Only failed work turns can be retried"
              : "A turn is already running in this work thread",
          },
          409,
        )
      }

      const updated = await applyBestEffortAutoTitle(claimed.thread, msgResult.row.content)
      const { ownerSender, ownerHandle } = await resolveOwnerSenderContext(msgResult.authorResourceProfile)
      await Promise.all([
        deferWorkBroadcast(() =>
          broadcastToUserSafe(fanoutDeps, userId, {
            type: WS_EVENTS.WORK_THREAD_UPDATED,
            channelId,
            thread: queries.communityWorkThread.toWorkThreadSummary(updated),
          }),
        ),
        dispatchWorkCommand(
          c.env,
          machine.id,
          buildWorkSendPayload(updated, turnId, msgResult.row.content, {
            ownerSender,
            ownerHandle,
            skipDaemonForward: true,
          }),
        ),
      ])
      const clearedMessageIds = await clearRetryMessages(msgResult.row.seq, turnId)
      return c.json(
        {
          message: formatWorkMessage(msgResult.row),
          thread: queries.communityWorkThread.toWorkThreadSummary(updated),
          turnId,
          localDispatched: true,
          ...(retryMessageId ? { clearedMessageIds } : {}),
        },
        201,
      )
    }

    const turnId = parsed.data.turnId ?? generateApiId()
    const claimed = await queries.communityWorkThread.startWorkTurn(db, {
      channelId,
      ownerUserId: userId,
      turnId,
      runtime: parsed.data.runtime,
      model: parsed.data.model,
      effort: parsed.data.effort,
      ...(retryMessageId ? { requireFailedStatus: true } : {}),
    })
    if (claimed && "rejected" in claimed) {
      return c.json({ error: "Cannot change agent after a thread has started" }, 400)
    }
    if (!claimed) {
      return c.json(
        {
          error: retryMessageId
            ? "Only failed work turns can be retried"
            : "A turn is already running in this work thread",
        },
        409,
      )
    }
    const { previous } = claimed
    const restorePreviousFields = {
      status: previous.status,
      error: previous.lastError,
      restore: {
        runtime: previous.runtime,
        model: previous.model,
        effort: previous.effort,
        externalSessionId: previous.externalSessionId,
      },
    }

    const rollbackClaim = async () => {
      await queries.communityWorkThread.failWorkTurn(db, {
        channelId,
        ownerUserId: userId,
        turnId,
        ...restorePreviousFields,
      })
    }

    let msgResult: ResolvedWorkUserMessage | null = retryMsgResult ?? replay
    if (!msgResult) {
      try {
        const created = await createWorkUserMessage(parsed.data.clientNonce)
        if (!created.ok) {
          await rollbackClaim()
          return c.json({ error: created.error }, created.status)
        }
        if (created.deduped && (previous.status !== "failed" || isVerifiedLocalDispatch)) {
          await rollbackClaim()
          const refreshed =
            (await queries.communityWorkThread.getWorkThreadForOwner(db, userId, channelId))
            ?? thread
          return c.json(
            {
              message: formatWorkMessage(created.row),
              thread: queries.communityWorkThread.toWorkThreadSummary(refreshed),
              turnId: refreshed.activeTurnId,
              deduped: true,
              localDispatched: isVerifiedLocalDispatch,
            },
            200,
          )
        }
        msgResult = created
      } catch (error) {
        await rollbackClaim()
        throw error
      }
    }

    const updated = await applyBestEffortAutoTitle(claimed.thread, msgResult.row.content)
    const attachments = toWorkAttachmentRefs(msgResult.attachments)
    const { ownerSender, ownerHandle } = await resolveOwnerSenderContext(msgResult.authorResourceProfile)

    const dispatched = await dispatchWorkCommand(
      c.env,
      machine.id,
      buildWorkSendPayload(updated, turnId, msgResult.row.content, {
        attachments,
        ownerSender,
        ownerHandle,
      }),
    )

    if (!dispatched.ok || dispatched.data.sent === 0) {
      const failed = await queries.communityWorkThread.failWorkTurn(db, {
        channelId,
        ownerUserId: userId,
        turnId,
        ...(retryMessageId
          ? restorePreviousFields
          : {
              error: dispatched.ok ? "Target machine is offline" : dispatched.error,
            }),
      })
      if (failed) await broadcastWorkThreadUpdated(fanoutDeps, userId, channelId, failed)
      return Response.json(
        { error: dispatched.ok ? "Target machine is offline" : dispatched.error },
        { status: dispatched.ok ? 409 : dispatched.status },
      )
    }

    await deferWorkBroadcast(() => broadcastWorkThreadUpdated(fanoutDeps, userId, channelId, updated))
    const clearedMessageIds = await clearRetryMessages(msgResult.row.seq, turnId)

    return c.json(
      {
        message: formatWorkMessage(msgResult.row),
        thread: queries.communityWorkThread.toWorkThreadSummary(updated),
        turnId,
        localDispatched: false,
        ...(retryMessageId ? { clearedMessageIds } : {}),
      },
      201,
    )
  },
)
