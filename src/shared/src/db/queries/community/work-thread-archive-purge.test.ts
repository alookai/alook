import { readFileSync, readdirSync } from "node:fs"
import { resolve } from "node:path"
import Sqlite from "better-sqlite3"
import { drizzle } from "drizzle-orm/better-sqlite3"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { WORK_THREAD_AUTO_ARCHIVE_TTL_HOURS, WORK_THREAD_AUTO_ARCHIVE_TTL_MS } from "../../../community/work-threads"
import * as coreSchema from "../../schema"
import * as communitySchema from "../../community-schema"
import * as workThreadsSchema from "../../work-threads-schema"
import type { Database } from "../.."
import { deleteChannelWithMedia } from "./delete-media"
import {
  autoArchiveInactiveWorkThread,
  listExpiredArchivedWorkThreads,
  listInactiveWorkThreadsForAutoArchive,
  updateWorkThreadMeta,
} from "./work-thread"

const schema = { ...coreSchema, ...communitySchema, ...workThreadsSchema }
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

function createD1LikeDb(sqlite: Sqlite.Database): Database {
  const base = drizzle(sqlite, { schema }) as unknown as Database & {
    batch?: (queries: Array<{ toSQL: () => { sql: string; params: unknown[] } }>) => Promise<unknown[]>
  }
  // Emulate D1 db.batch() over better-sqlite3 synchronously inside a single SQLite transaction.
  ;(base as unknown as { batch: (ops: Array<unknown>) => Promise<unknown[]> }).batch = async (ops) => {
    const run = sqlite.transaction((items: Array<unknown>) =>
      items.map((item) => {
        const exec = item as { all?: () => unknown[]; run?: () => unknown }
        if (typeof exec.all === "function") {
          const rows = exec.all()
          return rows
        }
        if (typeof exec.run === "function") return exec.run()
        return []
      }),
    )
    return run(ops)
  }
  return base
}

function seedWorkThread(
  sqlite: Sqlite.Database,
  opts: {
    channelId: string
    ownerUserId: string
    archivedAt: string | null
    machineId?: string | null
    pinnedAt?: string | null
    status?: "idle" | "running" | "waiting_input" | "failed"
    updatedAt?: string
    lastMessageAt?: string | null
    queuedJson?: string | null
  },
) {
  const now = "2026-01-01T00:00:00.000Z"
  const updatedAt = opts.updatedAt ?? now
  sqlite.prepare(
    "INSERT OR IGNORE INTO user (id, name, email, emailVerified, avatarVersion, createdAt, updatedAt, isBot) VALUES (?, ?, ?, 1, 0, ?, ?, 0)",
  ).run(opts.ownerUserId, "Gus", `${opts.ownerUserId}@example.com`, now, now)
  if (opts.machineId && !sqlite.prepare("SELECT 1 FROM community_machine WHERE id = ?").get(opts.machineId)) {
    sqlite.prepare(
      "INSERT INTO community_machine (id, user_id, display_name, status, created_at, updated_at) VALUES (?, ?, 'MacBook', 'online', ?, ?)",
    ).run(opts.machineId, opts.ownerUserId, now, now)
  }
  sqlite.prepare(
    "INSERT INTO community_channel (id, server_id, name, type, last_message_at, created_at) VALUES (?, NULL, ?, 'work_thread', ?, ?)",
  ).run(opts.channelId, `Thread ${opts.channelId}`, opts.lastMessageAt ?? null, now)
  sqlite.prepare(
    `INSERT INTO work_thread_meta (channel_id, owner_user_id, machine_id, runtime, status, pinned_at, archived_at, queued_json, created_at, updated_at)
     VALUES (?, ?, ?, 'codex-app', ?, ?, ?, ?, ?, ?)`,
  ).run(
    opts.channelId,
    opts.ownerUserId,
    opts.machineId ?? null,
    opts.status ?? "idle",
    opts.pinnedAt ?? null,
    opts.archivedAt,
    opts.queuedJson ?? null,
    now,
    updatedAt,
  )
}

