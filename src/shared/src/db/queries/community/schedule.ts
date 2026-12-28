import { and, asc, desc, eq, getTableColumns, gt, inArray, isNotNull, lt, lte, sql } from "drizzle-orm"
import type { BatchItem } from "drizzle-orm/batch"
import type { Database } from "../.."
import { runBatch, runBatchDynamic } from "../../batch"
import { chunk } from "../chunk"
import { jsonTextSet } from "../json-set"
import { communityBotPrivateInbox } from "../../community-bot-private-inbox-schema"
import { communityChannel } from "../../community-schema"
import { communityScheduleEvent, communityScheduleRun } from "../../community-schedule-schema"
import { buildChannelIdAuthQuery } from "../../../community/kernel/authorize"
import type { RawAuthChannelRow } from "../../../community/kernel/authorize-eval"
import {
  buildPrivateInboxInsertRow,
  deletePendingPrivateInboxEventsForSource,
  deletePrivateInboxEventsForSource,
  enqueuePrivateInboxEvent,
  type StoredBotPrivateInboxEvent,
} from "./bot-private-inbox"
import {
  advanceNextRunAfterFire,
  computeInitialNextRun,
  normalizeRecurrence,
  SCHEDULE_DEFAULT_DURATION_MINUTES,
  SCHEDULE_MAX_EVENTS_PER_OWNER,
  type ScheduleRecurrence,
  type ScheduleRunStatus,
} from "../../../community/schedule"
import { assertValidScheduleRunTransition, canTransitionScheduleRun } from "../../../community/state-machines"

const RUNS_PER_EVENT_LIMIT = 200

export interface StoredScheduleEvent {
  id: string
  ownerUserId: string
  createdByUserId: string
  title: string
  description: string
  startAtMs: number
  durationMinutes: number
  timeZone: string
  recurrence: ScheduleRecurrence | null
  occurrenceCount: number
  nextRunAtMs: number | null
  sourceMessageId: string
  sourceChannelId: string
  version: number
  createdAtMs: number
  updatedAtMs: number
}

export interface StoredScheduleRun {
  id: string
  ownerUserId: string
  eventId: string
  eventVersion: number
  botUserId: string
  scheduledAtMs: number
  sourceMessageId: string
  sourceChannelId: string
  titleSnapshot: string
  descriptionSnapshot: string
  status: ScheduleRunStatus
  lastError: string | null
  ackedAtMs: number | null
  ackResult: string | null
  createdAtMs: number
  updatedAtMs: number
}

function mapEventRow(row: typeof communityScheduleEvent.$inferSelect): StoredScheduleEvent {
  let recurrence: ScheduleRecurrence | null = null
  if (row.recurrenceJson) {
    try {
      recurrence = normalizeRecurrence(JSON.parse(row.recurrenceJson) as ScheduleRecurrence)
    } catch {
      recurrence = null
    }
  }
  return {
    id: row.id,
    ownerUserId: row.ownerUserId,
    createdByUserId: row.createdByUserId,
    title: row.title,
    description: row.description,
    startAtMs: row.startAtMs,
    durationMinutes: row.durationMinutes,
    timeZone: row.timeZone,
    recurrence,
    occurrenceCount: row.occurrenceCount,
    nextRunAtMs: row.nextRunAtMs,
    sourceMessageId: row.sourceMessageId,
    sourceChannelId: row.sourceChannelId,
    version: row.version,
    createdAtMs: row.createdAtMs,
    updatedAtMs: row.updatedAtMs,
  }
}

function mapRunRow(row: typeof communityScheduleRun.$inferSelect): StoredScheduleRun {
  const status: ScheduleRunStatus =
    row.status === "dispatched" || row.status === "completed" || row.status === "blocked_access"
      ? row.status
      : "pending"
  return {
    id: row.id,
    ownerUserId: row.ownerUserId,
    eventId: row.eventId,
    eventVersion: row.eventVersion,
    botUserId: row.botUserId,
    scheduledAtMs: row.scheduledAtMs,
    sourceMessageId: row.sourceMessageId,
    sourceChannelId: row.sourceChannelId,
    titleSnapshot: row.titleSnapshot,
    descriptionSnapshot: row.descriptionSnapshot,
    status,
    lastError: row.lastError,
    ackedAtMs: row.ackedAtMs,
    ackResult: row.ackResult,
    createdAtMs: row.createdAtMs,
    updatedAtMs: row.updatedAtMs,
  }
}

export async function getLatestRunForEvent(
  db: Database,
  eventId: string,
): Promise<StoredScheduleRun | null> {
  const rows = await db
    .select()
    .from(communityScheduleRun)
    .where(eq(communityScheduleRun.eventId, eventId))
    .orderBy(desc(communityScheduleRun.scheduledAtMs))
    .limit(1)
  return rows[0] ? mapRunRow(rows[0]) : null
}

