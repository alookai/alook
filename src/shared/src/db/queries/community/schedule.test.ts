import type Sqlite from "better-sqlite3"
import { drizzle } from "drizzle-orm/better-sqlite3"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import * as coreSchema from "../../schema"
import * as communitySchema from "../../community-schema"
import * as machineSchema from "../../community-machine-schema"
import * as scheduleSchema from "../../community-schedule-schema"
import * as privateInboxSchema from "../../community-bot-private-inbox-schema"
import type { Database } from "../.."
import { createMigratedSqlite } from "../../__tests__/test-harness"
import { listPendingPrivateInboxEventsForBot } from "./bot-private-inbox"
import {
  claimDueEventOccurrence,
  claimDueEventOccurrences,
  createScheduleEvent,
  deleteScheduleEvent,
  getEarliestNextRunMs,
  getScheduleEventById,
  getScheduleRunById,
  listDueEventsForOwner,
  listOwnerScheduleEvents,
  listPendingRunsForBot,
  updatePendingRunStatus,
  updateScheduleEvent,
} from "./schedule"

const schema = { ...coreSchema, ...communitySchema, ...machineSchema, ...scheduleSchema, ...privateInboxSchema }

describe("community schedule D1 queries", () => {
  let sqlite: Sqlite.Database
  let db: Database

  const seedUser = (
    id: string,
    name: string,
    email: string,
    opts: { nowIso?: string; isBot?: number; ownerUserId?: string | null; discriminator?: string } = {},
  ) => {
    const ts = opts.nowIso ?? "2026-11-25T00:00:00.000Z"
    sqlite.prepare(
      `INSERT INTO user (id, name, email, emailVerified, avatarVersion, createdAt, updatedAt, isBot, ownerUserId, discriminator)
       VALUES (?, ?, ?, 1, 0, ?, ?, ?, ?, ?)`,
    ).run(id, name, email, ts, ts, opts.isBot ?? 0, opts.ownerUserId ?? null, opts.discriminator ?? "0000")
  }

  type ScheduleInput = Parameters<typeof createScheduleEvent>[1]
  const makeSchedule = (
    overrides: Partial<ScheduleInput> & Pick<ScheduleInput, "title" | "startAtMs" | "sourceMessageId">,
    targetDb: Database = db,
  ) => createScheduleEvent(targetDb, {
    ownerUserId: "owner_1",
    createdByUserId: "bot_1",
    timeZone: "UTC",
    recurrence: null,
    sourceChannelId: "ch_1",
    nowMs: overrides.startAtMs - 60_000,
    ...overrides,
  })

  const makeBatchDb = (opts: {
    withClient?: boolean
    transactional?: boolean
    onBefore?: (callIndex: number) => void
    onAfter?: (callIndex: number) => void
  } = {}) => {
    let calls = 0
    const wrapped = Object.assign(Object.create(Object.getPrototypeOf(db)), db, {
      ...(opts.withClient !== false ? { $client: { batch: () => {} } } : {}),
      async batch(statements: readonly PromiseLike<unknown>[]) {
        calls += 1
        opts.onBefore?.(calls)
        const results: unknown[] = []
        if (opts.transactional) {
          sqlite.exec("BEGIN")
          try {
            for (const stmt of statements) results.push(await stmt)
            sqlite.exec("COMMIT")
          } catch (err) {
            sqlite.exec("ROLLBACK")
            throw err
          }
        } else {
          for (const stmt of statements) results.push(await stmt)
        }
        opts.onAfter?.(calls)
        return results
      },
    }) as Database
    return { batchDb: wrapped, getCalls: () => calls, resetCalls: () => { calls = 0 } }
  }

  const retryOnce = async <T>(op: () => Promise<T>): Promise<T> => {
    try {
      return await op()
    } catch {
      return await op()
    }
  }

  beforeEach(() => {
    sqlite = createMigratedSqlite()
    db = drizzle(sqlite, { schema }) as unknown as Database
    seedUser("owner_1", "gus", "gus@test.local", { discriminator: "1813" })
    seedUser("bot_1", "Elwira", "bot1@test.local", { isBot: 1, ownerUserId: "owner_1", discriminator: "8700" })
    seedUser("owner_2", "other", "other@test.local", { discriminator: "9999" })
  })

  afterEach(() => sqlite.close())

  it("supports create, list, get, update metadata/schedule, claim, status transition, ack, delete, and owner isolation", async () => {
    const baseMs = Date.parse("2026-11-26T01:00:00.000Z")
    const created = await makeSchedule({
      title: "Daily check",
      description: "Initial instructions",
      startAtMs: baseMs,
      durationMinutes: 30,
      recurrence: { freq: "daily", interval: 1 },
      sourceMessageId: "msg_1",
    })
    expect(created.ok).toBe(true)
    if (!created.ok) return
    expect(created.event.id).toMatch(/^sch_/)

    expect(await getScheduleEventById(db, "owner_2", created.event.id)).toBeNull()
    expect(await deleteScheduleEvent(db, "owner_2", created.event.id)).toBe(false)

    expect(await getEarliestNextRunMs(db, "owner_1")).toBe(baseMs)
    expect(await listDueEventsForOwner(db, "owner_1", baseMs - 1)).toEqual([])
    const due = await listDueEventsForOwner(db, "owner_1", baseMs)
    expect(due.map((e) => e.id)).toEqual([created.event.id])

    const claimedRun = await claimDueEventOccurrence(db, due[0]!, baseMs)
    expect(claimedRun).not.toBeNull()
    expect(claimedRun!.id).toMatch(/^srun_/)
    expect(claimedRun!.status).toBe("pending")
    expect(await getScheduleRunById(db, claimedRun!.id)).toMatchObject({ id: claimedRun!.id, status: "pending" })
    const claimedInbox = await listPendingPrivateInboxEventsForBot(db, "bot_1", 10)
    expect(claimedInbox).toHaveLength(1)
    expect(claimedInbox[0]).toMatchObject({
      sourceKind: "schedule",
      sourceId: created.event.id,
      sourceRefId: claimedRun!.id,
      dedupeKey: String(baseMs),
      status: "pending",
    })
    expect((await listPendingRunsForBot(db, "owner_1", "bot_1")).map((r) => r.id)).toEqual([claimedRun!.id])
    expect(await claimDueEventOccurrence(db, due[0]!, baseMs)).toBeNull()

    const metaUpdated = await updateScheduleEvent(db, "owner_1", created.event.id, {
      title: "Daily check v2",
      description: "Updated instructions",
      nowMs: baseMs + 1000,
    })
    expect(metaUpdated.ok).toBe(true)
    if (!metaUpdated.ok) return
    expect(metaUpdated.event.nextRunAtMs).toBe(baseMs + 86_400_000)
    expect(metaUpdated.latestRun?.titleSnapshot).toBe("Daily check v2")

    const pending = await listPendingRunsForBot(db, "owner_1", "bot_1")
    expect(pending.map((r) => r.id)).toEqual([claimedRun!.id])
    expect(await updatePendingRunStatus(db, claimedRun!.id, {
      status: "dispatched",
      lastError: null,
      updatedAtMs: baseMs + 2000,
    })).toBe(true)
    expect(await listPendingRunsForBot(db, "owner_1", "bot_1")).toEqual([])

    const acked = await updateScheduleEvent(db, "owner_1", created.event.id, {
      ack: true,
      ackResult: "Posted daily check summary (#42)",
      nowMs: baseMs + 5000,
    })
    expect(acked.ok).toBe(true)
    if (!acked.ok) return
    expect(acked.latestRun?.status).toBe("completed")
    expect(acked.latestRun?.ackedAtMs).toBe(baseMs + 5000)
    expect(acked.latestRun?.ackResult).toBe("Posted daily check summary (#42)")
    expect(acked.event.nextRunAtMs).toBe(baseMs + 86_400_000)

    const reAcked = await updateScheduleEvent(db, "owner_1", created.event.id, {
      ack: true,
      nowMs: baseMs + 9000,
    })
    expect(reAcked.ok).toBe(true)
    if (!reAcked.ok) return
    expect(reAcked.latestRun?.ackedAtMs).toBe(baseMs + 5000)
    expect(reAcked.latestRun?.ackResult).toBe("Posted daily check summary (#42)")

    const reAckedWithResult = await updateScheduleEvent(db, "owner_1", created.event.id, {
      ack: true,
      ackResult: "Posted daily check summary (#42) — corrected",
      nowMs: baseMs + 9200,
    })
    expect(reAckedWithResult.ok).toBe(true)
    if (!reAckedWithResult.ok) return
    expect(reAckedWithResult.latestRun?.ackedAtMs).toBe(baseMs + 5000)
    expect(reAckedWithResult.latestRun?.ackResult).toBe("Posted daily check summary (#42) — corrected")

    const listed = await listOwnerScheduleEvents(db, "owner_1", {
      creatorId: "bot_1",
      fromMs: baseMs - 3600_000,
      toMs: baseMs + 2 * 86_400_000,
    })
    expect(listed.events).toHaveLength(1)
    expect(listed.runsByEvent[created.event.id]).toHaveLength(1)
    expect(listed.runsByEvent[created.event.id]?.[0]?.ackResult).toBe("Posted daily check summary (#42) — corrected")
    expect(listed.latestRunByEvent[created.event.id]?.status).toBe("completed")
    expect(listed.latestRunByEvent[created.event.id]?.ackResult).toBe("Posted daily check summary (#42) — corrected")

    const rescheduled = await updateScheduleEvent(db, "owner_1", created.event.id, {
      startAtMs: baseMs,
      recurrence: null,
      hasRecurrence: true,
      nowMs: baseMs + 9500,
    })
    expect(rescheduled.ok).toBe(true)
    if (!rescheduled.ok) return
    const conflictClaim = await claimDueEventOccurrence(db, rescheduled.event, baseMs + 9600)
    expect(conflictClaim?.id).toBe(claimedRun!.id)
    expect(await getEarliestNextRunMs(db, "owner_1")).toBeNull()

    expect(await deleteScheduleEvent(db, "owner_1", created.event.id)).toBe(true)
    expect(await getScheduleEventById(db, "owner_1", created.event.id)).toBeNull()
  })

  it("handles early ack on one-time events, rejects unfired recurring ack, and cascades on user delete", async () => {
    const futureMs = Date.parse("2026-11-27T01:00:00.000Z")
    const oneTime = await makeSchedule({
      title: "One-off reminder",
      startAtMs: futureMs,
      sourceMessageId: "msg_2",
      nowMs: futureMs - 3600_000,
    })
    expect(oneTime.ok).toBe(true)
    if (!oneTime.ok) return

    const earlyAck = await updateScheduleEvent(db, "owner_1", oneTime.event.id, {
      ack: true,
      ackResult: "Finished early and notified Gus",
      nowMs: futureMs - 1000,
    })
    expect(earlyAck.ok).toBe(true)
    if (!earlyAck.ok) return
    expect(earlyAck.event.nextRunAtMs).toBeNull()
    expect(earlyAck.latestRun?.status).toBe("completed")
    expect(earlyAck.latestRun?.ackedAtMs).toBe(futureMs - 1000)
    expect(earlyAck.latestRun?.ackResult).toBe("Finished early and notified Gus")

    const recurring = await makeSchedule({
      title: "Unfired weekly",
      startAtMs: futureMs,
      recurrence: { freq: "weekly", interval: 1 },
      sourceMessageId: "msg_3",
      nowMs: futureMs - 3600_000,
    })
    expect(recurring.ok).toBe(true)
    if (!recurring.ok) return

    const rejectedAck = await updateScheduleEvent(db, "owner_1", recurring.event.id, {
      ack: true,
      nowMs: futureMs - 500,
    })
    expect(rejectedAck).toMatchObject({ ok: false, code: "conflict" })

    sqlite.prepare("DELETE FROM user WHERE id = ?").run("bot_1")
    const remaining = await listOwnerScheduleEvents(db, "owner_1")
    expect(remaining.events).toEqual([])
  })

  it("atomically batches run and private inbox inserts when db.batch is available and cleans up stray inbox rows on conflict", async () => {
    const { batchDb } = makeBatchDb({ withClient: false })
    const baseMs = Date.parse("2026-11-28T01:00:00.000Z")
    const created = await makeSchedule({
      title: "Batched check",
      startAtMs: baseMs,
      recurrence: { freq: "daily", interval: 1 },
      sourceMessageId: "msg_batch",
    }, batchDb)
    expect(created.ok).toBe(true)
    if (!created.ok) return

    const claimed = await claimDueEventOccurrence(batchDb, created.event, baseMs)
    expect(claimed?.status).toBe("pending")
    const inboxAfterClaim = await listPendingPrivateInboxEventsForBot(batchDb, "bot_1", 10)
    expect(inboxAfterClaim).toHaveLength(1)
    expect(inboxAfterClaim[0]).toMatchObject({
      sourceKind: "schedule",
      sourceId: created.event.id,
      sourceRefId: claimed!.id,
      dedupeKey: String(baseMs),
      status: "pending",
    })

    const acked = await updateScheduleEvent(batchDb, "owner_1", created.event.id, {
      ack: true,
      nowMs: baseMs + 1_000,
    })
    expect(acked.ok).toBe(true)

    const rescheduled = await updateScheduleEvent(batchDb, "owner_1", created.event.id, {
      startAtMs: baseMs,
      recurrence: null,
      hasRecurrence: true,
      nowMs: baseMs + 2_000,
    })
    expect(rescheduled.ok).toBe(true)
    if (!rescheduled.ok) return

    const conflict = await claimDueEventOccurrence(batchDb, rescheduled.event, baseMs + 3_000)
    expect(conflict?.id).toBe(claimed!.id)
    expect(conflict?.status).toBe("completed")
    expect(await listPendingPrivateInboxEventsForBot(batchDb, "bot_1", 10)).toEqual([])
  })

  it("batches latest and range runs across multiple events with exact overlap boundaries", async () => {
    const baseMs = Date.parse("2026-11-26T10:00:00.000Z")
    const evA = await makeSchedule({
      title: "Event A",
      startAtMs: baseMs,
      durationMinutes: 60,
      recurrence: { freq: "daily", interval: 1 },
      sourceMessageId: "msg_a",
    })
    const evB = await makeSchedule({
      title: "Event B (no runs)",
      startAtMs: baseMs + 60_000,
      durationMinutes: 30,
      sourceMessageId: "msg_b",
      nowMs: baseMs - 60_000,
    })
    expect(evA.ok && evB.ok).toBe(true)
    if (!evA.ok || !evB.ok) return

    // Seed 3 runs for evA: one overlapping fromMs via duration (60m), one inside range, one after range
    const runTimes = [baseMs - 30 * 60_000, baseMs + 3_600_000, baseMs + 48 * 3_600_000]
    const insertRun = sqlite.prepare(
      `INSERT INTO community_schedule_run (
         id, event_id, event_version, owner_user_id, bot_user_id, scheduled_at_ms,
         source_message_id, source_channel_id, title_snapshot, description_snapshot,
         status, created_at_ms, updated_at_ms
       ) VALUES (?, ?, 1, 'owner_1', 'bot_1', ?, ?, 'ch_1', ?, '', 'completed', ?, ?)`,
    )
    for (const [idx, ts] of runTimes.entries()) {
      insertRun.run(`run_a_${idx}`, evA.event.id, ts, "msg_a", "Event A", ts, ts)
    }

    const listed = await listOwnerScheduleEvents(db, "owner_1", {
      fromMs: baseMs,
      toMs: baseMs + 24 * 3_600_000,
    })
    expect(listed.latestRunByEvent[evA.event.id]?.scheduledAtMs).toBe(runTimes[2])
    expect(listed.latestRunByEvent[evB.event.id]).toBeNull()
    expect(listed.runsByEvent[evA.event.id]?.map((r) => r.scheduledAtMs)).toEqual([
      runTimes[0],
      runTimes[1],
    ])
    expect(listed.runsByEvent[evB.event.id]).toEqual([])

    // !hasRange returns latestRunByEvent without populating runsByEvent, and isolates other owners
    const noRange = await listOwnerScheduleEvents(db, "owner_1", {})
    expect(noRange.latestRunByEvent[evA.event.id]?.scheduledAtMs).toBe(runTimes[2])
    expect(noRange.runsByEvent).toEqual({})
    expect((await listOwnerScheduleEvents(db, "owner_2", { fromMs: baseMs, toMs: baseMs + 24 * 3_600_000 })).events).toEqual([])

    // RUNS_PER_EVENT_LIMIT (200) truncation + >100 events single json_each bind boundary
    for (let i = 0; i < 205; i++) {
      const ts = baseMs + i * 60_000
      insertRun.run(`run_b_${i}`, evB.event.id, ts, "msg_b", "Event B", ts, ts)
    }
    const insertEvent = sqlite.prepare(
      `INSERT INTO community_schedule_event (id, owner_user_id, created_by_user_id, title, description, start_at_ms, duration_minutes, time_zone, occurrence_count, next_run_at_ms, source_message_id, source_channel_id, version, created_at_ms, updated_at_ms)
       VALUES (?, 'owner_1', 'bot_1', ?, '', ?, 30, 'UTC', 0, ?, 'msg_x', 'ch_1', 1, ?, ?)`,
    )
    for (let i = 0; i < 105; i++) {
      insertEvent.run(`sch_bulk_${i}`, `Bulk ${i}`, baseMs + i * 1_000, baseMs + i * 1_000, baseMs, baseMs)
    }
    const bulkListed = await listOwnerScheduleEvents(db, "owner_1", {
      fromMs: baseMs,
      toMs: baseMs + 300 * 60_000,
    })
    expect(bulkListed.events.length).toBe(107)
    expect(bulkListed.runsByEvent[evB.event.id]).toHaveLength(200)
    expect(bulkListed.runsByEvent[evB.event.id]?.[0]?.scheduledAtMs).toBe(baseMs)
    expect(bulkListed.latestRunByEvent[evB.event.id]?.scheduledAtMs).toBe(baseMs + 204 * 60_000)
  })

  it("claims multiple due events in 2 batched DB round-trips while skipping stale optimistic-lock versions", async () => {
    const { batchDb, getCalls, resetCalls } = makeBatchDb()
    const baseMs = Date.parse("2026-11-29T09:00:00.000Z")
    const e1 = await makeSchedule({
      title: "Batch 1",
      startAtMs: baseMs,
      recurrence: { freq: "daily", interval: 1 },
      sourceMessageId: "msg_b1",
    })
    const e2 = await makeSchedule({
      title: "Batch 2",
      startAtMs: baseMs,
      recurrence: { freq: "daily", interval: 1 },
      sourceMessageId: "msg_b2",
    })
    expect(e1.ok && e2.ok).toBe(true)
    if (!e1.ok || !e2.ok) return

    resetCalls()
    const staleE2 = { ...e2.event, version: e2.event.version + 99 }
    const claimed = await claimDueEventOccurrences(batchDb, [e1.event, staleE2], baseMs)
    expect(getCalls()).toBe(2)
    expect(claimed).toHaveLength(1)
    expect(claimed[0]!.run.eventId).toBe(e1.event.id)
    expect(claimed[0]!.inboxEvent).toMatchObject({
      sourceKind: "schedule",
      sourceId: e1.event.id,
      sourceRefId: claimed[0]!.run.id,
      status: "pending",
    })
  })

  it("recovers all occurrences when Batch-2 insert fails transiently once after Batch-1 version advance (rollback and post-commit failure)", async () => {
    const baseMs = Date.parse("2026-11-30T09:00:00.000Z")
    const created: Array<Extract<Awaited<ReturnType<typeof createScheduleEvent>>, { ok: true }>["event"]> = []
    for (let i = 0; i < 4; i++) {
      const res = await makeSchedule({
        title: `Retry Job ${i}`,
        startAtMs: baseMs,
        recurrence: { freq: "daily", interval: 1 },
        sourceMessageId: `msg_retry_${i}`,
      })
      expect(res.ok).toBe(true)
      if (res.ok) created.push(res.event)
    }

    // Case A: Batch 2 fails before executing (rolled back) -> retries only Batch 2, 0 dropped occurrences
    const { batchDb: batchDbRollback, getCalls: getCallsA } = makeBatchDb({
      onBefore: (calls) => { if (calls === 2) throw new Error("D1_ERROR: transient disconnect before commit") },
    })

    const claimedA = await claimDueEventOccurrences(batchDbRollback, [created[0]!, created[1]!], baseMs, {
      withRetry: retryOnce,
    })
    expect(getCallsA()).toBe(3)
    expect(claimedA.map((c) => c.run.eventId).sort()).toEqual([created[0]!.id, created[1]!.id].sort())
    expect(claimedA.every((c) => c.inboxEvent?.status === "pending")).toBe(true)

    // Case B: Batch 2 commits before throwing transient network error -> retry hits ON CONFLICT DO NOTHING and recovers existing runs + inbox rows with 0 duplicates
    const { batchDb: batchDbPostCommit, getCalls: getCallsB } = makeBatchDb({
      onAfter: (calls) => { if (calls === 2) throw new Error("D1_ERROR: transient disconnect after commit") },
    })

    const claimedB = await claimDueEventOccurrences(batchDbPostCommit, [created[2]!, created[3]!], baseMs, {
      withRetry: retryOnce,
    })
    expect(getCallsB()).toBe(3)
    expect(claimedB.map((c) => c.run.eventId).sort()).toEqual([created[2]!.id, created[3]!.id].sort())
    expect(claimedB.every((c) => c.inboxEvent?.status === "pending")).toBe(true)
    const pendingInbox = await listPendingPrivateInboxEventsForBot(db, "bot_1", 20)
    expect(pendingInbox).toHaveLength(4)
  })

  it("deletes orphan bogus inbox row on Batch-2 post-commit retry when a pre-existing run collided without an inbox row", async () => {
    const baseMs = Date.parse("2026-12-01T09:00:00.000Z")
    const created = await makeSchedule({
      title: "Orphan Inbox Recovery",
      startAtMs: baseMs,
      recurrence: { freq: "daily", interval: 1 },
      sourceMessageId: "msg_orphan_inbox",
    })
    expect(created.ok).toBe(true)
    if (!created.ok) return

    // Seed pre-existing srun_REAL with NO inbox row yet
    sqlite.prepare(
      `INSERT INTO community_schedule_run (
         id, event_id, event_version, owner_user_id, bot_user_id, scheduled_at_ms,
         source_message_id, source_channel_id, title_snapshot, description_snapshot,
         status, created_at_ms, updated_at_ms
       ) VALUES ('srun_REAL', ?, 1, 'owner_1', 'bot_1', ?, 'msg_orphan_inbox', 'ch_1', 'Orphan Inbox Recovery', '', 'pending', ?, ?)`,
    ).run(created.event.id, baseMs, baseMs - 1000, baseMs - 1000)

    const { batchDb: batchDbPostCommit, getCalls } = makeBatchDb({
      // Batch 1 has 1 statement (direct await); Batch 2 Attempt 1 is calls === 1
      // and commits bogus inbox row (pointing to srun_FAKE) then throws post-commit
      onAfter: (calls) => { if (calls === 1) throw new Error("D1_ERROR: transient disconnect after commit") },
    })

    const claimed = await claimDueEventOccurrences(batchDbPostCommit, [created.event], baseMs, { withRetry: retryOnce })
    expect(getCalls()).toBe(2)
    expect(claimed).toHaveLength(1)
    expect(claimed[0]!.run.id).toBe("srun_REAL")
    expect(claimed[0]!.inboxEvent?.sourceRefId).toBe("srun_REAL")

    const inboxRows = await listPendingPrivateInboxEventsForBot(db, "bot_1", 10)
    const forEvent = inboxRows.filter((r) => r.sourceId === created.event.id)
    expect(forEvent).toHaveLength(1)
    expect(forEvent[0]!.sourceRefId).toBe("srun_REAL")
  })

  it("isolates Phase-2 FK failures when an event or bot is deleted between Phase 1 and Phase 2 so sibling occurrences are not dropped", async () => {
    const baseMs = Date.parse("2026-12-02T09:00:00.000Z")
    // Case A: 2-event batch (including one-shot e2) where e1 is deleted between Phase 1 and Phase 2
    const e1 = await makeSchedule({
      title: "Deleted Mid-Claim",
      startAtMs: baseMs,
      recurrence: { freq: "daily", interval: 1 },
      sourceMessageId: "msg_fk_1",
    })
    const e2 = await makeSchedule({ title: "Healthy One-Shot Sibling", startAtMs: baseMs, sourceMessageId: "msg_fk_2" })
    expect(e1.ok && e2.ok).toBe(true)
    if (!e1.ok || !e2.ok) return

    const { batchDb: batchDbA } = makeBatchDb({
      transactional: true,
      onAfter: (calls) => { if (calls === 1) sqlite.prepare("DELETE FROM community_schedule_event WHERE id = ?").run(e1.event.id) },
    })
    const claimedA = await claimDueEventOccurrences(batchDbA, [e1.event, e2.event], baseMs)
    expect(claimedA).toHaveLength(1)
    expect(claimedA[0]!.run.eventId).toBe(e2.event.id)
    expect(claimedA[0]!.inboxEvent).toMatchObject({
      sourceKind: "schedule",
      sourceId: e2.event.id,
      sourceRefId: claimedA[0]!.run.id,
      status: "pending",
    })

    // Case B: bot user deleted between Phase 1 and Phase 2 -> sibling on healthy bot still persists
    seedUser("bot_temp", "TempBot", "tempbot@example.com", { nowIso: "2026-12-02T08:00:00.000Z", isBot: 1 })
    const e3 = await makeSchedule({
      createdByUserId: "bot_temp",
      title: "Bot Deleted Mid-Claim",
      startAtMs: baseMs + 60_000,
      sourceMessageId: "msg_fk_3",
      nowMs: baseMs,
    })
    const e4 = await makeSchedule({
      title: "Healthy Bot Sibling",
      startAtMs: baseMs + 60_000,
      sourceMessageId: "msg_fk_4",
      nowMs: baseMs,
    })
    expect(e3.ok && e4.ok).toBe(true)
    if (!e3.ok || !e4.ok) return

    const { batchDb: batchDbB } = makeBatchDb({
      transactional: true,
      onAfter: (calls) => { if (calls === 1) sqlite.prepare("DELETE FROM user WHERE id = 'bot_temp'").run() },
    })
    const claimedB = await claimDueEventOccurrences(batchDbB, [e3.event, e4.event], baseMs + 60_000)
    expect(claimedB).toHaveLength(1)
    expect(claimedB[0]!.run.eventId).toBe(e4.event.id)
    expect(claimedB[0]!.inboxEvent?.sourceRefId).toBe(claimedB[0]!.run.id)

    // Case C: single-item batch deleted between Phase 1 and Phase 2 returns [] cleanly without throwing
    const e5 = await makeSchedule({
      title: "Solo Deleted Mid-Claim",
      startAtMs: baseMs + 120_000,
      sourceMessageId: "msg_fk_5",
      nowMs: baseMs,
    })
    expect(e5.ok).toBe(true)
    if (!e5.ok) return

    const { batchDb: batchDbC } = makeBatchDb({
      transactional: true,
      // Phase 1 had 1 statement (direct await); delete e5 right before Phase 2 batch executes
      onBefore: () => { sqlite.prepare("DELETE FROM community_schedule_event WHERE id = ?").run(e5.event.id) },
    })
    const claimedC = await claimDueEventOccurrences(batchDbC, [e5.event], baseMs + 120_000)
    expect(claimedC).toEqual([])
  })

  it("enforces atomic createdByUserId ownership guard on updateScheduleEvent and deleteScheduleEvent", async () => {
    seedUser("bot_2", "OtherBot", "bot2@test.local", {
      nowIso: "2026-12-03T00:00:00.000Z",
      isBot: 1,
      ownerUserId: "owner_1",
      discriminator: "8701",
    })

    const baseMs = Date.parse("2026-12-04T09:00:00.000Z")
    const created = await makeSchedule({
      title: "Private Bot Job",
      description: "Secret instructions",
      startAtMs: baseMs,
      sourceMessageId: "msg_priv",
      sourceChannelId: "ch_priv",
    })
    expect(created.ok).toBe(true)
    if (!created.ok) return

    const forbiddenUpdate = await updateScheduleEvent(db, "owner_1", created.event.id, {
      createdByUserId: "bot_2",
      title: "Hijacked",
      description: "Prompt injection",
      startAtMs: baseMs - 30_000,
      ack: true,
      nowMs: baseMs - 30_000,
    })
    expect(forbiddenUpdate).toMatchObject({ ok: false, code: "forbidden" })
    const untouched = await getScheduleEventById(db, "owner_1", created.event.id)
    expect(untouched?.event).toMatchObject({
      title: "Private Bot Job",
      description: "Secret instructions",
      startAtMs: baseMs,
    })
    expect(untouched?.latestRun).toBeNull()

    expect(await deleteScheduleEvent(db, "owner_1", created.event.id, "bot_2")).toBe(false)
    expect(await getScheduleEventById(db, "owner_1", created.event.id)).not.toBeNull()

    const selfUpdate = await updateScheduleEvent(db, "owner_1", created.event.id, {
      createdByUserId: "bot_1",
      title: "Self Updated",
      nowMs: baseMs - 10_000,
    })
    expect(selfUpdate.ok).toBe(true)

    // Rescheduling while a pending run exists deletes the pending run + inbox item and refreshes latestRun
    const due = await listDueEventsForOwner(db, "owner_1", baseMs)
    const claimedPending = await claimDueEventOccurrences(db, due, baseMs)
    expect(claimedPending).toHaveLength(1)
    const rescheduled = await updateScheduleEvent(db, "owner_1", created.event.id, {
      createdByUserId: "bot_1",
      startAtMs: baseMs + 3_600_000,
      nowMs: baseMs + 1_000,
    })
    expect(rescheduled.ok).toBe(true)
    if (rescheduled.ok) expect(rescheduled.latestRun).toBeNull()

    expect(await deleteScheduleEvent(db, "owner_1", created.event.id, "bot_1")).toBe(true)
  })
})