describe("work-thread 15-day archived TTL purge & partial index (migration 0163)", () => {
  let sqlite: Sqlite.Database
  let db: Database

  beforeEach(() => {
    sqlite = createMigratedSqlite()
    db = createD1LikeDb(sqlite)
  })

  afterEach(() => {
    sqlite.close()
  })

  it("uses partial index idx_work_thread_meta_archived_at in EXPLAIN QUERY PLAN (no table scan)", () => {
    const plan = (
      sqlite.prepare(
        `EXPLAIN QUERY PLAN
         SELECT channel_id, owner_user_id, machine_id
         FROM work_thread_meta
         WHERE archived_at IS NOT NULL AND archived_at <= ?
         ORDER BY archived_at ASC, channel_id ASC
         LIMIT 50`,
      ).all("2026-06-01T00:00:00.000Z") as Array<{ detail: string }>
    ).map((r) => r.detail)

    expect(plan.some((line) => line.includes("idx_work_thread_meta_archived_at"))).toBe(true)
    expect(plan.some((line) => /\bSCAN work_thread_meta\b/.test(line))).toBe(false)
  })

  it("lists only expired archived threads in oldest-first order and respects limit", async () => {
    seedWorkThread(sqlite, { channelId: "wt_active", ownerUserId: "u1", archivedAt: null })
    seedWorkThread(sqlite, { channelId: "wt_recent", ownerUserId: "u1", archivedAt: "2026-06-10T00:00:00.000Z" })
    seedWorkThread(sqlite, { channelId: "wt_old_2", ownerUserId: "u1", archivedAt: "2026-05-20T00:00:00.000Z", machineId: "m1" })
    seedWorkThread(sqlite, { channelId: "wt_old_1", ownerUserId: "u1", archivedAt: "2026-05-10T00:00:00.000Z", machineId: "m1" })

    const cutoff = "2026-06-01T00:00:00.000Z"
    const allExpired = await listExpiredArchivedWorkThreads(db, cutoff, 50)
    expect(allExpired).toEqual([
      { channelId: "wt_old_1", ownerUserId: "u1", machineId: "m1" },
      { channelId: "wt_old_2", ownerUserId: "u1", machineId: "m1" },
    ])

    const bounded = await listExpiredArchivedWorkThreads(db, cutoff, 1)
    expect(bounded).toEqual([{ channelId: "wt_old_1", ownerUserId: "u1", machineId: "m1" }])
  })

  it("atomically refuses to delete concurrently unarchived or recently archived threads while deleting expired ones", async () => {
    const cutoff = "2026-06-01T00:00:00.000Z"
    seedWorkThread(sqlite, { channelId: "wt_expired", ownerUserId: "u1", archivedAt: "2026-05-01T00:00:00.000Z" })
    seedWorkThread(sqlite, { channelId: "wt_unarchived", ownerUserId: "u1", archivedAt: null })
    seedWorkThread(sqlite, { channelId: "wt_recent", ownerUserId: "u1", archivedAt: "2026-06-05T00:00:00.000Z" })

    const unarchivedRes = await deleteChannelWithMedia(db, {
      channelId: "wt_unarchived",
      serverId: null,
      requireWorkThreadArchivedBefore: cutoff,
    })
    expect(unarchivedRes.deleted).toBe(false)
    expect(sqlite.prepare("SELECT id FROM community_channel WHERE id = ?").get("wt_unarchived")).toBeTruthy()

    const recentRes = await deleteChannelWithMedia(db, {
      channelId: "wt_recent",
      serverId: null,
      requireWorkThreadArchivedBefore: cutoff,
    })
    expect(recentRes.deleted).toBe(false)
    expect(sqlite.prepare("SELECT id FROM community_channel WHERE id = ?").get("wt_recent")).toBeTruthy()

    const expiredRes = await deleteChannelWithMedia(db, {
      channelId: "wt_expired",
      serverId: null,
      requireWorkThreadArchivedBefore: cutoff,
    })
    expect(expiredRes.deleted).toBe(true)
    expect(sqlite.prepare("SELECT id FROM community_channel WHERE id = ?").get("wt_expired")).toBeUndefined()
    expect(sqlite.prepare("SELECT channel_id FROM work_thread_meta WHERE channel_id = ?").get("wt_expired")).toBeUndefined()
  })
})

