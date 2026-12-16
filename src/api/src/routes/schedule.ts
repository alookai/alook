import { queries, withD1Retry } from "@alook/shared/db"
import { SCHEDULE_DEFAULT_DURATION_MINUTES, SCHEDULE_MAX_EVENTS_PER_OWNER, ScheduleCreateRequestSchema, ScheduleUpdateRequestSchema } from "@alook/shared"
import { Hono } from "hono"
import { requireCommunityActor } from "../middleware/auth"
import { syncOwnerScheduleAlarm } from "../services/daemon-im-audit"
import { getDb, getPrimaryDb } from "../services/db"
import { withIdempotency } from "../services/idempotency"
import { requireMessageSurfaceAccess } from "../services/permissions"
import { resolveMessageRefForBot } from "../services/resolve-ref"
import {
  buildScheduleOccurrences,
  hydrateScheduleEvents,
  listHouseholdCreators,
  normalizeHandleInput,
  parseFullMessageRef,
  parseScheduleRange,
  scheduleOwnerUserId,
  validateScheduleFields,
} from "../services/schedule"
import { emitWorkThreadSystemEvent } from "../services/work-thread-system-event"
import type { AppEnv } from "../types"
import { makeDispatchDeps, requireBotOrWorkThreadActor } from "./route-helpers"

