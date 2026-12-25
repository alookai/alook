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

  beforeEach(() => {
    sqlite = createMigratedSqlite()
    db = drizzle(sqlite, { schema }) as unknown as Database
    const nowIso = "2026-11-25T00:00:00.000Z"
    sqlite.prepare(
      `INSERT INTO user (id, name, email, emailVerified, avatarVersion, createdAt, updatedAt, isBot, ownerUserId, discriminator)
       VALUES (?, ?, ?, 1, 0, ?, ?, ?, ?, ?)`,
    ).run("owner_1", "gus", "gus@test.local", nowIso, nowIso, 0, null, "1813")
    sqlite.prepare(
      `INSERT INTO user (id, name, email, emailVerified, avatarVersion, createdAt, updatedAt, isBot, ownerUserId, discriminator)
       VALUES (?, ?, ?, 1, 0, ?, ?, ?, ?, ?)`,
    ).run("bot_1", "Elwira", "bot1@test.local", nowIso, nowIso, 1, "owner_1", "8700")
    sqlite.prepare(
      `INSERT INTO user (id, name, email, emailVerified, avatarVersion, createdAt, updatedAt, isBot, ownerUserId, discriminator)
       VALUES (?, ?, ?, 1, 0, ?, ?, ?, ?, ?)`,
    ).run("owner_2", "other", "other@test.local", nowIso, nowIso, 0, null, "9999")
  })

  afterEach(() => sqlite.close())

  it("supports create, list, get, update metadata/schedule, claim, status transition, ack, delete, and owner isolation", async () => {
    const baseMs = Date.parse("2026-11-26T01:00:00.000Z")
    const created = await createScheduleEvent(db, {
      ownerUserId: "owner_1",
      createdByUserId: "bot_1",
      title: "Daily check",
      description: "Initial instructions",
      startAtMs: baseMs,
      durationMinutes: 30,
      timeZone: "UTC",
      recurrence: { freq: "daily", interval: 1 },
      sourceMessageId: "msg_1",
      sourceChannelId: "ch_1",
      nowMs: baseMs - 60_000,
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
    const oneTime = await createScheduleEvent(db, {
      ownerUserId: "owner_1",
      createdByUserId: "bot_1",
      title: "One-off reminder",
      startAtMs: futureMs,
      timeZone: "UTC",
      recurrence: null,
      sourceMessageId: "msg_2",
      sourceChannelId: "ch_1",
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

    const recurring = await createScheduleEvent(db, {
      ownerUserId: "owner_1",
      createdByUserId: "bot_1",
      title: "Unfired weekly",
      startAtMs: futureMs,
      timeZone: "UTC",
      recurrence: { freq: "weekly", interval: 1 },
      sourceMessageId: "msg_3",
      sourceChannelId: "ch_1",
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
    const batchDb = Object.assign(Object.create(Object.getPrototypeOf(db)), db, {
      batch: async (items: Array<PromiseLike<unknown>>) => {
        const results: unknown[] = []
        for (const item of items) {
          results.push(await item)
        }
        return results
      },
    }) as Database

    const baseMs = Date.parse("2026-11-28T01:00:00.000Z")
    const created = await createScheduleEvent(batchDb, {
      ownerUserId: "owner_1",
      createdByUserId: "bot_1",
      title: "Batched check",
      startAtMs: baseMs,
      timeZone: "UTC",
      recurrence: { freq: "daily", interval: 1 },
      sourceMessageId: "msg_batch",
      sourceChannelId: "ch_1",
      nowMs: baseMs - 60_000,
    })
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
    const evA = await createScheduleEvent(db, {
      ownerUserId: "owner_1",
      createdByUserId: "bot_1",
      title: "Event A",
      startAtMs: baseMs,
      durationMinutes: 60,
      timeZone: "UTC",
      recurrence: { freq: "daily", interval: 1 },
      sourceMessageId: "msg_a",
      sourceChannelId: "ch_1",
      nowMs: baseMs - 60_000,
    })
    const evB = await createScheduleEvent(db, {
      ownerUserId: "owner_1",
      createdByUserId: "bot_1",
      title: "Event B (no runs)",
      startAtMs: baseMs + 60_000,
      durationMinutes: 30,
      timeZone: "UTC",
      recurrence: null,
      sourceMessageId: "msg_b",
      sourceChannelId: "ch_1",
      nowMs: baseMs - 60_000,
    })
    expect(evA.ok && evB.ok).toBe(true)
    if (!evA.ok || !evB.ok) return

    // Seed 3 runs for evA: one overlapping fromMs via duration (60m), one inside range, one after range
    const runTimes = [baseMs - 30 * 60_000, baseMs + 3_600_000, baseMs + 48 * 3_600_000]
    for (const [idx, ts] of runTimes.entries()) {
      sqlite.prepare(
        `INSERT INTO community_schedule_run (id, event_id, event_version, owner_user_id, bot_user_id, scheduled_at_ms, source_message_id, source_channel_id, title_snapshot, description_snapshot, status, created_at_ms, updated_at_ms)
         VALUES (?, ?, 1, 'owner_1', 'bot_1', ?, 'msg_a', 'ch_1', 'Event A', '', 'completed', ?, ?)`,
      ).run(`run_a_${idx}`, evA.event.id, ts, ts, ts)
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
    const insertRun = sqlite.prepare(
      `INSERT INTO community_schedule_run (id, event_id, event_version, owner_user_id, bot_user_id, scheduled_at_ms, source_message_id, source_channel_id, title_snapshot, description_snapshot, status, created_at_ms, updated_at_ms)
       VALUES (?, ?, 1, 'owner_1', 'bot_1', ?, 'msg_b', 'ch_1', 'Event B', '', 'completed', ?, ?)`,
    )
    for (let i = 0; i < 205; i++) {
      const ts = baseMs + i * 60_000
      insertRun.run(`run_b_${i}`, evB.event.id, ts, ts, ts)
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
    let batchCalls = 0
    const batchDb = Object.assign(Object.create(Object.getPrototypeOf(db)), db, {
      $client: { batch: () => {} },
      async batch(statements: readonly PromiseLike<unknown>[]) {
        batchCalls += 1
        const results: unknown[] = []
        for (const stmt of statements) results.push(await stmt)
        return results
      },
    }) as Database

    const baseMs = Date.parse("2026-11-29T09:00:00.000Z")
    const e1 = await createScheduleEvent(db, {
      ownerUserId: "owner_1",
      createdByUserId: "bot_1",
      title: "Batch 1",
      startAtMs: baseMs,
      timeZone: "UTC",
      recurrence: { freq: "daily", interval: 1 },
      sourceMessageId: "msg_b1",
      sourceChannelId: "ch_1",
      nowMs: baseMs - 60_000,
    })
    const e2 = await createScheduleEvent(db, {
      ownerUserId: "owner_1",
      createdByUserId: "bot_1",
      title: "Batch 2",
      startAtMs: baseMs,
      timeZone: "UTC",
      recurrence: { freq: "daily", interval: 1 },
      sourceMessageId: "msg_b2",
      sourceChannelId: "ch_1",
      nowMs: baseMs - 60_000,
    })
    expect(e1.ok && e2.ok).toBe(true)
    if (!e1.ok || !e2.ok) return

    batchCalls = 0
    const staleE2 = { ...e2.event, version: e2.event.version + 99 }
    const claimed = await claimDueEventOccurrences(batchDb, [e1.event, staleE2], baseMs)
    expect(batchCalls).toBe(2)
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
      const res = await createScheduleEvent(db, {
        ownerUserId: "owner_1",
        createdByUserId: "bot_1",
        title: `Retry Job ${i}`,
        startAtMs: baseMs,
        timeZone: "UTC",
        recurrence: { freq: "daily", interval: 1 },
        sourceMessageId: `msg_retry_${i}`,
        sourceChannelId: "ch_1",
        nowMs: baseMs - 60_000,
      })
      expect(res.ok).toBe(true)
      if (res.ok) created.push(res.event)
    }

    const retryOnce = async <T>(op: () => Promise<T>): Promise<T> => {
      try {
        return await op()
      } catch {
        return await op()
      }
    }

    // Case A: Batch 2 fails before executing (rolled back) -> retries only Batch 2, 0 dropped occurrences
    let callsA = 0
    const batchDbRollback = Object.assign(Object.create(Object.getPrototypeOf(db)), db, {
      $client: { batch: () => {} },
      async batch(statements: readonly PromiseLike<unknown>[]) {
        callsA += 1
        if (callsA === 2) throw new Error("D1_ERROR: transient disconnect before commit")
        const results: unknown[] = []
        for (const stmt of statements) results.push(await stmt)
        return results
      },
    }) as Database

    const claimedA = await claimDueEventOccurrences(batchDbRollback, [created[0]!, created[1]!], baseMs, {
      withRetry: retryOnce,
    })
    expect(callsA).toBe(3)
    expect(claimedA.map((c) => c.run.eventId).sort()).toEqual([created[0]!.id, created[1]!.id].sort())
    expect(claimedA.every((c) => c.inboxEvent?.status === "pending")).toBe(true)

    // Case B: Batch 2 commits before throwing transient network error -> retry hits ON CONFLICT DO NOTHING and recovers existing runs + inbox rows with 0 duplicates
    let callsB = 0
    const batchDbPostCommit = Object.assign(Object.create(Object.getPrototypeOf(db)), db, {
      $client: { batch: () => {} },
      async batch(statements: readonly PromiseLike<unknown>[]) {
        callsB += 1
        const results: unknown[] = []
        for (const stmt of statements) results.push(await stmt)
        if (callsB === 2) throw new Error("D1_ERROR: transient disconnect after commit")
        return results
      },
    }) as Database

    const claimedB = await claimDueEventOccurrences(batchDbPostCommit, [created[2]!, created[3]!], baseMs, {
      withRetry: retryOnce,
    })
    expect(callsB).toBe(3)
    expect(claimedB.map((c) => c.run.eventId).sort()).toEqual([created[2]!.id, created[3]!.id].sort())
    expect(claimedB.every((c) => c.inboxEvent?.status === "pending")).toBe(true)
    const pendingInbox = await listPendingPrivateInboxEventsForBot(db, "bot_1", 20)
    expect(pendingInbox).toHaveLength(4)
  })

  it("deletes orphan bogus inbox row on Batch-2 post-commit retry when a pre-existing run collided without an inbox row", async () => {
    const baseMs = Date.parse("2026-12-01T09:00:00.000Z")
    const created = await createScheduleEvent(db, {
      ownerUserId: "owner_1",
      createdByUserId: "bot_1",
      title: "Orphan Inbox Recovery",
      startAtMs: baseMs,
      timeZone: "UTC",
      recurrence: { freq: "daily", interval: 1 },
      sourceMessageId: "msg_orphan_inbox",
      sourceChannelId: "ch_1",
      nowMs: baseMs - 60_000,
    })
    expect(created.ok).toBe(true)
    if (!created.ok) return

    // Seed pre-existing srun_REAL with NO inbox row yet
    sqlite.prepare(
      `INSERT INTO community_schedule_run (id, event_id, event_version, owner_user_id, bot_user_id, scheduled_at_ms, source_message_id, source_channel_id, title_snapshot, description_snapshot, status, created_at_ms, updated_at_ms)
       VALUES ('srun_REAL', ?, 1, 'owner_1', 'bot_1', ?, 'msg_orphan_inbox', 'ch_1', 'Orphan Inbox Recovery', '', 'pending', ?, ?)`,
    ).run(created.event.id, baseMs, baseMs - 1000, baseMs - 1000)

    let batchCalls = 0
    const batchDbPostCommit = Object.assign(Object.create(Object.getPrototypeOf(db)), db, {
      $client: { batch: () => {} },
      async batch(statements: readonly PromiseLike<unknown>[]) {
        batchCalls += 1
        const results: unknown[] = []
        for (const stmt of statements) results.push(await stmt)
        // Batch 1 has 1 statement (direct await); Batch 2 Attempt 1 is batchCalls === 1
        // and commits bogus inbox row (pointing to srun_FAKE) then throws post-commit
        if (batchCalls === 1) throw new Error("D1_ERROR: transient disconnect after commit")
        return results
      },
    }) as Database

    const claimed = await claimDueEventOccurrences(batchDbPostCommit, [created.event], baseMs, {
      withRetry: async (op) => {
        try { return await op() } catch { return await op() }
      },
    })
    expect(batchCalls).toBe(2)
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
    const e1 = await createScheduleEvent(db, {
      ownerUserId: "owner_1",
      createdByUserId: "bot_1",
      title: "Deleted Mid-Claim",
      startAtMs: baseMs,
      timeZone: "UTC",
      recurrence: { freq: "daily", interval: 1 },
      sourceMessageId: "msg_fk_1",
      sourceChannelId: "ch_1",
      nowMs: baseMs - 60_000,
    })
    const e2 = await createScheduleEvent(db, {
      ownerUserId: "owner_1",
      createdByUserId: "bot_1",
      title: "Healthy One-Shot Sibling",
      startAtMs: baseMs,
      timeZone: "UTC",
      recurrence: null,
      sourceMessageId: "msg_fk_2",
      sourceChannelId: "ch_1",
      nowMs: baseMs - 60_000,
    })
    expect(e1.ok && e2.ok).toBe(true)
    if (!e1.ok || !e2.ok) return

    // Transactional D1-like batch mock: deletes e1 immediately after Phase 1 commits
    const makeTransactionalBatchDb = (onAfterBatch1: () => void) => {
      let calls = 0
      return Object.assign(Object.create(Object.getPrototypeOf(db)), db, {
        $client: { batch: () => {} },
        async batch(statements: readonly PromiseLike<unknown>[]) {
          calls += 1
          sqlite.exec("BEGIN")
          const results: unknown[] = []
          try {
            for (const stmt of statements) results.push(await stmt)
            sqlite.exec("COMMIT")
          } catch (err) {
            sqlite.exec("ROLLBACK")
            throw err
          }
          if (calls === 1) onAfterBatch1()
          return results
        },
      }) as Database
    }

    const batchDbA = makeTransactionalBatchDb(() => {
      sqlite.prepare("DELETE FROM community_schedule_event WHERE id = ?").run(e1.event.id)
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
    const nowIso = "2026-12-02T08:00:00.000Z"
    sqlite.prepare(
      "INSERT INTO user (id, name, email, emailVerified, avatarVersion, createdAt, updatedAt, isBot) VALUES ('bot_temp', 'TempBot', 'tempbot@example.com', 1, 0, ?, ?, 1)",
    ).run(nowIso, nowIso)
    const e3 = await createScheduleEvent(db, {
      ownerUserId: "owner_1",
      createdByUserId: "bot_temp",
      title: "Bot Deleted Mid-Claim",
      startAtMs: baseMs + 60_000,
      timeZone: "UTC",
      recurrence: null,
      sourceMessageId: "msg_fk_3",
      sourceChannelId: "ch_1",
      nowMs: baseMs,
    })
    const e4 = await createScheduleEvent(db, {
      ownerUserId: "owner_1",
      createdByUserId: "bot_1",
      title: "Healthy Bot Sibling",
      startAtMs: baseMs + 60_000,
      timeZone: "UTC",
      recurrence: null,
      sourceMessageId: "msg_fk_4",
      sourceChannelId: "ch_1",
      nowMs: baseMs,
    })
    expect(e3.ok && e4.ok).toBe(true)
    if (!e3.ok || !e4.ok) return

    const batchDbB = makeTransactionalBatchDb(() => {
      sqlite.prepare("DELETE FROM user WHERE id = 'bot_temp'").run()
    })
    const claimedB = await claimDueEventOccurrences(batchDbB, [e3.event, e4.event], baseMs + 60_000)
    expect(claimedB).toHaveLength(1)
    expect(claimedB[0]!.run.eventId).toBe(e4.event.id)
    expect(claimedB[0]!.inboxEvent?.sourceRefId).toBe(claimedB[0]!.run.id)

    // Case C: single-item batch deleted between Phase 1 and Phase 2 returns [] cleanly without throwing
    const e5 = await createScheduleEvent(db, {
      ownerUserId: "owner_1",
      createdByUserId: "bot_1",
      title: "Solo Deleted Mid-Claim",
      startAtMs: baseMs + 120_000,
      timeZone: "UTC",
      recurrence: null,
      sourceMessageId: "msg_fk_5",
      sourceChannelId: "ch_1",
      nowMs: baseMs,
    })
    expect(e5.ok).toBe(true)
    if (!e5.ok) return

    const batchDbC = Object.assign(Object.create(Object.getPrototypeOf(db)), db, {
      $client: { batch: () => {} },
      async batch(statements: readonly PromiseLike<unknown>[]) {
        // Phase 1 had 1 statement (direct await); delete e5 right before Phase 2 batch executes
        sqlite.prepare("DELETE FROM community_schedule_event WHERE id = ?").run(e5.event.id)
        sqlite.exec("BEGIN")
        const results: unknown[] = []
        try {
          for (const stmt of statements) results.push(await stmt)
          sqlite.exec("COMMIT")
        } catch (err) {
          sqlite.exec("ROLLBACK")
          throw err
        }
        return results
      },
    }) as Database
    const claimedC = await claimDueEventOccurrences(batchDbC, [e5.event], baseMs + 120_000)
    expect(claimedC).toEqual([])
  })

  it("enforces atomic createdByUserId ownership guard on updateScheduleEvent and deleteScheduleEvent", async () => {
    const nowIso = "2026-12-03T00:00:00.000Z"
    sqlite.prepare(
      `INSERT INTO user (id, name, email, emailVerified, avatarVersion, createdAt, updatedAt, isBot, ownerUserId, discriminator)
       VALUES (?, ?, ?, 1, 0, ?, ?, 1, 'owner_1', '8701')`,
    ).run("bot_2", "OtherBot", "bot2@test.local", nowIso, nowIso)

    const baseMs = Date.parse("2026-12-04T09:00:00.000Z")
    const created = await createScheduleEvent(db, {
      ownerUserId: "owner_1",
      createdByUserId: "bot_1",
      title: "Private Bot Job",
      description: "Secret instructions",
      startAtMs: baseMs,
      timeZone: "UTC",
      recurrence: null,
      sourceMessageId: "msg_priv",
      sourceChannelId: "ch_priv",
      nowMs: baseMs - 60_000,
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
