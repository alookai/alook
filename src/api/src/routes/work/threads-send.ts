import { buildWorkThreadSystemPromptAppend, SendWorkTurnSchema, WORK_LOCAL_MACHINE_HEADER, WORK_THREAD_TITLE_MAX_LENGTH, WORK_TURN_NONCE_PREFIX, WS_EVENTS, type WorkAttachmentRef } from "@alook/shared"
import { queries } from "@alook/shared/db"
import { Hono } from "hono"
import { requireHumanAuth } from "../../middleware/auth"
import { getPrimaryDb } from "../../services/db"
import { broadcastToUserSafe } from "../../services/fanout"
import { generateApiId } from "../../services/member-dto"
import { createCommunityMessage, getCommunityMessageReplay } from "../../services/message-create"
import { dispatchWorkCommand } from "../../services/work-thread"
import type { AppEnv } from "../../types"
import { makeDispatchDeps, makeFanoutDeps, parseJsonBody } from "../route-helpers"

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
    if (!parsed.data.content.trim() && !parsed.data.attachments?.length) {
      return c.json({ error: "Message content or attachment is required" }, 400)
    }

    const db = getPrimaryDb(c.env.DB)
    const fanoutDeps = makeFanoutDeps(c, db)
    const dispatchDeps = makeDispatchDeps(c, db)
    let thread = await queries.communityWorkThread.getWorkThreadForOwner(db, userId, channelId)
    if (!thread) return c.json({ error: "work thread not found" }, 404)
    if (!thread.machineId) return c.json({ error: "Work thread has no bound machine" }, 409)
    let machineId: string = thread.machineId

    const isThreadStarted = (t: NonNullable<typeof thread>) =>
      t.externalSessionId !== null
      || t.lastMessageAt !== null
      || t.activeTurnId !== null
      || t.status === "running"
      || t.status === "waiting_input"
    if (
      isThreadStarted(thread)
      && parsed.data.runtime !== undefined
      && parsed.data.runtime !== thread.runtime
    ) {
      return c.json({ error: "Cannot change agent after a thread has started" }, 400)
    }

    const mode = parsed.data.mode ?? "send"
    let isBusy =
      (thread.status === "running" || thread.status === "waiting_input")
      && Boolean(thread.activeTurnId)
    const localMachineHeader = c.req.raw.headers.get(WORK_LOCAL_MACHINE_HEADER)?.trim() || null

    if (mode === "queue" && isBusy) {
      const attachmentIds = parsed.data.attachments ?? []
      const fetchedAttachments = await Promise.all(
        attachmentIds.map((attId) =>
          queries.communityAttachment.getOwnedAttachmentById(db, attId, userId),
        ),
      )
      const resolvedAttachments: WorkAttachmentRef[] = []
      for (const att of fetchedAttachments) {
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
          const refreshed = await queries.communityWorkThread.getWorkThreadForOwner(
            db,
            userId,
            channelId,
          )
          if (!refreshed) return c.json({ error: "work thread not found" }, 404)
          if (!refreshed.machineId) {
            return c.json({ error: "Work thread has no bound machine" }, 409)
          }
          thread = refreshed
          machineId = refreshed.machineId
          if (
            isThreadStarted(thread)
            && parsed.data.runtime !== undefined
            && parsed.data.runtime !== thread.runtime
          ) {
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

    if (mode === "steer") {
      const machine = await queries.communityMachine.getMachineByIdForUser(db, userId, machineId)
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
      const created = await createCommunityMessage(dispatchDeps, {
        authorId: userId,
        authorKind: "human",
        target: { kind: "work_thread", channelId },
        body: { content: parsed.data.content, replyToId: parsed.data.replyToId },
        source: "web",
        attachmentIds: parsed.data.attachments,
        clientNonce: parsed.data.clientNonce,
      })
      if (!created.ok) return c.json({ error: created.error }, created.status)
      const steerAttachments: WorkAttachmentRef[] = (created.attachments ?? []).map((att) => ({
        id: att.id,
        filename: att.filename,
        contentType: att.contentType ?? "application/octet-stream",
        size: att.size ?? 0,
      }))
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

    const [replay, machine, priorTurnReplay] = await Promise.all([
      effectiveClientNonce
        ? getCommunityMessageReplay({
            db,
            authorId: userId,
            channelId,
            clientNonce: effectiveClientNonce,
          })
        : Promise.resolve(null),
      queries.communityMachine.getMachineByIdForUser(db, userId, machineId),
      parsed.data.localDispatched && parsed.data.turnId
        ? getCommunityMessageReplay({
            db,
            authorId: userId,
            channelId,
            clientNonce: `${WORK_TURN_NONCE_PREFIX}${parsed.data.turnId}`,
          })
        : Promise.resolve(null),
    ])
    const isVerifiedLocalDispatch =
      Boolean(machine) && parsed.data.localDispatched === true && localMachineHeader === machine!.id

    if (
      (replay && (thread.status !== "failed" || isVerifiedLocalDispatch))
      || (isVerifiedLocalDispatch && priorTurnReplay)
    ) {
      return c.json(
        {
          message: replay
            ? {
                id: replay.row.id,
                seq: replay.row.seq,
                channelId: replay.row.channelId,
                createdAt: replay.row.createdAt,
              }
            : null,
          thread: queries.communityWorkThread.toWorkThreadSummary(thread),
          turnId: isVerifiedLocalDispatch
            ? (parsed.data.turnId ?? thread.activeTurnId)
            : thread.activeTurnId,
          deduped: true,
          localDispatched: isVerifiedLocalDispatch,
        },
        200,
      )
    }
    if (isBusy) {
      return c.json({ error: "A turn is already running in this work thread" }, 409)
    }
    if (!machine) return c.json({ error: "machine not found" }, 404)
    if (machine.status !== "online") return c.json({ error: "Target machine is offline" }, 409)

    if (isVerifiedLocalDispatch) {
      const turnId = parsed.data.turnId!
      let msgResult = replay
      if (!msgResult) {
        const created = await createCommunityMessage(dispatchDeps, {
          authorId: userId,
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
        if (completedTurn || (msgResult.deduped && refreshed?.activeTurnId === turnId)) {
          return c.json(
            {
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
            },
            200,
          )
        }
        return c.json({ error: "A turn is already running in this work thread" }, 409)
      }

      let updated = claimed.thread
      const autoTitle = msgResult.row.content
        .trim()
        .split(/\r?\n/, 1)[0]
        ?.slice(0, WORK_THREAD_TITLE_MAX_LENGTH)
      if (!updated.title.trim() && autoTitle) {
        try {
          const titled = await queries.communityWorkThread.updateWorkThreadMeta(
            db,
            userId,
            channelId,
            { title: autoTitle },
          )
          if (titled.ok) updated = titled.thread
        } catch {
          // Best-effort auto-title must never abort an already-claimed turn.
        }
      }

      await Promise.all([
        broadcastToUserSafe(fanoutDeps, userId, {
          type: WS_EVENTS.WORK_THREAD_UPDATED,
          channelId,
          thread: queries.communityWorkThread.toWorkThreadSummary(updated),
        }),
        dispatchWorkCommand(c.env, machine.id, {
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
      return c.json(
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

    const turnId = parsed.data.turnId ?? generateApiId()
    const claimed = await queries.communityWorkThread.startWorkTurn(db, {
      channelId,
      ownerUserId: userId,
      turnId,
      runtime: parsed.data.runtime,
      model: parsed.data.model,
      effort: parsed.data.effort,
    })
    if (claimed && "rejected" in claimed) {
      return c.json({ error: "Cannot change agent after a thread has started" }, 400)
    }
    if (!claimed) return c.json({ error: "A turn is already running in this work thread" }, 409)
    let updated = claimed.thread
    const { previous } = claimed

    const rollbackClaim = async () => {
      await queries.communityWorkThread.failWorkTurn(db, {
        channelId,
        ownerUserId: userId,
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
        const created = await createCommunityMessage(dispatchDeps, {
          authorId: userId,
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
          return c.json({ error: created.error }, created.status)
        }
        if (created.deduped && (previous.status !== "failed" || isVerifiedLocalDispatch)) {
          await rollbackClaim()
          const refreshed =
            (await queries.communityWorkThread.getWorkThreadForOwner(db, userId, channelId))
            ?? thread
          return c.json(
            {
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

    const autoTitle = msgResult.row.content
      .trim()
      .split(/\r?\n/, 1)[0]
      ?.slice(0, WORK_THREAD_TITLE_MAX_LENGTH)
    if (!updated.title.trim() && autoTitle) {
      try {
        const titled = await queries.communityWorkThread.updateWorkThreadMeta(
          db,
          userId,
          channelId,
          { title: autoTitle },
        )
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
      broadcastToUserSafe(fanoutDeps, userId, {
        type: WS_EVENTS.WORK_THREAD_UPDATED,
        channelId,
        thread: queries.communityWorkThread.toWorkThreadSummary(updated),
      }),
      dispatchWorkCommand(c.env, machine.id, {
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
        ownerUserId: userId,
        turnId,
        error: dispatched.ok ? "Target machine is offline" : dispatched.error,
      })
      if (failed) {
        await broadcastToUserSafe(fanoutDeps, userId, {
          type: WS_EVENTS.WORK_THREAD_UPDATED,
          channelId,
          thread: queries.communityWorkThread.toWorkThreadSummary(failed),
        })
      }
      return Response.json(
        { error: dispatched.ok ? "Target machine is offline" : dispatched.error },
        { status: dispatched.ok ? 409 : dispatched.status },
      )
    }

    return c.json(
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
  },
)