export async function listOwnerScheduleEvents(
  db: Database,
  ownerUserId: string,
  opts: {
    creatorId?: string | null
    fromMs?: number | null
    toMs?: number | null
  } = {},
): Promise<{
  events: StoredScheduleEvent[]
  runsByEvent: Record<string, StoredScheduleRun[]>
  latestRunByEvent: Record<string, StoredScheduleRun | null>
}> {
  const rows = await db
    .select()
    .from(communityScheduleEvent)
    .where(eq(communityScheduleEvent.ownerUserId, ownerUserId))
    .orderBy(asc(communityScheduleEvent.createdAtMs))
    .limit(SCHEDULE_MAX_EVENTS_PER_OWNER)

  const creatorId = opts.creatorId ?? null
  const events = rows
    .map(mapEventRow)
    .filter((event) => !creatorId || event.createdByUserId === creatorId)
    .sort((a, b) => {
      const aKey = a.nextRunAtMs ?? a.startAtMs
      const bKey = b.nextRunAtMs ?? b.startAtMs
      return aKey - bKey || b.createdAtMs - a.createdAtMs
    })

  const runsByEvent: Record<string, StoredScheduleRun[]> = {}
  const latestRunByEvent: Record<string, StoredScheduleRun | null> = {}

  const hasRange =
    opts.fromMs !== undefined
    && opts.fromMs !== null
    && opts.toMs !== undefined
    && opts.toMs !== null
    && Number.isFinite(opts.fromMs)
    && Number.isFinite(opts.toMs)

  if (events.length === 0) {
    return { events, runsByEvent, latestRunByEvent }
  }

  const encodedEventIds = JSON.stringify(events.map((event) => event.id))
  const latestEventId = sql<string>`CAST(latest_event.value AS TEXT)`
  const latestByEvent = db
    .select({
      eventId: latestEventId.as("latest_event_id"),
      maxScheduledAtMs: sql<number | null>`(
        SELECT MAX(latest_r.scheduled_at_ms)
        FROM ${communityScheduleRun} AS latest_r
        WHERE latest_r.event_id = ${latestEventId}
      )`.as("max_scheduled_at_ms"),
    })
    .from(sql`json_each(${encodedEventIds}) AS latest_event`)
    .as("latest_schedule_runs")

  const scheduleRunColumns = getTableColumns(communityScheduleRun)

  const latestRunsQuery = db
    .select(scheduleRunColumns)
    .from(latestByEvent)
    .innerJoin(
      communityScheduleRun,
      and(
        eq(communityScheduleRun.eventId, latestByEvent.eventId),
        eq(communityScheduleRun.scheduledAtMs, latestByEvent.maxScheduledAtMs),
      ),
    )

  for (const event of events) {
    latestRunByEvent[event.id] = null
    if (hasRange) runsByEvent[event.id] = []
  }

  let latestRows: Array<typeof communityScheduleRun.$inferSelect>
  if (!hasRange) {
    latestRows = await latestRunsQuery
  } else {
    const rangeTargetsJson = JSON.stringify(
      events.map((event) => [event.id, opts.fromMs! - event.durationMinutes * 60_000]),
    )
    const rangeEventId = sql<string>`CAST(json_extract(range_target.value, '$[0]') AS TEXT)`
    const rangeMinScheduledAtMs = sql<number>`CAST(json_extract(range_target.value, '$[1]') AS INTEGER)`
    const rankedRangeRuns = db
      .select({
        ...scheduleRunColumns,
        rn: sql<number>`ROW_NUMBER() OVER (PARTITION BY ${communityScheduleRun.eventId} ORDER BY ${communityScheduleRun.scheduledAtMs} ASC)`.as("rn"),
      })
      .from(sql`json_each(${rangeTargetsJson}) AS range_target`)
      .innerJoin(
        communityScheduleRun,
        and(
          eq(communityScheduleRun.eventId, rangeEventId),
          gt(communityScheduleRun.scheduledAtMs, rangeMinScheduledAtMs),
          lt(communityScheduleRun.scheduledAtMs, opts.toMs!),
        ),
      )
      .as("ranked_schedule_runs")

    const rangeRunsQuery = db
      .select()
      .from(rankedRangeRuns)
      .where(lte(rankedRangeRuns.rn, RUNS_PER_EVENT_LIMIT))
      .orderBy(asc(rankedRangeRuns.eventId), asc(rankedRangeRuns.scheduledAtMs))

    const [batchedLatest, rangeRows] = await runBatch(db, [latestRunsQuery, rangeRunsQuery])
    latestRows = batchedLatest
    for (const row of rangeRows) {
      runsByEvent[row.eventId]?.push(mapRunRow(row))
    }
  }
  for (const row of latestRows) {
    latestRunByEvent[row.eventId] = mapRunRow(row)
  }

  return { events, runsByEvent, latestRunByEvent }
}

