import { CreateWorkThreadSchema, RespondWorkInputSchema, UpdateWorkThreadSchema, WORK_LOCAL_MACHINE_HEADER, WS_EVENTS } from "@alook/shared"
import { queries } from "@alook/shared/db"
import { Hono } from "hono"
import { requireHumanAuth } from "../../middleware/auth"
import { getPrimaryDb } from "../../services/db"
import { broadcastDeliveriesSafe, broadcastToUserSafe, fanOutToUsers } from "../../services/fanout"
import { scheduleCommunityMediaCleanup } from "../../services/media-cleanup"
import {
  dispatchWorkCommand,
  fetchLiveWorkTurn,
  scheduleWorkSessionClose,
} from "../../services/work-thread"
import type { AppEnv } from "../../types"
import { makeFanoutDeps, parseJsonBody, tryGetExecutionCtx } from "../route-helpers"

export const workThreadsRoutes = new Hono<AppEnv>()
  .get("/", requireHumanAuth(), async (c) => {
    const { userId } = c.get("humanAuth")!
    const includeArchived = new URL(c.req.url).searchParams.get("includeArchived") === "1"
    const db = getPrimaryDb(c.env.DB)
    const [projects, threads] = await Promise.all([
      queries.communityWorkThread.listWorkProjectsForOwner(db, userId),
      queries.communityWorkThread.listWorkThreadsForOwner(db, userId, { includeArchived }),
    ])
    return c.json({ projects, threads }, 200)
  })
  .post("/", requireHumanAuth(), async (c) => {
    const { userId } = c.get("humanAuth")!
    const [body, bodyErr] = await parseJsonBody<unknown>(c.req.raw)
    if (bodyErr) return bodyErr
    const parsed = CreateWorkThreadSchema.safeParse(body)
    if (!parsed.success) {
      return c.json({ error: parsed.error.issues[0]?.message ?? "Invalid thread payload" }, 400)
    }
    const db = getPrimaryDb(c.env.DB)
    const projectId: string | null = parsed.data.projectId ?? null
    let machineId: string | null = parsed.data.machineId ?? null
    let cwd: string | null = parsed.data.cwd ?? null
    let gitBranch: string | null = null

    if (projectId) {
      const project = await queries.communityWorkThread.getWorkProjectForOwner(db, userId, projectId)
      if (!project) return c.json({ error: "project not found" }, 404)
      machineId = project.machineId
      cwd = project.cwd
      gitBranch = project.gitBranch
    } else if (machineId) {
      const machine = await queries.communityMachine.getMachineByIdForUser(db, userId, machineId)
      if (!machine) return c.json({ error: "machine not found" }, 404)
    }

    const created = await queries.communityWorkThread.createWorkThread(db, userId, {
      projectId,
      machineId,
      cwd,
      gitBranch,
      title: parsed.data.title,
      runtime: parsed.data.runtime,
      model: parsed.data.model ?? null,
      effort: parsed.data.effort ?? null,
    })
    const summary = queries.communityWorkThread.toWorkThreadSummary(created)
    await broadcastToUserSafe(makeFanoutDeps(c, db), userId, {
      type: WS_EVENTS.WORK_THREAD_UPDATED,
      channelId: summary.channelId,
      thread: summary,
    })
    return c.json({ thread: summary }, 201)
  })
  .patch("/:id", requireHumanAuth(), async (c) => {
    const { userId } = c.get("humanAuth")!
    const channelId = c.req.param("id")
    if (!channelId) return c.json({ error: "missing thread id" }, 400)
    const [body, bodyErr] = await parseJsonBody<unknown>(c.req.raw)
    if (bodyErr) return bodyErr
    const parsed = UpdateWorkThreadSchema.safeParse(body)
    if (!parsed.success) {
      return c.json({ error: parsed.error.issues[0]?.message ?? "Invalid thread update" }, 400)
    }
    const db = getPrimaryDb(c.env.DB)
    const result = await queries.communityWorkThread.updateWorkThreadMeta(
      db,
      userId,
      channelId,
      parsed.data,
    )
    if (!result.ok) {
      if (result.reason === "thread_started") {
        return c.json({ error: "Cannot change agent after a thread has started" }, 400)
      }
      if (result.reason === "turn_active") {
        return c.json({ error: "Cannot change runtime while a turn is active" }, 409)
      }
      return c.json({ error: "work thread not found" }, 404)
    }

    let updated = result.thread
    if (parsed.data.archived === true) {
      const activeTurnId =
        (updated.status === "running" || updated.status === "waiting_input") && updated.activeTurnId
          ? updated.activeTurnId
          : result.previousActiveTurnId
      if (activeTurnId) {
        let closedOnMachine = false
        if (updated.machineId) {
          const dispatched = await dispatchWorkCommand(c.env, updated.machineId, {
            type: "work:session_close",
            channelId,
          })
          closedOnMachine = dispatched.ok && dispatched.data.sent > 0
        }
        if (!closedOnMachine) {
          const failed = await queries.communityWorkThread.failWorkTurn(db, {
            channelId,
            ownerUserId: userId,
            turnId: activeTurnId,
            error: "Thread archived while machine was offline",
          })
          if (failed) updated = failed
        }
      } else {
        scheduleWorkSessionClose(c.env, tryGetExecutionCtx(c), updated.machineId, channelId)
      }
    } else if (result.runtimeChanged) {
      scheduleWorkSessionClose(c.env, tryGetExecutionCtx(c), updated.machineId, channelId)
    }

    const summary = queries.communityWorkThread.toWorkThreadSummary(updated)
    const fanoutDeps = makeFanoutDeps(c, db)
    await broadcastToUserSafe(fanoutDeps, userId, {
      type: WS_EVENTS.WORK_THREAD_UPDATED,
      channelId: summary.channelId,
      thread: summary,
    })
    if (parsed.data.archived !== undefined) {
      await broadcastToUserSafe(fanoutDeps, userId, {
        type: WS_EVENTS.UNREAD_BUMP,
        userId,
        channelId: summary.channelId,
      })
    }
    return c.json({ thread: summary }, 200)
  })
  .delete("/:id", requireHumanAuth(), async (c) => {
    const { userId } = c.get("humanAuth")!
    const channelId = c.req.param("id")
    if (!channelId) return c.json({ error: "missing thread id" }, 400)
    const db = getPrimaryDb(c.env.DB)
    const existing = await queries.communityWorkThread.getWorkThreadForOwner(db, userId, channelId)
    if (!existing) return c.json({ error: "work thread not found" }, 404)
    const participatingUserIds =
      typeof queries.communityChannel?.listChannelMemberUserIds === "function"
        ? await queries.communityChannel.listChannelMemberUserIds(db, channelId).catch(() => [])
        : []
    const result = await queries.communityDeleteMedia.deleteChannelWithMedia(db, {
      channelId,
      serverId: null,
    })
    if (!result.deleted) return c.json({ error: "work thread not found" }, 404)
    const execCtx = tryGetExecutionCtx(c)
    if (result.cleanupKeys?.length && c.env.COMMUNITY_MEDIA) {
      if (execCtx) {
        scheduleCommunityMediaCleanup(c.env.COMMUNITY_MEDIA, execCtx, {
          db,
          keys: result.cleanupKeys,
          warning: {
            event: "work_thread_delete_media_cleanup_failed",
            fields: { channelId },
          },
        })
      } else {
        await queries.reliability
          .enqueuePendingMediaCleanupKeys(db, result.cleanupKeys, {
            lastError: "context_unavailable",
          })
          .catch(() => undefined)
      }
    }
    scheduleWorkSessionClose(c.env, execCtx, existing.machineId, channelId, {
      cleanupScratch: true,
    })
    const fanoutDeps = makeFanoutDeps(c, db)
    const deleteRecipients = [...new Set([userId, ...participatingUserIds])]
    await Promise.allSettled([
      ...(result.readStateRevisions?.length
        ? [
            broadcastDeliveriesSafe(
              fanoutDeps,
              result.readStateRevisions.map((revision) => ({
                userId: revision.userId,
                event: {
                  type: WS_EVENTS.READ_STATE_ADVANCED,
                  revision: revision.revision,
                  inboxChanged: true,
                },
              })),
            ),
          ]
        : []),
      deleteRecipients.length === 1
        ? broadcastToUserSafe(fanoutDeps, deleteRecipients[0]!, {
            type: WS_EVENTS.CHANNEL_DELETE,
            serverId: null,
            channelId,
            parentChannelId: null,
          })
        : fanOutToUsers(fanoutDeps, deleteRecipients, {
            type: WS_EVENTS.CHANNEL_DELETE,
            serverId: null,
            channelId,
            parentChannelId: null,
          }),
      broadcastToUserSafe(fanoutDeps, userId, {
        type: WS_EVENTS.WORK_THREAD_UPDATED,
        channelId,
        thread: null,
        deleted: true,
      }),
      broadcastToUserSafe(fanoutDeps, userId, {
        type: WS_EVENTS.UNREAD_BUMP,
        userId,
        channelId,
      }),
    ])
    return new Response(null, { status: 204 })
  })
  .get("/:id/live", requireHumanAuth(), async (c) => {
    const { userId } = c.get("humanAuth")!
    const channelId = c.req.param("id")
    if (!channelId) return c.json({ error: "missing thread id" }, 400)
    const db = getPrimaryDb(c.env.DB)
    const thread = await queries.communityWorkThread.getWorkThreadForOwner(db, userId, channelId)
    if (!thread) return c.json({ error: "work thread not found" }, 404)
    const live =
      thread.machineId && (thread.status === "running" || thread.status === "waiting_input")
        ? await fetchLiveWorkTurn(c.env, thread.machineId, channelId)
        : null
    return c.json(
      {
        thread: queries.communityWorkThread.toWorkThreadSummary(thread),
        live,
      },
      200,
    )
  })
  .delete("/:id/queue/:queueId", requireHumanAuth(), async (c) => {
    const { userId } = c.get("humanAuth")!
    const channelId = c.req.param("id")
    const queueId = c.req.param("queueId")
    if (!channelId || !queueId) return c.json({ error: "missing parameters" }, 400)
    const db = getPrimaryDb(c.env.DB)
    const updated = await queries.communityWorkThread.dequeueWorkPrompt(db, {
      channelId,
      ownerUserId: userId,
      queueId,
    })
    if (!updated) return c.json({ error: "work thread not found" }, 404)
    const summary = queries.communityWorkThread.toWorkThreadSummary(updated)
    await broadcastToUserSafe(makeFanoutDeps(c, db), userId, {
      type: WS_EVENTS.WORK_THREAD_UPDATED,
      channelId: summary.channelId,
      thread: summary,
    })
    return c.json({ thread: summary }, 200)
  })
  .post("/:id/respond", requireHumanAuth(), async (c) => {
    const { userId } = c.get("humanAuth")!
    const channelId = c.req.param("id")
    if (!channelId) return c.json({ error: "missing thread id" }, 400)
    const [body, bodyErr] = await parseJsonBody<unknown>(c.req.raw)
    if (bodyErr) return bodyErr
    const parsed = RespondWorkInputSchema.safeParse(body)
    if (!parsed.success) {
      return c.json({ error: parsed.error.issues[0]?.message ?? "Invalid response payload" }, 400)
    }
    const db = getPrimaryDb(c.env.DB)
    const thread = await queries.communityWorkThread.getWorkThreadForOwner(db, userId, channelId)
    if (!thread) return c.json({ error: "work thread not found" }, 404)
    if (!thread.machineId) return c.json({ error: "Work thread has no bound machine" }, 409)
    if (!thread.activeTurnId || thread.activeTurnId !== parsed.data.turnId) {
      return c.json({ error: "Turn is no longer active" }, 409)
    }

    const localMachineHeader = c.req.raw.headers.get(WORK_LOCAL_MACHINE_HEADER)?.trim() || null
    const wantsLocalDispatch =
      parsed.data.localDispatched === true && localMachineHeader === thread.machineId
    if (wantsLocalDispatch) {
      const machine = await queries.communityMachine.getMachineByIdForUser(
        db,
        userId,
        thread.machineId,
      )
      if (!machine) return c.json({ error: "machine not found" }, 404)
      if (localMachineHeader === machine.id) {
        const updated = await queries.communityWorkThread.setWorkThreadWaitingInput(db, {
          channelId,
          machineId: machine.id,
          turnId: parsed.data.turnId,
          waiting: false,
        })
        if (!updated) {
          return c.json({ error: "Turn is no longer active" }, 409)
        }
        await dispatchWorkCommand(c.env, machine.id, {
          type: "work:respond",
          channelId,
          turnId: parsed.data.turnId,
          requestId: parsed.data.requestId,
          ...(parsed.data.optionId !== undefined ? { optionId: parsed.data.optionId } : {}),
          ...(parsed.data.text !== undefined ? { text: parsed.data.text } : {}),
          ...(parsed.data.approved !== undefined ? { approved: parsed.data.approved } : {}),
          skipDaemonForward: true,
        })
        const fanoutDeps = makeFanoutDeps(c, db)
        await broadcastToUserSafe(fanoutDeps, userId, {
          type: WS_EVENTS.WORK_THREAD_UPDATED,
          channelId,
          thread: {
            ...queries.communityWorkThread.toWorkThreadSummary(updated),
            pendingInput: null,
            sessionPhase: "running",
          },
        })
        await broadcastToUserSafe(fanoutDeps, userId, {
          type: WS_EVENTS.UNREAD_BUMP,
          userId,
          channelId,
        })
        return c.json({ ok: true, localDispatched: true }, 200)
      }
    }

    const dispatched = await dispatchWorkCommand(c.env, thread.machineId, {
      type: "work:respond",
      channelId,
      turnId: parsed.data.turnId,
      requestId: parsed.data.requestId,
      ...(parsed.data.optionId !== undefined ? { optionId: parsed.data.optionId } : {}),
      ...(parsed.data.text !== undefined ? { text: parsed.data.text } : {}),
      ...(parsed.data.approved !== undefined ? { approved: parsed.data.approved } : {}),
    })
    if (!dispatched.ok || dispatched.data.sent === 0) {
      return c.json({ error: "Target machine is offline" }, 503)
    }
    return c.json({ ok: true, localDispatched: false }, 200)
  })
  .post("/:id/stop", requireHumanAuth(), async (c) => {
    const { userId } = c.get("humanAuth")!
    const channelId = c.req.param("id")
    if (!channelId) return c.json({ error: "missing thread id" }, 400)
    const db = getPrimaryDb(c.env.DB)
    const thread = await queries.communityWorkThread.getWorkThreadForOwner(db, userId, channelId)
    if (!thread) return c.json({ error: "work thread not found" }, 404)
    if (!thread.activeTurnId) {
      return c.json(
        { stopped: false, thread: queries.communityWorkThread.toWorkThreadSummary(thread) },
        200,
      )
    }
    if (!thread.machineId) {
      const failed = await queries.communityWorkThread.failWorkTurn(db, {
        channelId,
        ownerUserId: userId,
        turnId: thread.activeTurnId,
        error: "Stopped",
      })
      if (failed) {
        const fanoutDeps = makeFanoutDeps(c, db)
        await broadcastToUserSafe(fanoutDeps, userId, {
          type: WS_EVENTS.WORK_THREAD_UPDATED,
          channelId,
          thread: queries.communityWorkThread.toWorkThreadSummary(failed),
        })
        if (thread.status === "waiting_input") {
          await broadcastToUserSafe(fanoutDeps, userId, {
            type: WS_EVENTS.UNREAD_BUMP,
            userId,
            channelId,
          })
        }
      }
      return c.json(
        {
          stopped: true,
          thread: failed ? queries.communityWorkThread.toWorkThreadSummary(failed) : null,
        },
        200,
      )
    }

    const dispatched = await dispatchWorkCommand(c.env, thread.machineId, {
      type: "work:stop",
      channelId,
      turnId: thread.activeTurnId,
    })
    if (!dispatched.ok || dispatched.data.sent === 0) {
      const failed = await queries.communityWorkThread.failWorkTurn(db, {
        channelId,
        ownerUserId: userId,
        turnId: thread.activeTurnId,
        error: "Stopped while machine offline",
      })
      if (failed) {
        const fanoutDeps = makeFanoutDeps(c, db)
        await broadcastToUserSafe(fanoutDeps, userId, {
          type: WS_EVENTS.WORK_THREAD_UPDATED,
          channelId,
          thread: queries.communityWorkThread.toWorkThreadSummary(failed),
        })
        if (thread.status === "waiting_input") {
          await broadcastToUserSafe(fanoutDeps, userId, {
            type: WS_EVENTS.UNREAD_BUMP,
            userId,
            channelId,
          })
        }
      }
      return c.json(
        {
          stopped: true,
          thread: failed ? queries.communityWorkThread.toWorkThreadSummary(failed) : null,
        },
        200,
      )
    }
    return c.json(
      { stopped: true, thread: queries.communityWorkThread.toWorkThreadSummary(thread) },
      200,
    )
  })
