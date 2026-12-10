import { readFileSync, readdirSync } from "node:fs"
import { resolve } from "node:path"
import Sqlite from "better-sqlite3"
import { drizzle } from "drizzle-orm/better-sqlite3"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import * as coreSchema from "../../schema"
import * as communitySchema from "../../community-schema"
import type { Database } from "../.."
import { listPinnedDmChannels, pinDmConversation, unpinDmConversation } from "./dm-pin"

const schema = { ...coreSchema, ...communitySchema }
const migrationsDir = resolve(import.meta.dirname, "../../../../../web/migrations")

function createMigratedSqlite(): Sqlite.Database {
  const sqlite = new Sqlite(":memory:")
  sqlite.pragma("foreign_keys = ON")
  const files = readdirSync(migrationsDir).filter((file) => file.endsWith(".sql")).sort()
  for (const file of files) {
    sqlite.exec(readFileSync(resolve(migrationsDir, file), "utf8"))
  }
  return sqlite
}

describe("community DM pin D1 queries", () => {
  let sqlite: Sqlite.Database
  let db: Database

  beforeEach(() => {
    sqlite = createMigratedSqlite()
    db = drizzle(sqlite, { schema }) as unknown as Database
    const nowIso = "2026-12-09T00:00:00.000Z"

    sqlite.prepare(
      `INSERT INTO user (id, name, email, emailVerified, avatarVersion, createdAt, updatedAt, isBot, ownerUserId, discriminator)
       VALUES (?, ?, ?, 1, 0, ?, ?, 0, NULL, ?)`,
    ).run("user_alice", "Alice", "alice@test.local", nowIso, nowIso, "1001")
    sqlite.prepare(
      `INSERT INTO user (id, name, email, emailVerified, avatarVersion, createdAt, updatedAt, isBot, ownerUserId, discriminator)
       VALUES (?, ?, ?, 1, 0, ?, ?, 0, NULL, ?)`,
    ).run("user_bob", "Bob", "bob@test.local", nowIso, nowIso, "1002")

    sqlite.prepare(
      `INSERT INTO community_server (id, name, discriminator, description, owner_id, created_at)
       VALUES (?, ?, ?, '', ?, ?)`,
    ).run("srv_1", "Acme", "1234", "user_alice", nowIso)

    sqlite.prepare(
      `INSERT INTO community_channel (id, server_id, name, type, position, created_at)
       VALUES (?, ?, ?, ?, 0, ?)`,
    ).run("dm_1", null, null, "dm", nowIso)
    sqlite.prepare(
      `INSERT INTO community_channel (id, server_id, name, type, position, created_at)
       VALUES (?, ?, ?, ?, 0, ?)`,
    ).run("grp_1", null, "Launch Crew", "group_dm", nowIso)
    sqlite.prepare(
      `INSERT INTO community_channel (id, server_id, name, type, position, created_at)
       VALUES (?, ?, ?, ?, 0, ?)`,
    ).run("ch_text", "srv_1", "general", "text", nowIso)

    sqlite.prepare(
      `INSERT INTO community_channel_member (id, channel_id, user_id, relation, source, added_at)
       VALUES (?, ?, ?, 'access', 'explicit', ?)`,
    ).run("cm_1", "dm_1", "user_alice", nowIso)
    sqlite.prepare(
      `INSERT INTO community_channel_member (id, channel_id, user_id, relation, source, added_at)
       VALUES (?, ?, ?, 'access', 'explicit', ?)`,
    ).run("cm_2", "dm_1", "user_bob", nowIso)
    sqlite.prepare(
      `INSERT INTO community_channel_member (id, channel_id, user_id, relation, source, added_at)
       VALUES (?, ?, ?, 'access', 'explicit', ?)`,
    ).run("cm_3", "grp_1", "user_alice", nowIso)
    sqlite.prepare(
      `INSERT INTO community_channel_member (id, channel_id, user_id, relation, source, added_at)
       VALUES (?, ?, ?, 'access', 'explicit', ?)`,
    ).run("cm_4", "ch_text", "user_alice", nowIso)
  })

  afterEach(() => {
    sqlite.close()
  })

  it("pins 1:1 DM and group_dm conversations, lists newest pinned first, and unpins cleanly", async () => {
    const first = await pinDmConversation(db, "user_alice", "dm_1", "2026-12-09T10:00:00.000Z")
    expect(first).toEqual({ pinned: true, pinnedAt: "2026-12-09T10:00:00.000Z" })

    const second = await pinDmConversation(db, "user_alice", "grp_1", "2026-12-09T11:00:00.000Z")
    expect(second).toEqual({ pinned: true, pinnedAt: "2026-12-09T11:00:00.000Z" })

    expect(await listPinnedDmChannels(db, "user_alice")).toEqual([
      { channelId: "grp_1", pinnedAt: "2026-12-09T11:00:00.000Z" },
      { channelId: "dm_1", pinnedAt: "2026-12-09T10:00:00.000Z" },
    ])
    expect(await listPinnedDmChannels(db, "user_bob")).toEqual([])

    const repinned = await pinDmConversation(db, "user_alice", "dm_1", "2026-12-09T12:00:00.000Z")
    expect(repinned).toEqual({ pinned: true, pinnedAt: "2026-12-09T12:00:00.000Z" })
    expect(await listPinnedDmChannels(db, "user_alice")).toEqual([
      { channelId: "dm_1", pinnedAt: "2026-12-09T12:00:00.000Z" },
      { channelId: "grp_1", pinnedAt: "2026-12-09T11:00:00.000Z" },
    ])

    await unpinDmConversation(db, "user_alice", "dm_1")
    expect(await listPinnedDmChannels(db, "user_alice")).toEqual([
      { channelId: "grp_1", pinnedAt: "2026-12-09T11:00:00.000Z" },
    ])
  })

  it("rejects server text channels and non-member DM conversations", async () => {
    await expect(pinDmConversation(db, "user_alice", "ch_text")).resolves.toEqual({
      pinned: false,
      pinnedAt: null,
    })
    await expect(pinDmConversation(db, "user_bob", "grp_1")).resolves.toEqual({
      pinned: false,
      pinnedAt: null,
    })
    await expect(listPinnedDmChannels(db, "user_alice")).resolves.toEqual([])
    await expect(listPinnedDmChannels(db, "user_bob")).resolves.toEqual([])
  })

  it("cascades pin deletion when the DM channel is deleted", async () => {
    await pinDmConversation(db, "user_alice", "dm_1", "2026-12-09T10:00:00.000Z")
    sqlite.prepare("DELETE FROM community_channel WHERE id = ?").run("dm_1")
    await expect(listPinnedDmChannels(db, "user_alice")).resolves.toEqual([])
  })
})