function scheduleEventByIdStatements(db: Database, ownerUserId: string, eventId: string) {
  return [
    db.select().from(communityScheduleEvent)
      .where(and(eq(communityScheduleEvent.id, eventId), eq(communityScheduleEvent.ownerUserId, ownerUserId))).limit(1),
    db.select().from(communityScheduleRun)
      .where(eq(communityScheduleRun.eventId, eventId)).orderBy(desc(communityScheduleRun.scheduledAtMs)).limit(1),
  ] as const
}

export async function getScheduleEventById(
  db: Database, ownerUserId: string, eventId: string,
): Promise<{ event: StoredScheduleEvent; latestRun: StoredScheduleRun | null } | null> {
  const [rows, latestRunRows] = await runBatch(db, [...scheduleEventByIdStatements(db, ownerUserId, eventId)])
  const row = rows[0]
  return row ? { event: mapEventRow(row), latestRun: latestRunRows[0] ? mapRunRow(latestRunRows[0]) : null } : null
}

export async function getScheduleEventForBotMutation(
  db: Database, ownerUserId: string, eventId: string, botUserId: string,
) {
  const srcChannelSubq = sql`${communityChannel.id} = (
    SELECT source_channel_id FROM community_schedule_event WHERE id = ${eventId} AND owner_user_id = ${ownerUserId}
  )`
  const [rows, latestRunRows, authRows] = await runBatch(db, [
    ...scheduleEventByIdStatements(db, ownerUserId, eventId),
    buildChannelIdAuthQuery(db, botUserId, true, srcChannelSubq),
  ])
  const row = rows[0]
  if (!row) return null
  const latestRun = latestRunRows[0] ? mapRunRow(latestRunRows[0]) : null
  return { event: mapEventRow(row), latestRun, sourceAuthRow: authRows[0] as RawAuthChannelRow | undefined }
}

function buildScheduleEventsByIdsQuery(db: Database, ownerUserId: string, uniqueIds: readonly string[]) {
  return db
    .select()
    .from(communityScheduleEvent)
    .where(and(
      uniqueIds.length === 1
        ? eq(communityScheduleEvent.id, uniqueIds[0]!)
        : inArray(communityScheduleEvent.id, jsonTextSet(db, uniqueIds)),
      sql`+${communityScheduleEvent.ownerUserId} = ${ownerUserId}`,
    ))
}

export async function getScheduleEventsByIds(
  db: Database,
  ownerUserId: string,
  eventIds: readonly string[],
): Promise<Map<string, StoredScheduleEvent>> {
  const uniqueIds = [...new Set(eventIds.filter((id) => id.length > 0))]
  const out = new Map<string, StoredScheduleEvent>()
  if (uniqueIds.length === 0) return out
  for (const row of await buildScheduleEventsByIdsQuery(db, ownerUserId, uniqueIds)) {
    out.set(row.id, mapEventRow(row))
  }
  return out
}

// Returns schedule events keyed by `${ownerUserId}\0${eventId}` across owners in chunk-50 batches.
export async function getScheduleEventsForOwners(
  db: Database,
  idsByOwner: ReadonlyMap<string, ReadonlySet<string> | readonly string[]>,
): Promise<Map<string, StoredScheduleEvent>> {
  const entries = [...idsByOwner.entries()]
    .map(([o, ids]) => [o, [...new Set([...ids].filter(Boolean))]] as const)
    .filter(([, ids]) => ids.length > 0)
  const out = new Map<string, StoredScheduleEvent>()
  for (const slice of chunk(entries, 50)) {
    const raw = (await runBatchDynamic(
      db,
      slice.map(([o, ids]) => buildScheduleEventsByIdsQuery(db, o, ids)),
    )) as Array<Awaited<ReturnType<typeof buildScheduleEventsByIdsQuery>>>
    slice.forEach(([o], i) => {
      for (const row of raw[i] ?? []) out.set(`${o}\0${row.id}`, mapEventRow(row))
    })
  }
  return out
}

export async function createScheduleEvent(
  db: Database,
  input: {
    ownerUserId: string
    createdByUserId: string
    title: string
    description?: string
    startAtMs: number
    durationMinutes?: number
    timeZone: string
    recurrence?: ScheduleRecurrence | null
    sourceMessageId: string
    sourceChannelId: string
    nowMs?: number
  },
): Promise<
  | { ok: true; event: StoredScheduleEvent; latestRun: null }
  | { ok: false; code: "limit_exceeded" }
