import Sqlite from "better-sqlite3"
import { drizzle } from "drizzle-orm/better-sqlite3"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import type { Database } from "../../src/db"
import { createOrGetDM, getDMBetween, listDMs } from "../../src/db/queries/community/dm"
import { user } from "../../src/db/schema"
import { createMigratedDb } from "../helpers/migrated-db"

it("looks up an existing DM in either direction without creating a missing pair", async () => {
  const { db, sqlite, batch } = createMigratedDb()
  try {
    await db.insert(user).values(["viewer", "peer", "other"].map(id => ({
      id, name: id, email: `${id}@dm.test`,
    }))).run()
    const dm = await createOrGetDM(db, { userId1: "viewer", userId2: "peer" })
    batch.mockClear()

    await expect(getDMBetween(db, "viewer", "peer")).resolves.toMatchObject({ id: dm.id, type: "dm" })
    await expect(getDMBetween(db, "peer", "viewer")).resolves.toMatchObject({ id: dm.id, type: "dm" })
    await expect(getDMBetween(db, "viewer", "other")).resolves.toBeNull()
    expect(batch).not.toHaveBeenCalled()
  } finally {
    sqlite.close()
  }
})

describe("listDMs ordering", () => {
  let sqlite: Sqlite.Database
  let db: Database

  beforeEach(() => {
    sqlite = new Sqlite(":memory:")
    sqlite.exec(`
      CREATE TABLE community_channel (
        id TEXT PRIMARY KEY,
        type TEXT NOT NULL,
        server_id TEXT, category_id TEXT, name TEXT, topic TEXT NOT NULL DEFAULT '', position INTEGER NOT NULL DEFAULT 0,
        parent_channel_id TEXT, parent_message_id TEXT, creator_id TEXT, message_count INTEGER NOT NULL DEFAULT 0, archived INTEGER NOT NULL DEFAULT 0,
        last_message_at TEXT,
        created_at TEXT NOT NULL
      );
      CREATE TABLE community_channel_member (
        channel_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        relation TEXT NOT NULL, source TEXT NOT NULL DEFAULT 'added'
      );
      CREATE TABLE user (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        email TEXT NOT NULL,
        image TEXT,
        avatarVersion INTEGER NOT NULL DEFAULT 0,
        discriminator TEXT NOT NULL DEFAULT '0000',
        isBot INTEGER NOT NULL DEFAULT 0,
        ownerUserId TEXT,
        deletedAt TEXT
      );
      CREATE TABLE community_user_profile (
        user_id TEXT PRIMARY KEY,
        status_emoji TEXT,
        status_text TEXT
      );
    `)
    db = drizzle(sqlite) as unknown as Database
  })

  afterEach(() => sqlite.close())

  it("preserves SQLite BINARY ordering for equal-activity mixed-case nanoids", async () => {
    const channelIds = [
      "kMRip4KDm4Ki2HU8vQ2qd",
      "bc02tEwQaazjdPwrMuNih",
      "XzKeKetmiRMJ16hwOrhSl",
      "3kY1MAppCm6RYM4IvnXPN",
    ]
    const activityAt = "2026-09-27T03:00:00.000Z"
    sqlite.prepare(
      "INSERT INTO user (id, name, email) VALUES (?, ?, ?)",
    ).run("viewer", "Viewer", "viewer@example.com")
    const insertChannel = sqlite.prepare(`
      INSERT INTO community_channel (id, type, last_message_at, created_at)
      VALUES (?, 'dm', ?, ?)
    `)
    const insertUser = sqlite.prepare(
      "INSERT INTO user (id, name, email) VALUES (?, ?, ?)",
    )
    const insertMember = sqlite.prepare(`
      INSERT INTO community_channel_member (channel_id, user_id, relation)
      VALUES (?, ?, 'access')
    `)

    channelIds.forEach((channelId, index) => {
      const peerId = `peer-${index}`
      insertChannel.run(channelId, activityAt, activityAt)
      insertUser.run(peerId, peerId, `${peerId}@example.com`)
      insertMember.run(channelId, "viewer")
      insertMember.run(channelId, peerId)
    })

    const rows = await listDMs(db, "viewer")

    expect(rows.map((row) => row.id)).toEqual([
      "3kY1MAppCm6RYM4IvnXPN",
      "XzKeKetmiRMJ16hwOrhSl",
      "bc02tEwQaazjdPwrMuNih",
      "kMRip4KDm4Ki2HU8vQ2qd",
    ])
  })
})
