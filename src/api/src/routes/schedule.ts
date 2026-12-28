import { queries, withD1Retry } from "@alook/shared/db"
import {
  formatAccessDeniedError,
  SCHEDULE_DEFAULT_DURATION_MINUTES,
  SCHEDULE_MAX_EVENTS_PER_OWNER,
  ScheduleCreateRequestSchema,
  ScheduleUpdateRequestSchema,
} from "@alook/shared"
import { evaluateKernelMessageSurfaceAccess } from "../services/permissions"
import { Hono } from "hono"
import { requireCommunityActor } from "../middleware/auth"
import { recordAnalyticsEvent } from "../services/analytics"
import { syncOwnerScheduleAlarm } from "../services/daemon-im-audit"
import { getDb, getPrimaryDb } from "../services/db"
import { withIdempotency } from "../services/idempotency"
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
import type { AppEnv } from "../types"
import { parseJsonBody, parseValidatedJsonBody, requireBotActor, tryGetExecutionCtx } from "./route-helpers"

async function deferOwnerScheduleAlarm(
  c: Parameters<typeof tryGetExecutionCtx>[0] & { env: AppEnv["Bindings"] },
  ownerUserId: string,
  change: Parameters<typeof syncOwnerScheduleAlarm>[2],
): Promise<void> {
  const work = syncOwnerScheduleAlarm(c.env, ownerUserId, change)
  const execCtx = tryGetExecutionCtx(c)
  if (execCtx) execCtx.waitUntil(work)
  else await work
}

async function requireScheduleEventCreator(
  db: ReturnType<typeof getPrimaryDb>,
  ownerUserId: string,
  eventId: string,
  botUserId: string,
  action: "modify" | "delete",
): Promise<
  | {
      ok: true
      current: NonNullable<Awaited<ReturnType<typeof queries.communitySchedule.getScheduleEventById>>>
    }
  | { ok: false; response: Response }
> {
  const canCheckSource =
    typeof (db as { select?: unknown })?.select === "function"
    && typeof queries.communitySchedule.getScheduleEventForBotMutation === "function"
  if (canCheckSource) {
    const found = await withD1Retry(
      () => queries.communitySchedule.getScheduleEventForBotMutation(db, ownerUserId, eventId, botUserId),
      { route: `schedule:verify-${action}` },
    )
    if (!found) {
      return { ok: false, response: Response.json({ error: "schedule event not found" }, { status: 404 }) }
    }
    if (found.event.createdByUserId !== botUserId) {
      return {
        ok: false,
        response: Response.json(
          { error: `only the creator bot can ${action} this schedule event` },
          { status: 403 },
        ),
      }
    }
    const access = evaluateKernelMessageSurfaceAccess(found.sourceAuthRow, botUserId, {
      checkCommunication: true,
      enforcePostingPolicy: false,
    })
    const channelExists = Boolean(found.sourceAuthRow?.ch?.id)
    if (!access.ok && (channelExists || action === "modify")) {
      const error = access.status === 403 ? access.error : "forbidden"
      return { ok: false, response: Response.json({ error }, { status: 403 }) }
    }
    if (
      access.ok
      && access.value.surface === "channel"
      && access.value.writeBlockedReason === "server_read_only"
    ) {
      return {
        ok: false,
        response: Response.json(
          { error: formatAccessDeniedError("server_read_only", "forbidden") },
          { status: 403 },
        ),
      }
    }
    return { ok: true, current: { event: found.event, latestRun: found.latestRun } }
  }
  const current = await withD1Retry(
    () => queries.communitySchedule.getScheduleEventById(db, ownerUserId, eventId),
    { route: `schedule:verify-${action}` },
  )
  if (!current) {
    return { ok: false, response: Response.json({ error: "schedule event not found" }, { status: 404 }) }
  }
  if (current.event.createdByUserId !== botUserId) {
    return {
      ok: false,
      response: Response.json(
        { error: `only the creator bot can ${action} this schedule event` },
        { status: 403 },
      ),
    }
  }
  return { ok: true, current }
}

