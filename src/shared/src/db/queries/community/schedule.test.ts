import { readFileSync, readdirSync } from "node:fs"
import { resolve } from "node:path"
import Sqlite from "better-sqlite3"
import { drizzle } from "drizzle-orm/better-sqlite3"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import * as coreSchema from "../../schema"
import * as communitySchema from "../../community-schema"
import * as machineSchema from "../../community-machine-schema"
import * as scheduleSchema from "../../community-schedule-schema"
import * as privateInboxSchema from "../../community-bot-private-inbox-schema"
import type { Database } from "../.."
import { listPendingPrivateInboxEventsForBot } from "./bot-private-inbox"
import {
  claimDueEventOccurrence,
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
const migrationsDir = resolve(import.meta.dirname, "../../../../../web/migrations")

function createMigratedSqlite(): Sqlite.Database {
  const sqlite = new Sqlite(":memory:")
  sqlite.pragma("foreign_keys = ON")
  const files = readdirSync(migrationsDir).filter((f) => f.endsWith(".sql")).sort()
  for (const file of files) {
    sqlite.exec(readFileSync(resolve(migrationsDir, file), "utf8"))
  }
  return sqlite
}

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
})