export const scheduleRoutes = new Hono<AppEnv>()
  .get("/events", requireCommunityActor({ allowWorkThreadMachine: true }), async (c) => {
    const db = getDb(c.env.DB)
    const actor = c.get("actor")!
    const ownerUserId = scheduleOwnerUserId(actor)
    const params = new URL(c.req.raw.url).searchParams

    const range = parseScheduleRange(params.get("from"), params.get("to"))
    if (!range.ok) return c.json({ error: range.error }, 400)

    let creatorId = params.get("creatorId")?.trim() || null
    const creatorHandle = params.get("creatorHandle")?.trim() || null
    let creators: Awaited<ReturnType<typeof listHouseholdCreators>>
    let payload: Awaited<ReturnType<typeof queries.communitySchedule.listOwnerScheduleEvents>>

    if (creatorHandle) {
      creators = await listHouseholdCreators(db, ownerUserId)
      const normalized = normalizeHandleInput(creatorHandle).toLowerCase()
      const matched = creators.find(
        (creator) => normalizeHandleInput(creator.handle).toLowerCase() === normalized,
      )
      if (!matched) {
        return c.json({ events: [], occurrences: [], creators }, 200)
      }
      creatorId = matched.id
      payload = await withD1Retry(
        () =>
          queries.communitySchedule.listOwnerScheduleEvents(db, ownerUserId, {
            creatorId,
            fromMs: range.fromMs,
            toMs: range.toMs,
          }),
        { route: "schedule:list" },
      )
    } else {
      ;[creators, payload] = await Promise.all([
        listHouseholdCreators(db, ownerUserId),
        withD1Retry(
          () =>
            queries.communitySchedule.listOwnerScheduleEvents(db, ownerUserId, {
              creatorId,
              fromMs: range.fromMs,
              toMs: range.toMs,
            }),
          { route: "schedule:list" },
        ),
      ])
    }

    const events = await hydrateScheduleEvents(
      db,
      ownerUserId,
      actor.userId,
      payload.events,
      payload.latestRunByEvent,
      creators,
    )
    const occurrences = buildScheduleOccurrences(
      payload.events,
      payload.runsByEvent,
      range.fromMs,
      range.toMs,
    )

    return c.json({ events, occurrences, creators }, 200)
  })
  .post("/events", requireCommunityActor({ allowWorkThreadMachine: true }), async (c) => {
    const gate = requireBotOrWorkThreadActor(c.get("actor")!)
    if (!gate.ok) return gate.response
    const bot = gate.actor

    return withIdempotency(
      c.req.raw,
      {
        resolveDb: () => getPrimaryDb(c.env.DB),
        userId: bot.userId,
        routeScope: "/api/community/schedule/events",
      },
      async () => {
        let rawBody: unknown
        try {
          rawBody = await c.req.raw.json()
        } catch {
          return Response.json({ error: "invalid JSON body" }, { status: 400 })
        }

        const parsed = ScheduleCreateRequestSchema.safeParse(rawBody)
        if (!parsed.success) {
          return Response.json(
            { error: parsed.error.issues[0]?.message ?? "invalid schedule event payload" },
            { status: 400 },
          )
        }

        const scheduleCheck = validateScheduleFields({
          timeZone: parsed.data.timeZone,
          startAt: parsed.data.startAt,
          durationMinutes: parsed.data.durationMinutes ?? SCHEDULE_DEFAULT_DURATION_MINUTES,
          recurrence: parsed.data.recurrence ?? null,
        })
        if (!scheduleCheck.ok || scheduleCheck.startAtMs === undefined) {
          return Response.json(
            { error: scheduleCheck.ok ? "invalid startAt" : scheduleCheck.error },
            { status: 400 },
          )
        }

        const refParts = parseFullMessageRef(parsed.data.sourceMessageRef)
        if (!refParts) {
          return Response.json(
            {
              error:
                "sourceMessageRef must be a full message ref such as /Server#1234/channel#42 or /.dm/peer#12",
            },
            { status: 400 },
          )
        }

        const db = getPrimaryDb(c.env.DB)
        const resolvedMessage = await resolveMessageRefForBot(
          db,
          bot.userId,
          { channel: refParts.channelRef, seq: refParts.seq },
          { requireSurfaceAccess: true },
        )
        if (!resolvedMessage.ok) {
          return Response.json(
            { error: resolvedMessage.error },
            { status: resolvedMessage.status },
          )
        }

        const created = await withD1Retry(
          () =>
            queries.communitySchedule.createScheduleEvent(db, {
              ownerUserId: bot.ownerUserId,
              createdByUserId: bot.userId,
              title: parsed.data.title,
              description: parsed.data.description ?? "",
              startAtMs: scheduleCheck.startAtMs!,
              durationMinutes: parsed.data.durationMinutes ?? SCHEDULE_DEFAULT_DURATION_MINUTES,
              timeZone: parsed.data.timeZone,
              recurrence: scheduleCheck.recurrence ?? null,
              sourceMessageId: resolvedMessage.messageId,
              sourceChannelId: resolvedMessage.channelId,
            }),
          { route: "schedule:create" },
        )

        if (!created.ok) {
          return Response.json(
            { error: `schedule event limit reached (${SCHEDULE_MAX_EVENTS_PER_OWNER})` },
            { status: 409 },
          )
        }

        await syncOwnerScheduleAlarm(c.env, bot.ownerUserId, {
          eventId: created.event.id,
          reason: "created",
        })

        const creators = await listHouseholdCreators(db, bot.ownerUserId)
        const [event] = await hydrateScheduleEvents(
          db,
          bot.ownerUserId,
          bot.userId,
          [created.event],
          { [created.event.id]: created.latestRun },
          creators,
        )

        if (bot.kind === "work_thread_machine") {
          await emitWorkThreadSystemEvent(
            makeDispatchDeps(c, db),
            bot,
            `Created schedule event "${created.event.title}"`,
          )
        }

        return Response.json({ event }, { status: 201 })
      },
    )
  })
  .get("/events/:id", requireCommunityActor({ allowWorkThreadMachine: true }), async (c) => {
    const eventId = c.req.param("id")?.trim()
    if (!eventId) return c.json({ error: "missing event id" }, 400)

    const db = getDb(c.env.DB)
    const actor = c.get("actor")!
    const ownerUserId = scheduleOwnerUserId(actor)
    const payload = await withD1Retry(
      () => queries.communitySchedule.getScheduleEventById(db, ownerUserId, eventId),
      { route: "schedule:get-one" },
    )
    if (!payload) return c.json({ error: "schedule event not found" }, 404)

    const creators = await listHouseholdCreators(db, ownerUserId)
    const [event] = await hydrateScheduleEvents(
      db,
      ownerUserId,
      actor.userId,
      [payload.event],
      { [payload.event.id]: payload.latestRun },
      creators,
    )
    return c.json({ event }, 200)
  })
  .patch("/events/:id", requireCommunityActor({ allowWorkThreadMachine: true }), async (c) => {
    const gate = requireBotOrWorkThreadActor(c.get("actor")!)
    if (!gate.ok) return gate.response
    const bot = gate.actor

    const eventId = c.req.param("id")?.trim()
    if (!eventId) return c.json({ error: "missing event id" }, 400)

    let rawBody: unknown
    try {
      rawBody = await c.req.raw.json()
    } catch {
      return c.json({ error: "invalid JSON body" }, 400)
    }

    const parsed = ScheduleUpdateRequestSchema.safeParse(rawBody)
    if (!parsed.success) {
      return c.json(
        { error: parsed.error.issues[0]?.message ?? "invalid schedule update payload" },
        400,
      )
    }

    const scheduleCheck = validateScheduleFields({
      timeZone: parsed.data.timeZone,
      startAt: parsed.data.startAt,
      durationMinutes: parsed.data.durationMinutes,
      recurrence: parsed.data.recurrence,
    })
    if (!scheduleCheck.ok) return c.json({ error: scheduleCheck.error }, 400)

    const db = getPrimaryDb(c.env.DB)
    const ownerUserId = bot.ownerUserId

    let sourceMessageId: string | undefined
    let sourceChannelId: string | undefined
    if (parsed.data.sourceMessageRef !== undefined) {
      const refParts = parseFullMessageRef(parsed.data.sourceMessageRef)
      if (!refParts) {
        return c.json(
          {
            error:
              "sourceMessageRef must be a full message ref such as /Server#1234/channel#42 or /.dm/peer#12",
          },
          400,
        )
      }
      const resolvedMessage = await resolveMessageRefForBot(
        db,
        bot.userId,
        { channel: refParts.channelRef, seq: refParts.seq },
        { requireSurfaceAccess: true },
      )
      if (!resolvedMessage.ok) {
        return Response.json(
          { error: resolvedMessage.error },
          { status: resolvedMessage.status },
        )
      }
      const current = await withD1Retry(
        () => queries.communitySchedule.getScheduleEventById(db, ownerUserId, eventId),
        { route: "schedule:verify-event" },
      )
      if (!current) return c.json({ error: "schedule event not found" }, 404)
      if (current.event.createdByUserId !== bot.userId) {
        const creatorAccess = await requireMessageSurfaceAccess(
          db,
          resolvedMessage.channelId,
          current.event.createdByUserId,
        )
        if (!creatorAccess.ok) {
          return c.json({ error: "event creator bot cannot access the target message" }, 403)
        }
      }
      sourceMessageId = resolvedMessage.messageId
      sourceChannelId = resolvedMessage.channelId
    }

    const hasRecurrence = Object.prototype.hasOwnProperty.call(
      rawBody as Record<string, unknown>,
      "recurrence",
    )
    const updated = await withD1Retry(
      () =>
        queries.communitySchedule.updateScheduleEvent(db, ownerUserId, eventId, {
          ...(parsed.data.title !== undefined ? { title: parsed.data.title } : {}),
          ...(parsed.data.description !== undefined
            ? { description: parsed.data.description }
            : {}),
          ...(scheduleCheck.startAtMs !== undefined ? { startAtMs: scheduleCheck.startAtMs } : {}),
          ...(parsed.data.durationMinutes !== undefined
            ? { durationMinutes: parsed.data.durationMinutes }
            : {}),
          ...(parsed.data.timeZone !== undefined ? { timeZone: parsed.data.timeZone } : {}),
          ...(hasRecurrence
            ? { hasRecurrence: true, recurrence: scheduleCheck.recurrence ?? null }
            : {}),
          ...(sourceMessageId !== undefined ? { sourceMessageId, sourceChannelId } : {}),
          ...(parsed.data.ack === true ? { ack: true } : {}),
          ...(parsed.data.ackResult !== undefined ? { ackResult: parsed.data.ackResult } : {}),
        }),
      { route: "schedule:update" },
    )

    if (!updated.ok) {
      return c.json({ error: updated.error }, updated.code === "not_found" ? 404 : 409)
    }

    await syncOwnerScheduleAlarm(c.env, ownerUserId, {
      eventId,
      reason: parsed.data.ack === true ? "run_updated" : "updated",
    })

    const creators = await listHouseholdCreators(db, ownerUserId)
    const [event] = await hydrateScheduleEvents(
      db,
      ownerUserId,
      bot.userId,
      [updated.event],
      { [updated.event.id]: updated.latestRun },
      creators,
    )
    if (bot.kind === "work_thread_machine") {
      await emitWorkThreadSystemEvent(
        makeDispatchDeps(c, db),
        bot,
        `Updated schedule event "${updated.event.title}"`,
      )
    }
    return c.json({ event }, 200)
  })
  .delete("/events/:id", requireCommunityActor({ allowWorkThreadMachine: true }), async (c) => {
    const gate = requireBotOrWorkThreadActor(c.get("actor")!)
    if (!gate.ok) return gate.response
    const bot = gate.actor

    const eventId = c.req.param("id")?.trim()
    if (!eventId) return c.json({ error: "missing event id" }, 400)

    const db = getPrimaryDb(c.env.DB)
    const ownerUserId = bot.ownerUserId
    const deleted = await withD1Retry(
      () => queries.communitySchedule.deleteScheduleEvent(db, ownerUserId, eventId),
      { route: "schedule:delete" },
    )
    if (!deleted) return c.json({ error: "schedule event not found" }, 404)

    await syncOwnerScheduleAlarm(c.env, ownerUserId, {
      eventId,
      reason: "deleted",
    })
    if (bot.kind === "work_thread_machine") {
      await emitWorkThreadSystemEvent(
        makeDispatchDeps(c, db),
        bot,
        `Deleted schedule event ${eventId}`,
      )
    }

    return new Response(null, { status: 204 })
  })