describe("work-thread 48-hour inactivity auto-archive & partial index (migration 0173)", () => {
  let sqlite: Sqlite.Database
  let db: Database

  beforeEach(() => {
    sqlite = createMigratedSqlite()
    db = createD1LikeDb(sqlite)
  })

  afterEach(() => {
    sqlite.close()
  })

  it("exports 48-hour auto-archive TTL constants and uses partial index idx_work_thread_meta_auto_archive in EXPLAIN QUERY PLAN", () => {
    expect(WORK_THREAD_AUTO_ARCHIVE_TTL_HOURS).toBe(48)
    expect(WORK_THREAD_AUTO_ARCHIVE_TTL_MS).toBe(48 * 60 * 60 * 1000)

    const listPlan = (
      sqlite.prepare(
        `EXPLAIN QUERY PLAN
         SELECT work_thread_meta.channel_id, work_thread_meta.owner_user_id, work_thread_meta.machine_id
         FROM work_thread_meta
         INNER JOIN community_channel ON community_channel.id = work_thread_meta.channel_id
         WHERE work_thread_meta.archived_at IS NULL
           AND work_thread_meta.pinned_at IS NULL
           AND (work_thread_meta.status = 'idle' OR work_thread_meta.status = 'failed')
           AND work_thread_meta.updated_at <= ?
           AND (community_channel.last_message_at IS NULL OR community_channel.last_message_at <= ?)
         ORDER BY work_thread_meta.updated_at ASC, work_thread_meta.channel_id ASC
         LIMIT 50`,
      ).all("2026-06-01T00:00:00.000Z", "2026-06-01T00:00:00.000Z") as Array<{ detail: string }>
    ).map((r) => r.detail)

    expect(listPlan.some((line) => line.includes("idx_work_thread_meta_auto_archive"))).toBe(true)
    expect(listPlan.some((line) => /\bSCAN work_thread_meta\b/.test(line))).toBe(false)
    expect(listPlan.some((line) => /\bSCAN community_channel\b/.test(line))).toBe(false)
    expect(listPlan.some((line) => line.includes("USE TEMP B-TREE FOR ORDER BY"))).toBe(false)

    const updatePlan = (
      sqlite.prepare(
        `EXPLAIN QUERY PLAN
         UPDATE work_thread_meta
         SET archived_at = ?, queued_json = NULL, updated_at = ?
         WHERE channel_id = ?
           AND owner_user_id = ?
           AND archived_at IS NULL
           AND pinned_at IS NULL
           AND (status = 'idle' OR status = 'failed')
           AND updated_at <= ?
           AND EXISTS (
             SELECT id FROM community_channel
             WHERE id = ? AND (last_message_at IS NULL OR last_message_at <= ?)
           )`,
      ).all(
        "2026-06-03T00:00:00.000Z",
        "2026-06-03T00:00:00.000Z",
        "wt_1",
        "u1",
        "2026-06-01T00:00:00.000Z",
        "wt_1",
        "2026-06-01T00:00:00.000Z",
      ) as Array<{ detail: string }>
    ).map((r) => r.detail)

    expect(updatePlan.some((line) => /\bSCAN\b/.test(line))).toBe(false)
  })

  it("lists only eligible unpinned idle/failed threads inactive for >=48h in oldest-first order and respects limit", async () => {
    const cutoff = "2026-06-01T00:00:00.000Z"

    // Eligible rows
    seedWorkThread(sqlite, {
      channelId: "wt_old_idle_no_msg",
      ownerUserId: "u1",
      archivedAt: null,
      updatedAt: "2026-05-29T00:00:00.000Z",
      lastMessageAt: null,
      machineId: "m1",
    })
    seedWorkThread(sqlite, {
      channelId: "wt_old_failed",
      ownerUserId: "u1",
      archivedAt: null,
      status: "failed",
      updatedAt: "2026-05-30T00:00:00.000Z",
      lastMessageAt: "2026-05-30T00:00:00.000Z",
      machineId: "m1",
    })
    seedWorkThread(sqlite, {
      channelId: "wt_exact_boundary",
      ownerUserId: "u1",
      archivedAt: null,
      updatedAt: cutoff,
      lastMessageAt: cutoff,
    })

    // Excluded rows
    seedWorkThread(sqlite, {
      channelId: "wt_fresh_47h",
      ownerUserId: "u1",
      archivedAt: null,
      updatedAt: "2026-06-01T00:00:00.001Z",
      lastMessageAt: "2026-05-20T00:00:00.000Z",
    })
    seedWorkThread(sqlite, {
      channelId: "wt_pinned",
      ownerUserId: "u1",
      archivedAt: null,
      pinnedAt: "2026-05-01T00:00:00.000Z",
      updatedAt: "2026-05-20T00:00:00.000Z",
    })
    seedWorkThread(sqlite, {
      channelId: "wt_running",
      ownerUserId: "u1",
      archivedAt: null,
      status: "running",
      updatedAt: "2026-05-20T00:00:00.000Z",
    })
    seedWorkThread(sqlite, {
      channelId: "wt_waiting_input",
      ownerUserId: "u1",
      archivedAt: null,
      status: "waiting_input",
      updatedAt: "2026-05-20T00:00:00.000Z",
    })
    seedWorkThread(sqlite, {
      channelId: "wt_already_archived",
      ownerUserId: "u1",
      archivedAt: "2026-05-25T00:00:00.000Z",
      updatedAt: "2026-05-20T00:00:00.000Z",
    })
    seedWorkThread(sqlite, {
      channelId: "wt_active_bot_msg",
      ownerUserId: "u1",
      archivedAt: null,
      updatedAt: "2026-05-20T00:00:00.000Z",
      lastMessageAt: "2026-06-02T12:00:00.000Z",
    })

    const allEligible = await listInactiveWorkThreadsForAutoArchive(db, cutoff, 50)
    expect(allEligible).toEqual([
      { channelId: "wt_old_idle_no_msg", ownerUserId: "u1", machineId: "m1" },
      { channelId: "wt_old_failed", ownerUserId: "u1", machineId: "m1" },
      { channelId: "wt_exact_boundary", ownerUserId: "u1", machineId: null },
    ])

    const bounded = await listInactiveWorkThreadsForAutoArchive(db, cutoff, 2)
    expect(bounded).toEqual([
      { channelId: "wt_old_idle_no_msg", ownerUserId: "u1", machineId: "m1" },
      { channelId: "wt_old_failed", ownerUserId: "u1", machineId: "m1" },
    ])
  })

  it("atomically archives eligible threads, clears queuedJson, and refuses TOCTOU concurrent activity", async () => {
    const cutoff = "2026-06-01T00:00:00.000Z"
    const queuedJson = JSON.stringify([
      { id: "q1", content: "follow up", createdAt: "2026-05-20T00:00:00.000Z" },
    ])
    seedWorkThread(sqlite, {
      channelId: "wt_eligible",
      ownerUserId: "u1",
      archivedAt: null,
      updatedAt: "2026-05-20T00:00:00.000Z",
      lastMessageAt: "2026-05-20T00:00:00.000Z",
      queuedJson,
      machineId: "m1",
    })
    seedWorkThread(sqlite, {
      channelId: "wt_raced_updated",
      ownerUserId: "u1",
      archivedAt: null,
      updatedAt: "2026-06-02T00:00:00.000Z",
    })
    seedWorkThread(sqlite, {
      channelId: "wt_raced_bot_msg",
      ownerUserId: "u1",
      archivedAt: null,
      updatedAt: "2026-05-20T00:00:00.000Z",
      lastMessageAt: "2026-06-02T00:00:00.000Z",
    })
    seedWorkThread(sqlite, {
      channelId: "wt_raced_pinned",
      ownerUserId: "u1",
      archivedAt: null,
      pinnedAt: "2026-06-02T00:00:00.000Z",
      updatedAt: "2026-05-20T00:00:00.000Z",
    })
    seedWorkThread(sqlite, {
      channelId: "wt_raced_running",
      ownerUserId: "u1",
      archivedAt: null,
      status: "running",
      updatedAt: "2026-05-20T00:00:00.000Z",
    })
    seedWorkThread(sqlite, {
      channelId: "wt_raced_waiting",
      ownerUserId: "u1",
      archivedAt: null,
      status: "waiting_input",
      updatedAt: "2026-05-20T00:00:00.000Z",
    })

    for (const racedId of [
      "wt_raced_updated",
      "wt_raced_bot_msg",
      "wt_raced_pinned",
      "wt_raced_running",
      "wt_raced_waiting",
    ]) {
      const raced = await autoArchiveInactiveWorkThread(db, {
        channelId: racedId,
        ownerUserId: "u1",
        cutoffIso: cutoff,
      })
      expect(raced).toBeNull()
      const row = sqlite.prepare("SELECT archived_at FROM work_thread_meta WHERE channel_id = ?").get(racedId) as { archived_at: string | null }
      expect(row.archived_at).toBeNull()
    }

    // Wrong owner is rejected
    expect(
      await autoArchiveInactiveWorkThread(db, {
        channelId: "wt_eligible",
        ownerUserId: "u_other",
        cutoffIso: cutoff,
      }),
    ).toBeNull()

    const archived = await autoArchiveInactiveWorkThread(db, {
      channelId: "wt_eligible",
      ownerUserId: "u1",
      cutoffIso: cutoff,
    })
    expect(archived).not.toBeNull()
    expect(archived?.channelId).toBe("wt_eligible")
    expect(archived?.archivedAt).toEqual(expect.any(String))
    expect(archived?.updatedAt).toBe(archived?.archivedAt)
    expect(archived?.queuedPrompts).toEqual([])
    expect(archived?.machineId).toBe("m1")

    const persisted = sqlite
      .prepare("SELECT archived_at, queued_json, updated_at FROM work_thread_meta WHERE channel_id = ?")
      .get("wt_eligible") as { archived_at: string | null; queued_json: string | null; updated_at: string }
    expect(persisted.archived_at).toBe(archived?.archivedAt)
    expect(persisted.queued_json).toBeNull()
    expect(persisted.updated_at).toBe(archived?.archivedAt)

    // Re-running on the now-archived thread is a no-op
    expect(
      await autoArchiveInactiveWorkThread(db, {
        channelId: "wt_eligible",
        ownerUserId: "u1",
        cutoffIso: cutoff,
      }),
    ).toBeNull()
  })

  it("gives manually unarchived threads a fresh 48-hour window even when last_message_at is >48h old", async () => {
    const cutoff = new Date(Date.now() - WORK_THREAD_AUTO_ARCHIVE_TTL_MS).toISOString()
    const veryOld = "2026-01-01T00:00:00.000Z"

    seedWorkThread(sqlite, {
      channelId: "wt_unarchived_fresh",
      ownerUserId: "u1",
      archivedAt: null,
      updatedAt: veryOld,
      lastMessageAt: veryOld,
    })

    const archived = await autoArchiveInactiveWorkThread(db, {
      channelId: "wt_unarchived_fresh",
      ownerUserId: "u1",
      cutoffIso: cutoff,
    })
    expect(archived?.archivedAt).not.toBeNull()

    const unarchived = await updateWorkThreadMeta(db, "u1", "wt_unarchived_fresh", { archived: false })
    expect(unarchived.ok).toBe(true)
    if (!unarchived.ok) throw new Error("expected unarchive success")
    expect(unarchived.thread.archivedAt).toBeNull()
    expect(unarchived.thread.updatedAt > cutoff).toBe(true)
    expect(unarchived.thread.lastMessageAt).toBe(veryOld)

    expect(await listInactiveWorkThreadsForAutoArchive(db, cutoff, 50)).toEqual([])
    expect(
      await autoArchiveInactiveWorkThread(db, {
        channelId: "wt_unarchived_fresh",
        ownerUserId: "u1",
        cutoffIso: cutoff,
      }),
    ).toBeNull()
  })
})