> {
  const existingIds = await db
    .select({ id: communityScheduleEvent.id })
    .from(communityScheduleEvent)
    .where(eq(communityScheduleEvent.ownerUserId, input.ownerUserId))
    .limit(SCHEDULE_MAX_EVENTS_PER_OWNER)

  if (existingIds.length >= SCHEDULE_MAX_EVENTS_PER_OWNER) {
    return { ok: false, code: "limit_exceeded" }
  }

  const nowMs = input.nowMs ?? Date.now()
  const recurrence = normalizeRecurrence(input.recurrence ?? null)
  const durationMinutes = input.durationMinutes ?? SCHEDULE_DEFAULT_DURATION_MINUTES
  const initial = computeInitialNextRun(
    { startAtMs: input.startAtMs, timeZone: input.timeZone, recurrence },
    nowMs,
  )
  const id = `sch_${crypto.randomUUID()}`

  const inserted = await db
    .insert(communityScheduleEvent)
    .values({
      id,
      ownerUserId: input.ownerUserId,
      createdByUserId: input.createdByUserId,
      title: input.title,
      description: input.description ?? "",
      startAtMs: input.startAtMs,
      durationMinutes,
      timeZone: input.timeZone,
      recurrenceJson: recurrence ? JSON.stringify(recurrence) : null,
      occurrenceCount: initial.occurrenceCount,
      nextRunAtMs: initial.nextRunAtMs,
      sourceMessageId: input.sourceMessageId,
      sourceChannelId: input.sourceChannelId,
      version: 1,
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
    })
    .returning()

  return { ok: true, event: mapEventRow(inserted[0]!), latestRun: null }
}

export async function updateScheduleEvent(
  db: Database,
  ownerUserId: string,
  eventId: string,
  patch: {
    createdByUserId?: string
    title?: string
    description?: string
    startAtMs?: number
    durationMinutes?: number
    timeZone?: string
    hasRecurrence?: boolean
    recurrence?: ScheduleRecurrence | null
    sourceMessageId?: string
    sourceChannelId?: string
    ack?: true
    ackResult?: string | null
    nowMs?: number
    prefetched?: { event: StoredScheduleEvent; latestRun: StoredScheduleRun | null }
  },
): Promise<
  | { ok: true; event: StoredScheduleEvent; latestRun: StoredScheduleRun | null }
  | { ok: false; code: "not_found" | "forbidden" | "conflict"; error: string }
