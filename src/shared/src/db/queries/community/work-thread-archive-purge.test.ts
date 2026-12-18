import { readFileSync, readdirSync } from "node:fs"
import { resolve } from "node:path"
import Sqlite from "better-sqlite3"
import { drizzle } from "drizzle-orm/better-sqlite3"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import * as coreSchema from "../../schema"
import * as communitySchema from "../../community-schema"
import * as workThreadsSchema from "../../work-threads-schema"
import type { Database } from "../.."
import { deleteChannelWithMedia } from "./delete-media"
import { listExpiredArchivedWorkThreads } from "./work-thread"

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
  opts: { channelId: string; ownerUserId: string; archivedAt: string | null; machineId?: string | null },
) {
  const now = "2026-01-01T00:00:00.000Z"
  sqlite.prepare(
    "INSERT OR IGNORE INTO user (id, name, email, emailVerified, avatarVersion, createdAt, updatedAt, isBot) VALUES (?, ?, ?, 1, 0, ?, ?, 0)",
  ).run(opts.ownerUserId, "Gus", `${opts.ownerUserId}@example.com`, now, now)
  if (opts.machineId && !sqlite.prepare("SELECT 1 FROM community_machine WHERE id = ?").get(opts.machineId)) {
    sqlite.prepare(
      "INSERT INTO community_machine (id, user_id, display_name, status, created_at, updated_at) VALUES (?, ?, 'MacBook', 'online', ?, ?)",
    ).run(opts.machineId, opts.ownerUserId, now, now)
  }
  sqlite.prepare(
    "INSERT INTO community_channel (id, server_id, name, type, created_at) VALUES (?, NULL, ?, 'work_thread', ?)",
  ).run(opts.channelId, `Thread ${opts.channelId}`, now)
  sqlite.prepare(
    `INSERT INTO work_thread_meta (channel_id, owner_user_id, machine_id, runtime, status, archived_at, created_at, updated_at)
     VALUES (?, ?, ?, 'codex-app', 'idle', ?, ?, ?)`,
  ).run(opts.channelId, opts.ownerUserId, opts.machineId ?? null, opts.archivedAt, now, now)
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