export const scheduleRoutes = new Hono<AppEnv>()
  .get("/events", requireCommunityActor(), async (c) => {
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

    const callerIsBot = actor.kind === "bot"
    const events = await hydrateScheduleEvents(
      db,
      ownerUserId,
      actor.userId,
      payload.events,
      payload.latestRunByEvent,
      creators,
      { callerIsBot },
    )
    const redactedEventIds = callerIsBot
      ? new Set(
          events
            .filter((ev) => ev.createdBy.id !== actor.userId && !ev.sourceMessage.accessible)
            .map((ev) => ev.id),
        )
      : undefined
    const occurrences = buildScheduleOccurrences(
      payload.events,
      payload.runsByEvent,
      range.fromMs,
      range.toMs,
      redactedEventIds,
    )

    return c.json({ events, occurrences, creators }, 200)
  })
  .post("/events", requireCommunityActor(), async (c) => {
    const gate = requireBotActor(c.get("actor")!)
    if (!gate.ok) return gate.response
    const bot = gate.bot

    return withIdempotency(
      c.req.raw,
      {
        resolveDb: () => getPrimaryDb(c.env.DB),
        userId: bot.userId,
        routeScope: "/api/community/schedule/events",
      },
      async () => {
        const [data, bodyErr] = await parseValidatedJsonBody(
          c.req.raw,
          ScheduleCreateRequestSchema,
          "invalid schedule event payload",
          "invalid JSON body",
        )
        if (bodyErr) return bodyErr

        const scheduleCheck = validateScheduleFields({
          timeZone: data.timeZone,
          startAt: data.startAt,
          durationMinutes: data.durationMinutes ?? SCHEDULE_DEFAULT_DURATION_MINUTES,
          recurrence: data.recurrence ?? null,
        })
        if (!scheduleCheck.ok || scheduleCheck.startAtMs === undefined) {
          return Response.json(
            { error: scheduleCheck.ok ? "invalid startAt" : scheduleCheck.error },
            { status: 400 },
          )
        }

        const refParts = parseFullMessageRef(data.sourceMessageRef)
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
        if (resolvedMessage.writeBlockedReason === "server_read_only") {
          return Response.json(
            {
              error: formatAccessDeniedError(
                resolvedMessage.writeBlockedReason,
                "This channel is read-only",
              ),
            },
            { status: 403 },
          )
        }

        const startedAt = Date.now()
        const created = await withD1Retry(
          () =>
            queries.communitySchedule.createScheduleEvent(db, {
              ownerUserId: bot.ownerUserId,
              createdByUserId: bot.userId,
              title: data.title,
              description: data.description ?? "",
              startAtMs: scheduleCheck.startAtMs!,
              durationMinutes: data.durationMinutes ?? SCHEDULE_DEFAULT_DURATION_MINUTES,
              timeZone: data.timeZone,
              recurrence: scheduleCheck.recurrence ?? null,
              sourceMessageId: resolvedMessage.messageId,
              sourceChannelId: resolvedMessage.channelId,
            }),
          { route: "schedule:create" },
        )

        if (!created.ok) {
          recordAnalyticsEvent(c.env, {
            kind: "operation",
            name: "schedule.create",
            actorId: bot.ownerUserId,
            surface: "schedule",
            target: "schedule_create",
            outcome: "error",
            errorCode: "schedule_limit_reached",
            durationMs: Date.now() - startedAt,
          })
          return Response.json(
            { error: `schedule event limit reached (${SCHEDULE_MAX_EVENTS_PER_OWNER})` },
            { status: 409 },
          )
        }

        await deferOwnerScheduleAlarm(c, bot.ownerUserId, {
          eventId: created.event.id,
          reason: "created",
        })
        recordAnalyticsEvent(c.env, {
          kind: "operation",
          name: "schedule.create",
          actorId: bot.ownerUserId,
          surface: "schedule",
          target: "schedule_create",
          outcome: "ok",
          durationMs: Date.now() - startedAt,
        })

        const [event] = await hydrateScheduleEvents(
          db,
          bot.ownerUserId,
          bot.userId,
          [created.event],
          { [created.event.id]: created.latestRun },
        )

        return Response.json({ event }, { status: 201 })
      },
    )
  })
  .get("/events/:id", requireCommunityActor(), async (c) => {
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

    const [event] = await hydrateScheduleEvents(
      db,
      ownerUserId,
      actor.userId,
      [payload.event],
      { [payload.event.id]: payload.latestRun },
      undefined,
      { callerIsBot: actor.kind === "bot" },
    )
    return c.json({ event }, 200)
  })
  .patch("/events/:id", requireCommunityActor(), async (c) => {
    const gate = requireBotActor(c.get("actor")!)
    if (!gate.ok) return gate.response
    const bot = gate.bot

    const eventId = c.req.param("id")?.trim()
    if (!eventId) return c.json({ error: "missing event id" }, 400)

    const [rawBody, jsonErr] = await parseJsonBody<unknown>(c.req.raw, "invalid JSON body")
    if (jsonErr) return jsonErr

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
    const hasRealDb = typeof (db as { select?: unknown })?.select === "function"
    let prefetchedCurrent:
      | NonNullable<Awaited<ReturnType<typeof queries.communitySchedule.getScheduleEventById>>>
      | undefined
    if (hasRealDb || parsed.data.sourceMessageRef !== undefined) {
      const ownership = await requireScheduleEventCreator(db, ownerUserId, eventId, bot.userId, "modify")
      if (!ownership.ok) return ownership.response
      prefetchedCurrent = ownership.current
    }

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
      if (resolvedMessage.writeBlockedReason === "server_read_only") {
        return Response.json(
          {
            error: formatAccessDeniedError(
              resolvedMessage.writeBlockedReason,
              "This channel is read-only",
            ),
          },
          { status: 403 },
        )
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
          createdByUserId: bot.userId,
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
          ...(prefetchedCurrent ? { prefetched: prefetchedCurrent } : {}),
        }),
      { route: "schedule:update" },
    )

    if (!updated.ok) {
      const status = updated.code === "not_found" ? 404 : updated.code === "forbidden" ? 403 : 409
      return c.json({ error: updated.error }, status)
    }

    await deferOwnerScheduleAlarm(c, ownerUserId, {
      eventId,
      reason: parsed.data.ack === true ? "run_updated" : "updated",
    })

    const [event] = await hydrateScheduleEvents(
      db,
      ownerUserId,
      bot.userId,
      [updated.event],
      { [updated.event.id]: updated.latestRun },
    )
    return c.json({ event }, 200)
  })
  .delete("/events/:id", requireCommunityActor(), async (c) => {
    const gate = requireBotActor(c.get("actor")!)
    if (!gate.ok) return gate.response
    const bot = gate.bot

    const eventId = c.req.param("id")?.trim()
    if (!eventId) return c.json({ error: "missing event id" }, 400)

    const db = getPrimaryDb(c.env.DB)
    const ownerUserId = bot.ownerUserId
    const ownership = await requireScheduleEventCreator(db, ownerUserId, eventId, bot.userId, "delete")
    if (!ownership.ok) return ownership.response
    const deleted = await withD1Retry(
      () => queries.communitySchedule.deleteScheduleEvent(db, ownerUserId, eventId, bot.userId),
      { route: "schedule:delete" },
    )
    if (!deleted) return c.json({ error: "schedule event not found" }, 404)

    await deferOwnerScheduleAlarm(c, ownerUserId, {
      eventId,
      reason: "deleted",
    })

    return new Response(null, { status: 204 })
  })