> {
  const existingFound = patch.prefetched ?? (await getScheduleEventById(db, ownerUserId, eventId))
  if (!existingFound) {
    return { ok: false, code: "not_found", error: "schedule event not found" }
  }
  if (patch.createdByUserId !== undefined && existingFound.event.createdByUserId !== patch.createdByUserId) {
    return { ok: false, code: "forbidden", error: "only the creator bot can modify this schedule event" }
  }

  const existing = existingFound.event
  let latestRun = existingFound.latestRun
  const nowMs = patch.nowMs ?? Date.now()

  const title = patch.title ?? existing.title
  const description = patch.description ?? existing.description
  const startAtMs = patch.startAtMs ?? existing.startAtMs
  const durationMinutes = patch.durationMinutes ?? existing.durationMinutes
  const timeZone = patch.timeZone ?? existing.timeZone
  const recurrence = patch.hasRecurrence
    ? normalizeRecurrence(patch.recurrence ?? null)
    : existing.recurrence
  const sourceMessageId = patch.sourceMessageId ?? existing.sourceMessageId
  const sourceChannelId = patch.sourceChannelId ?? existing.sourceChannelId

  const scheduleChanged =
    startAtMs !== existing.startAtMs
    || timeZone !== existing.timeZone
    || JSON.stringify(recurrence) !== JSON.stringify(existing.recurrence)

  const snapshotChanged =
    title !== existing.title
    || description !== existing.description
    || sourceMessageId !== existing.sourceMessageId
    || sourceChannelId !== existing.sourceChannelId

  const nextVersion = existing.version + 1
  let nextRunAtMs = existing.nextRunAtMs
  let occurrenceCount = existing.occurrenceCount

  const buildEventUpdate = () =>
    db.update(communityScheduleEvent)
      .set({
        title, description, startAtMs, durationMinutes, timeZone,
        recurrenceJson: recurrence ? JSON.stringify(recurrence) : null,
        occurrenceCount, nextRunAtMs, sourceMessageId, sourceChannelId,
        version: nextVersion, updatedAtMs: nowMs,
      })
      .where(and(
        eq(communityScheduleEvent.id, eventId),
        eq(communityScheduleEvent.ownerUserId, ownerUserId),
        ...(patch.createdByUserId !== undefined ? [eq(communityScheduleEvent.createdByUserId, patch.createdByUserId)] : []),
      ))
      .returning()

  let updatedRows: Array<typeof communityScheduleEvent.$inferSelect> | null = null
  const canBatchEventUpdate = patch.ack !== true && latestRun?.status !== "pending"

  if (scheduleChanged) {
    const recomputed = computeInitialNextRun({ startAtMs, timeZone, recurrence }, nowMs)
    nextRunAtMs = recomputed.nextRunAtMs
    occurrenceCount = recomputed.occurrenceCount
    const deleteRuns = db.delete(communityScheduleRun)
      .where(and(eq(communityScheduleRun.eventId, eventId), eq(communityScheduleRun.status, "pending")))
    const deleteInbox = db.delete(communityBotPrivateInbox).where(and(
      eq(communityBotPrivateInbox.sourceKind, "schedule"),
      eq(communityBotPrivateInbox.sourceId, eventId),
      eq(communityBotPrivateInbox.status, "pending"),
    ))
    if (canBatchEventUpdate) {
      ;[, , updatedRows] = await runBatch(db, [deleteRuns, deleteInbox, buildEventUpdate()])
    } else {
      await runBatch(db, [deleteRuns, deleteInbox])
      if (latestRun?.status === "pending") latestRun = await getLatestRunForEvent(db, eventId)
    }
  } else if (snapshotChanged) {
    const updatePendingRun = db.update(communityScheduleRun)
      .set({
        titleSnapshot: title, descriptionSnapshot: description,
        sourceMessageId, sourceChannelId, eventVersion: nextVersion, updatedAtMs: nowMs,
      })
      .where(and(eq(communityScheduleRun.eventId, eventId), eq(communityScheduleRun.status, "pending")))
    if (canBatchEventUpdate) {
      ;[, updatedRows] = await runBatch(db, [updatePendingRun, buildEventUpdate()])
    } else {
      await updatePendingRun
      if (latestRun?.status === "pending") latestRun = await getLatestRunForEvent(db, eventId)
    }
  }

  if (patch.ack === true) {
    const ackResultValue = patch.ackResult !== undefined ? patch.ackResult : undefined
    if (latestRun) {
      const canComplete = canTransitionScheduleRun(latestRun.status, "completed")
      if (canComplete || ackResultValue !== undefined) {
        if (canComplete) assertValidScheduleRunTransition(latestRun.status, "completed")
        const ackedRows = await db
          .update(communityScheduleRun)
          .set({
            ...(canComplete
              ? {
                  status: "completed",
                  lastError: null,
                  ackedAtMs: nowMs,
                }
              : {}),
            ...(ackResultValue !== undefined ? { ackResult: ackResultValue } : {}),
            updatedAtMs: nowMs,
          })
          .where(eq(communityScheduleRun.id, latestRun.id))
          .returning()
        if (ackedRows[0]) latestRun = mapRunRow(ackedRows[0])
      }
      await deletePendingPrivateInboxEventsForSource(db, "schedule", eventId)
      if (recurrence === null) {
        nextRunAtMs = null
        occurrenceCount = Math.max(occurrenceCount, 1)
      }
    } else if (recurrence === null) {
      const scheduledAtMs = nextRunAtMs ?? startAtMs
      nextRunAtMs = null
      occurrenceCount = Math.max(occurrenceCount, 1)
      const insertedRuns = await db
        .insert(communityScheduleRun)
        .values({
          id: `srun_${crypto.randomUUID()}`,
          ownerUserId,
          eventId,
          eventVersion: nextVersion,
          botUserId: existing.createdByUserId,
          scheduledAtMs,
          sourceMessageId,
          sourceChannelId,
          titleSnapshot: title,
          descriptionSnapshot: description,
          status: "completed",
          lastError: null,
          ackedAtMs: nowMs,
          ackResult: ackResultValue ?? null,
          createdAtMs: nowMs,
          updatedAtMs: nowMs,
        })
        .onConflictDoNothing({
          target: [communityScheduleRun.eventId, communityScheduleRun.scheduledAtMs],
        })
        .returning()
      latestRun = insertedRuns[0] ? mapRunRow(insertedRuns[0]) : await getLatestRunForEvent(db, eventId)
    } else {
      return {
        ok: false,
        code: "conflict",
        error: "cannot acknowledge a recurring schedule event before it has triggered",
      }
    }
  }

  updatedRows ??= await buildEventUpdate()

  if (!updatedRows[0]) {
    return { ok: false, code: "not_found", error: "schedule event not found" }
  }

  return { ok: true, event: mapEventRow(updatedRows[0]), latestRun }
}

