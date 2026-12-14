import { NextRequest } from "next/server"
import { nanoid } from "nanoid"
import { SendWorkTurnSchema, WS_EVENTS, WORK_LOCAL_MACHINE_HEADER, WORK_THREAD_TITLE_MAX_LENGTH, WORK_TURN_NONCE_PREFIX, buildWorkThreadSystemPromptAppend, type WorkAttachmentRef } from "@alook/shared"
import { queries } from "@alook/shared/db"
import { withAuth } from "@/lib/middleware/auth-policy"
import { humanAuthPolicy } from "@/lib/middleware/auth"
import { writeError, writeJSON } from "@/lib/middleware/helpers"
import { parseJsonBody } from "@/lib/middleware/route-guards"
import { getPrimaryDb } from "@/lib/db"
import { createCommunityMessage, getCommunityMessageReplay } from "@/lib/community/server/message-handler.server"
import { broadcastToUserSafe } from "@/lib/community/server/fanout.server"
import { dispatchWorkCommand } from "@/lib/community/server/work-thread.server"

export const POST = withAuth(humanAuthPolicy, async (req: NextRequest, ctx) => {
  const channelId = ctx.params?.id
  if (!channelId) return writeError("missing thread id", 400)
  const [body, bodyErr] = await parseJsonBody<unknown>(req)
  if (bodyErr) return bodyErr
  const parsed = SendWorkTurnSchema.safeParse(body)
  if (!parsed.success) {
    return writeError(parsed.error.issues[0]?.message ?? "Invalid work turn payload", 400)
  }
  if (!parsed.data.content.trim() && !(parsed.data.attachments?.length)) {
    return writeError("Message content or attachment is required", 400)
  }

  const db = getPrimaryDb(ctx.env.DB)
  let thread = await queries.communityWorkThread.getWorkThreadForOwner(db, ctx.userId, channelId)
  if (!thread) return writeError("work thread not found", 404)
  if (!thread.machineId) return writeError("Work thread has no bound machine", 409)
  let machineId: string = thread.machineId

  const isThreadStarted = (t: NonNullable<typeof thread>) =>
    t.externalSessionId !== null
    || t.lastMessageAt !== null
    || t.activeTurnId !== null
    || t.status === "running"
    || t.status === "waiting_input"
  if (isThreadStarted(thread) && parsed.data.runtime !== undefined && parsed.data.runtime !== thread.runtime) {
    return writeError("Cannot change agent after a thread has started", 400)
  }

  const mode = parsed.data.mode ?? "send"
  let isBusy = (thread.status === "running" || thread.status === "waiting_input") && Boolean(thread.activeTurnId)
  const localMachineHeader = req.headers.get(WORK_LOCAL_MACHINE_HEADER)?.trim() || null

  // Handle mid-turn Queue without claiming a new turn or returning 409.
  if (mode === "queue" && isBusy) {
    const attachmentIds = parsed.data.attachments ?? []
    const fetchedAttachments = await Promise.all(
      attachmentIds.map((attId) => queries.communityAttachment.getOwnedAttachmentById(db, attId, ctx.userId)),
    )
    const resolvedAttachments: WorkAttachmentRef[] = []
    for (const att of fetchedAttachments) {
      if (!att) return writeError("attachment not found", 404)
      resolvedAttachments.push({
        id: att.id,
        filename: att.filename,
        contentType: att.contentType ?? "application/octet-stream",
        size: att.size ?? 0,
      })
    }
    const item = {
      id: nanoid(),
      content: parsed.data.content,
      ...(resolvedAttachments.length > 0 ? { attachments: resolvedAttachments } : {}),
      createdAt: new Date().toISOString(),
    }
    const queued = await queries.communityWorkThread.enqueueWorkPrompt(db, {
      channelId,
      ownerUserId: ctx.userId,
      item,
    })
    if (!queued.ok) {
      if (queued.reason === "not_busy") {
        const refreshed = await queries.communityWorkThread.getWorkThreadForOwner(db, ctx.userId, channelId)
        if (!refreshed) return writeError("work thread not found", 404)
        if (!refreshed.machineId) return writeError("Work thread has no bound machine", 409)
        thread = refreshed
        machineId = refreshed.machineId
        if (isThreadStarted(thread) && parsed.data.runtime !== undefined && parsed.data.runtime !== thread.runtime) {
          return writeError("Cannot change agent after a thread has started", 400)
        }
        isBusy = (thread.status === "running" || thread.status === "waiting_input") && Boolean(thread.activeTurnId)
      } else if (queued.reason === "queue_full") {
        return writeError("Follow-up queue is full (max 8)", 409)
      } else if (queued.reason === "conflict") {
        return writeError("Follow-up queue changed concurrently, please retry", 409)
      } else {
        return writeError("work thread not found", 404)
      }
    } else {
      const summary = queries.communityWorkThread.toWorkThreadSummary(queued.thread)
      await broadcastToUserSafe(ctx.userId, {
        type: WS_EVENTS.WORK_THREAD_UPDATED,
        channelId,
        thread: summary,
      })
      return writeJSON({ mode: "queue", queuedPrompt: item, thread: summary }, 201)
    }
  }

  // Handle mid-turn Steer: never fall through into startWorkTurn when !isBusy.
  if (mode === "steer") {
    const machine = await queries.communityMachine.getMachineByIdForUser(db, ctx.userId, machineId)
    if (!machine) return writeError("machine not found", 404)
    const isVerifiedLocalDispatch = parsed.data.localDispatched === true && localMachineHeader === machine.id
    if (!isBusy || !thread.activeTurnId) {
      if (!isVerifiedLocalDispatch) {
        return writeError("No active turn to steer", 409)
      }
    } else if (!isVerifiedLocalDispatch && machine.status !== "online") {
      return writeError("Target machine is offline", 409)
    }
    const steerId = parsed.data.steerId ?? nanoid()
    const created = await createCommunityMessage({
      db,
      authorId: ctx.userId,
      authorKind: "human",
      target: { kind: "work_thread", channelId },
      body: { content: parsed.data.content, replyToId: parsed.data.replyToId },
      source: "web",
      attachmentIds: parsed.data.attachments,
      clientNonce: parsed.data.clientNonce,
    })
    if (!created.ok) return writeError(created.error, created.status)
    const steerAttachments: WorkAttachmentRef[] = (created.attachments ?? []).map((att) => ({
      id: att.id,
      filename: att.filename,
      contentType: att.contentType ?? "application/octet-stream",
      size: att.size ?? 0,
    }))
    if (!created.deduped && !isVerifiedLocalDispatch && thread.activeTurnId) {
      const dispatched = await dispatchWorkCommand(ctx.env, machine.id, {
        type: "work:steer",
        channelId,
        turnId: thread.activeTurnId,
        steerId,
        prompt: created.row.content,
        ...(steerAttachments.length > 0 ? { attachments: steerAttachments } : {}),
      })
      if (!dispatched.ok || dispatched.data.sent === 0) {
        return writeError("Target machine is offline", 503)
      }
    }
    return writeJSON(
      {
        mode: "steer",
        message: {
          id: created.row.id,
          seq: created.row.seq,
          channelId: created.row.channelId,
          createdAt: created.row.createdAt,
        },
        thread: queries.communityWorkThread.toWorkThreadSummary(thread),
        turnId: thread.activeTurnId ?? parsed.data.turnId ?? null,
        steerId,
        localDispatched: isVerifiedLocalDispatch,
        ...(created.deduped ? { deduped: true } : {}),
      },
      created.deduped ? 200 : 201,
    )
  }

  const effectiveClientNonce =
    parsed.data.clientNonce
    ?? (parsed.data.localDispatched === true && mode === "send" && parsed.data.turnId
      ? `srv:work-local-user:${parsed.data.turnId}`
      : undefined)

  // Check idempotent nonce replay and machine status in parallel BEFORE claiming a turn.
  const [replay, machine, priorTurnReplay] = await Promise.all([
    effectiveClientNonce
      ? getCommunityMessageReplay({
          db,
          authorId: ctx.userId,
          channelId,
          clientNonce: effectiveClientNonce,
        })
      : Promise.resolve(null),
    queries.communityMachine.getMachineByIdForUser(db, ctx.userId, machineId),
    parsed.data.localDispatched && parsed.data.turnId
      ? getCommunityMessageReplay({
          db,
          authorId: ctx.userId,
          channelId,
          clientNonce: `${WORK_TURN_NONCE_PREFIX}${parsed.data.turnId}`,
        })
      : Promise.resolve(null),
  ])
  const isVerifiedLocalDispatch = Boolean(machine) && parsed.data.localDispatched === true && localMachineHeader === machine!.id

  if ((replay && (thread.status !== "failed" || isVerifiedLocalDispatch)) || (isVerifiedLocalDispatch && priorTurnReplay)) {
    return writeJSON({
      message: replay
        ? {
            id: replay.row.id,
            seq: replay.row.seq,
            channelId: replay.row.channelId,
            createdAt: replay.row.createdAt,
          }
        : null,
      thread: queries.communityWorkThread.toWorkThreadSummary(thread),
      turnId: isVerifiedLocalDispatch ? (parsed.data.turnId ?? thread.activeTurnId) : thread.activeTurnId,
      deduped: true,
      localDispatched: isVerifiedLocalDispatch,
    })
  }
  if (isBusy) {
    return writeError("A turn is already running in this work thread", 409)
  }
  if (!machine) return writeError("machine not found", 404)
  if (machine.status !== "online") return writeError("Target machine is offline", 409)

  // Verified local dispatch: persist the user message idempotently BEFORE claiming
  // startWorkTurn so seq(user) < seq(assistant) and a fast work:turn_done(localOrigin)
  // blocks startWorkTurn via NOT EXISTS instead of being overwritten by stale running.
  if (isVerifiedLocalDispatch) {
    const turnId = parsed.data.turnId!
    let msgResult = replay
    if (!msgResult) {
      const created = await createCommunityMessage({
        db,
        authorId: ctx.userId,
        authorKind: "human",
        target: { kind: "work_thread", channelId },
        body: {
          content: parsed.data.content,
          replyToId: parsed.data.replyToId,
        },
        source: "web",
        attachmentIds: parsed.data.attachments,
        clientNonce: effectiveClientNonce,
      })
      if (!created.ok) return writeError(created.error, created.status)
      msgResult = created
    }

    const claimed = await queries.communityWorkThread.startWorkTurn(db, {
      channelId,
      ownerUserId: ctx.userId,
      turnId,
      runtime: parsed.data.runtime,
      model: parsed.data.model,
      effort: parsed.data.effort,
    })
    if (claimed && "rejected" in claimed) {
      return writeError("Cannot change agent after a thread has started", 400)
    }
    if (!claimed) {
      const [completedTurn, refreshed] = await Promise.all([
        getCommunityMessageReplay({
          db,
          authorId: ctx.userId,
          channelId,
          clientNonce: `${WORK_TURN_NONCE_PREFIX}${turnId}`,
        }),
        queries.communityWorkThread.getWorkThreadForOwner(db, ctx.userId, channelId),
      ])
      if (completedTurn || (msgResult.deduped && refreshed?.activeTurnId === turnId)) {
        return writeJSON({
          message: {
            id: msgResult.row.id,
            seq: msgResult.row.seq,
            channelId: msgResult.row.channelId,
            createdAt: msgResult.row.createdAt,
          },
          thread: queries.communityWorkThread.toWorkThreadSummary(refreshed ?? thread),
          turnId,
          deduped: true,
          localDispatched: true,
        })
      }
      return writeError("A turn is already running in this work thread", 409)
    }

    let updated = claimed.thread
    const autoTitle = msgResult.row.content.trim().split(/\r?\n/, 1)[0]?.slice(0, WORK_THREAD_TITLE_MAX_LENGTH)
    if (!updated.title.trim() && autoTitle) {
      try {
        const titled = await queries.communityWorkThread.updateWorkThreadMeta(db, ctx.userId, channelId, { title: autoTitle })
        if (titled.ok) updated = titled.thread
      } catch {
        // Best-effort auto-title must never abort an already-claimed turn.
      }
    }

    await Promise.all([
      broadcastToUserSafe(ctx.userId, {
        type: WS_EVENTS.WORK_THREAD_UPDATED,
        channelId,
        thread: queries.communityWorkThread.toWorkThreadSummary(updated),
      }),
      dispatchWorkCommand(ctx.env, machine.id, {
        type: "work:send",
        channelId,
        turnId,
        cwd: updated.cwd,
        runtime: updated.runtime,
        model: updated.model,
        effort: updated.effort,
        externalSessionId: updated.externalSessionId,
        prompt: msgResult.row.content,
        skipDaemonForward: true,
      }),
    ])
    return writeJSON(
      {
        message: {
          id: msgResult.row.id,
          seq: msgResult.row.seq,
          channelId: msgResult.row.channelId,
          createdAt: msgResult.row.createdAt,
        },
        thread: queries.communityWorkThread.toWorkThreadSummary(updated),
        turnId,
        localDispatched: true,
      },
      201,
    )
  }

  // Atomically claim the turn BEFORE persisting the user message so busy/racing
  // sends never leave orphaned user messages behind.
  const turnId = parsed.data.turnId ?? nanoid()
  const claimed = await queries.communityWorkThread.startWorkTurn(db, {
    channelId,
    ownerUserId: ctx.userId,
    turnId,
    runtime: parsed.data.runtime,
    model: parsed.data.model,
    effort: parsed.data.effort,
  })
  if (claimed && "rejected" in claimed) {
    return writeError("Cannot change agent after a thread has started", 400)
  }
  if (!claimed) return writeError("A turn is already running in this work thread", 409)
  let updated = claimed.thread
  const { previous } = claimed

  const rollbackClaim = async () => {
    await queries.communityWorkThread.failWorkTurn(db, {
      channelId,
      ownerUserId: ctx.userId,
      turnId,
      status: previous.status,
      error: previous.lastError,
      restore: {
        runtime: previous.runtime,
        model: previous.model,
        effort: previous.effort,
        externalSessionId: previous.externalSessionId,
      },
    })
  }

  let msgResult = replay
  if (!msgResult) {
    try {
      const created = await createCommunityMessage({
        db,
        authorId: ctx.userId,
        authorKind: "human",
        target: { kind: "work_thread", channelId },
        body: {
          content: parsed.data.content,
          replyToId: parsed.data.replyToId,
        },
        source: "web",
        attachmentIds: parsed.data.attachments,
        clientNonce: parsed.data.clientNonce,
      })
      if (!created.ok) {
        await rollbackClaim()
        return writeError(created.error, created.status)
      }
      if (created.deduped && (previous.status !== "failed" || isVerifiedLocalDispatch)) {
        await rollbackClaim()
        const refreshed = (await queries.communityWorkThread.getWorkThreadForOwner(db, ctx.userId, channelId)) ?? thread
        return writeJSON({
          message: {
            id: created.row.id,
            seq: created.row.seq,
            channelId: created.row.channelId,
            createdAt: created.row.createdAt,
          },
          thread: queries.communityWorkThread.toWorkThreadSummary(refreshed),
          turnId: refreshed.activeTurnId,
          deduped: true,
          localDispatched: isVerifiedLocalDispatch,
        })
      }
      msgResult = created
    } catch (error) {
      await rollbackClaim()
      throw error
    }
  }

  const autoTitle = msgResult.row.content.trim().split(/\r?\n/, 1)[0]?.slice(0, WORK_THREAD_TITLE_MAX_LENGTH)
  if (!updated.title.trim() && autoTitle) {
    try {
      const titled = await queries.communityWorkThread.updateWorkThreadMeta(db, ctx.userId, channelId, { title: autoTitle })
      if (titled.ok) updated = titled.thread
    } catch {
      // Best-effort auto-title must never abort an already-claimed turn dispatch.
    }
  }

  const attachments: WorkAttachmentRef[] = (msgResult.attachments ?? []).map((att) => ({
    id: att.id,
    filename: att.filename,
    contentType: att.contentType ?? "application/octet-stream",
    size: att.size ?? 0,
  }))

  const [, dispatched] = await Promise.all([
    broadcastToUserSafe(ctx.userId, {
      type: WS_EVENTS.WORK_THREAD_UPDATED,
      channelId,
      thread: queries.communityWorkThread.toWorkThreadSummary(updated),
    }),
    dispatchWorkCommand(ctx.env, machine.id, {
      type: "work:send",
      channelId,
      turnId,
      cwd: updated.cwd,
      runtime: updated.runtime,
      model: updated.model,
      effort: updated.effort,
      externalSessionId: updated.externalSessionId,
      prompt: msgResult.row.content,
      ...(attachments.length > 0 ? { attachments } : {}),
      systemPromptAppend: buildWorkThreadSystemPromptAppend(),
    }),
  ])

  if (!dispatched.ok || dispatched.data.sent === 0) {
    const failed = await queries.communityWorkThread.failWorkTurn(db, {
      channelId,
      ownerUserId: ctx.userId,
      turnId,
      error: dispatched.ok ? "Target machine is offline" : dispatched.error,
    })
    if (failed) {
      await broadcastToUserSafe(ctx.userId, {
        type: WS_EVENTS.WORK_THREAD_UPDATED,
        channelId,
        thread: queries.communityWorkThread.toWorkThreadSummary(failed),
      })
    }
    return writeError(dispatched.ok ? "Target machine is offline" : dispatched.error, dispatched.ok ? 409 : dispatched.status)
  }

  return writeJSON(
    {
      message: {
        id: msgResult.row.id,
        seq: msgResult.row.seq,
        channelId: msgResult.row.channelId,
        createdAt: msgResult.row.createdAt,
      },
      thread: queries.communityWorkThread.toWorkThreadSummary(updated),
      turnId,
      localDispatched: false,
    },
    201,
  )
})