export async function deleteScheduleEvent(
  db: Database,
  ownerUserId: string,
  eventId: string,
  createdByUserId?: string,
): Promise<boolean> {
  const deleted = await db
    .delete(communityScheduleEvent)
    .where(
      and(
        eq(communityScheduleEvent.id, eventId),
        eq(communityScheduleEvent.ownerUserId, ownerUserId),
        ...(createdByUserId !== undefined
          ? [eq(communityScheduleEvent.createdByUserId, createdByUserId)]
          : []),
      ),
    )
    .returning({ id: communityScheduleEvent.id })
  if (deleted.length === 0) return false
  await deletePrivateInboxEventsForSource(db, "schedule", eventId)
  return true
}

export async function getEarliestNextRunMs(
  db: Database,
  ownerUserId: string,
): Promise<number | null> {
  const rows = await db
    .select({ nextRunAtMs: communityScheduleEvent.nextRunAtMs })
    .from(communityScheduleEvent)
    .where(
      and(
        eq(communityScheduleEvent.ownerUserId, ownerUserId),
        isNotNull(communityScheduleEvent.nextRunAtMs),
      ),
    )
    .orderBy(asc(communityScheduleEvent.nextRunAtMs))
    .limit(1)
  return rows[0]?.nextRunAtMs ?? null
}

export async function listDueEventsForOwner(
  db: Database,
  ownerUserId: string,
  nowMs: number,
  limit = 25,
): Promise<StoredScheduleEvent[]> {
  const rows = await db
    .select()
    .from(communityScheduleEvent)
    .where(
      and(
        eq(communityScheduleEvent.ownerUserId, ownerUserId),
        isNotNull(communityScheduleEvent.nextRunAtMs),
        lte(communityScheduleEvent.nextRunAtMs, nowMs),
      ),
    )
    .orderBy(asc(communityScheduleEvent.nextRunAtMs))
    .limit(limit)
  return rows.map(mapEventRow)
}

export interface ClaimedScheduleOccurrence {
  event: StoredScheduleEvent
  run: StoredScheduleRun
  inboxEvent: StoredBotPrivateInboxEvent | null
}

function isForeignKeyConstraintError(error: unknown): boolean {
  let cur: unknown = error
  for (let depth = 0; cur && depth < 4; depth += 1) {
    const msg = cur instanceof Error ? cur.message : typeof cur === "string" ? cur : ""
    const code = typeof cur === "object" && "code" in cur ? String((cur as { code?: unknown }).code ?? "") : ""
    if (code === "SQLITE_CONSTRAINT_FOREIGNKEY" || /foreign key constraint failed/i.test(msg)) {
      return true
    }
    cur = typeof cur === "object" && "cause" in cur ? (cur as { cause?: unknown }).cause : undefined
  }
  return false
}

export interface ClaimDueEventOccurrencesOptions {
  withRetry?: <T>(op: () => Promise<T>, route: string) => Promise<T>
}

export async function claimDueEventOccurrences(
  db: Database,
  events: readonly StoredScheduleEvent[],
  nowMs: number,
  options?: ClaimDueEventOccurrencesOptions,
): Promise<ClaimedScheduleOccurrence[]> {
  const runStep = <T>(route: string, op: () => Promise<T>): Promise<T> =>
    options?.withRetry ? options.withRetry(op, route) : op()

  const candidates = events
    .filter((event): event is StoredScheduleEvent & { nextRunAtMs: number } => event.nextRunAtMs !== null)
    .map((event) => ({
      event,
      scheduledAtMs: event.nextRunAtMs,
      advanced: advanceNextRunAfterFire(
        { startAtMs: event.startAtMs, timeZone: event.timeZone, recurrence: event.recurrence },
        event.nextRunAtMs,
        event.occurrenceCount + 1,
        nowMs,
      ),
    }))
  if (candidates.length === 0) return []

  const updateResults = (await runStep("owner-schedule:claim-due-update", () =>
    runBatchDynamic(
      db,
      candidates.map(({ event, scheduledAtMs, advanced }) =>
        db
          .update(communityScheduleEvent)
          .set({
            nextRunAtMs: advanced.nextRunAtMs,
            occurrenceCount: advanced.occurrenceCount,
            version: event.version + 1,
            updatedAtMs: nowMs,
          })
          .where(
            and(
              eq(communityScheduleEvent.id, event.id),
              eq(communityScheduleEvent.ownerUserId, event.ownerUserId),
              eq(communityScheduleEvent.version, event.version),
              eq(communityScheduleEvent.nextRunAtMs, scheduledAtMs),
            ),
          )
          .returning({ id: communityScheduleEvent.id }),
      ),
    ),
  )) as Array<Array<{ id: string }>>

  const claimed = candidates.flatMap(({ event, scheduledAtMs, advanced }, i) => {
    if ((updateResults[i]?.length ?? 0) === 0) return []
    const runId = `srun_${crypto.randomUUID()}`
    const inboxRow = buildPrivateInboxInsertRow({
      ownerUserId: event.ownerUserId,
      botUserId: event.createdByUserId,
      sourceKind: "schedule",
      sourceId: event.id,
      sourceRefId: runId,
      dedupeKey: String(scheduledAtMs),
      eventType: "schedule.triggered",
      summary: event.title,
      promptText: "",
      status: "pending",
      nowMs,
    })
    return [{
      event,
      updatedEvent: {
        ...event,
        nextRunAtMs: advanced.nextRunAtMs,
        occurrenceCount: advanced.occurrenceCount,
        version: event.version + 1,
        updatedAtMs: nowMs,
      },
      scheduledAtMs,
      runId,
      inboxRow,
    }]
  })
  if (claimed.length === 0) return []

  const buildInsertPair = (item: (typeof claimed)[number]): BatchItem<"sqlite">[] => [
    db
      .insert(communityScheduleRun)
      .values({
        id: item.runId,
        ownerUserId: item.event.ownerUserId,
        eventId: item.event.id,
        eventVersion: item.event.version,
        botUserId: item.event.createdByUserId,
        scheduledAtMs: item.scheduledAtMs,
        sourceMessageId: item.event.sourceMessageId,
        sourceChannelId: item.event.sourceChannelId,
        titleSnapshot: item.event.title,
        descriptionSnapshot: item.event.description,
        status: "pending",
        lastError: null,
        ackedAtMs: null,
        ackResult: null,
        createdAtMs: nowMs,
        updatedAtMs: nowMs,
      })
      .onConflictDoNothing({
        target: [communityScheduleRun.eventId, communityScheduleRun.scheduledAtMs],
      })
      .returning(),
    db
      .insert(communityBotPrivateInbox)
      .values({ ...item.inboxRow })
      .onConflictDoNothing()
      .returning({ id: communityBotPrivateInbox.id }),
  ]

  let insertResults: unknown[]
  try {
    insertResults = await runStep("owner-schedule:claim-due-insert", () =>
      runBatchDynamic(db, claimed.flatMap(buildInsertPair)),
    )
  } catch (err) {
    if (!isForeignKeyConstraintError(err)) throw err
    insertResults = []
    if (claimed.length === 1) {
      insertResults.push([], [])
    } else {
      for (const item of claimed) {
        try {
          const pair = await runStep("owner-schedule:claim-due-insert-fallback", () =>
            runBatchDynamic(db, buildInsertPair(item)),
          )
          insertResults.push(pair[0], pair[1])
        } catch (itemErr) {
          if (!isForeignKeyConstraintError(itemErr)) throw itemErr
          insertResults.push([], [])
        }
      }
    }
  }

  const outcomes: ClaimedScheduleOccurrence[] = []
  for (let i = 0; i < claimed.length; i += 1) {
    const item = claimed[i]!
    const insertedRunRows = insertResults[i * 2] as Array<typeof communityScheduleRun.$inferSelect>
    const insertedInboxRows = insertResults[i * 2 + 1] as Array<{ id: string }>
    if (insertedRunRows[0]) {
      outcomes.push({
        event: item.updatedEvent,
        run: mapRunRow(insertedRunRows[0]),
        inboxEvent: insertedInboxRows[0] ? item.inboxRow : null,
      })
      continue
    }

    const existing = await runStep("owner-schedule:claim-due-existing-run", () =>
      db
        .select()
        .from(communityScheduleRun)
        .where(
          and(
            eq(communityScheduleRun.eventId, item.event.id),
            eq(communityScheduleRun.scheduledAtMs, item.scheduledAtMs),
          ),
        )
        .limit(1),
    )
    if (!existing[0] || existing[0].id !== item.runId) {
      await runStep("owner-schedule:claim-due-cleanup-inbox", () =>
        db.delete(communityBotPrivateInbox).where(eq(communityBotPrivateInbox.id, item.inboxRow.id)),
      )
    }
    if (!existing[0]) continue
    const existingRun = mapRunRow(existing[0])
    const inboxEvent = existingRun.status === "pending"
      ? (
          await runStep("owner-schedule:claim-due-recover-inbox", () =>
            enqueuePrivateInboxEvent(db, {
              ownerUserId: existingRun.ownerUserId,
              botUserId: existingRun.botUserId,
              sourceKind: "schedule",
              sourceId: existingRun.eventId,
              sourceRefId: existingRun.id,
              dedupeKey: String(existingRun.scheduledAtMs),
              eventType: "schedule.triggered",
              summary: existingRun.titleSnapshot,
              promptText: "",
              status: "pending",
              nowMs: existingRun.createdAtMs,
            }),
          )
        ).event
      : null
    outcomes.push({ event: item.updatedEvent, run: existingRun, inboxEvent })
  }
  return outcomes
}

export async function claimDueEventOccurrence(
  db: Database,
  event: StoredScheduleEvent,
  nowMs: number,
): Promise<StoredScheduleRun | null> {
  const [claimed] = await claimDueEventOccurrences(db, [event], nowMs)
  return claimed?.run ?? null
}

export async function getScheduleRunById(
  db: Database,
  runId: string,
): Promise<StoredScheduleRun | null> {
  const rows = await db
    .select()
    .from(communityScheduleRun)
    .where(eq(communityScheduleRun.id, runId))
    .limit(1)
  return rows[0] ? mapRunRow(rows[0]) : null
}

export async function getScheduleRunsByIds(
  db: Database,
  runIds: readonly string[],
): Promise<Map<string, StoredScheduleRun>> {
  const uniqueIds = [...new Set(runIds.filter((id) => id.length > 0))]
  const out = new Map<string, StoredScheduleRun>()
  if (uniqueIds.length === 0) return out
  const rows = await db
    .select()
    .from(communityScheduleRun)
    .where(
      uniqueIds.length === 1
        ? eq(communityScheduleRun.id, uniqueIds[0]!)
        : inArray(communityScheduleRun.id, jsonTextSet(db, uniqueIds)),
    )
  for (const row of rows) out.set(row.id, mapRunRow(row))
  return out
}

export async function listPendingRunsForBot(
  db: Database,
  ownerUserId: string,
  botUserId: string,
  limit = 50,
): Promise<StoredScheduleRun[]> {
  const rows = await db
    .select()
    .from(communityScheduleRun)
    .where(
      and(
        eq(communityScheduleRun.ownerUserId, ownerUserId),
        eq(communityScheduleRun.botUserId, botUserId),
        eq(communityScheduleRun.status, "pending"),
      ),
    )
    .orderBy(asc(communityScheduleRun.scheduledAtMs))
    .limit(limit)
  return rows.map(mapRunRow)
}

export async function listPendingRunsForBots(
  db: Database,
  ownerUserId: string,
  botUserIds: readonly string[],
  limitPerBot = 50,
): Promise<Map<string, StoredScheduleRun[]>> {
  const uniqueBotIds = [...new Set(botUserIds.filter((id) => id.length > 0))]
  const out = new Map<string, StoredScheduleRun[]>()
  if (uniqueBotIds.length === 0) return out
  const statements: BatchItem<"sqlite">[] = uniqueBotIds.map((botUserId) =>
    db
      .select()
      .from(communityScheduleRun)
      .where(
        and(
          eq(communityScheduleRun.ownerUserId, ownerUserId),
          eq(communityScheduleRun.botUserId, botUserId),
          eq(communityScheduleRun.status, "pending"),
        ),
      )
      .orderBy(asc(communityScheduleRun.scheduledAtMs))
      .limit(limitPerBot),
  )
  const results = await runBatchDynamic(db, statements)
  for (let i = 0; i < uniqueBotIds.length; i++) {
    const rows = results[i] as Array<typeof communityScheduleRun.$inferSelect>
    out.set(uniqueBotIds[i]!, rows.map(mapRunRow))
  }
  return out
}

export function buildUpdatePendingRunStatusStatement(
  db: Database,
  runId: string,
  next: {
    status: "pending" | "dispatched" | "blocked_access"
    lastError: string | null
    updatedAtMs: number
  },
) {
  assertValidScheduleRunTransition("pending", next.status)
  return db
    .update(communityScheduleRun)
    .set({
      status: next.status,
      lastError: next.lastError,
      updatedAtMs: next.updatedAtMs,
    })
    .where(
      and(
        eq(communityScheduleRun.id, runId),
        eq(communityScheduleRun.status, "pending"),
      ),
    )
    .returning({ id: communityScheduleRun.id })
}

export async function updatePendingRunStatus(
  db: Database,
  runId: string,
  next: {
    status: "pending" | "dispatched" | "blocked_access"
    lastError: string | null
    updatedAtMs: number
  },
): Promise<boolean> {
  const updated = await buildUpdatePendingRunStatusStatement(db, runId, next)
  return updated.length > 0
}
