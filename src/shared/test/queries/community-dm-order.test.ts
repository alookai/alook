import type Sqlite from "better-sqlite3"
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
    ({ sqlite, db } = createMigratedDb({ foreignKeys: false }))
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
      INSERT INTO community_channel_member (id, channel_id, user_id, relation, added_at)
      VALUES (?, ?, ?, 'access', ?)
    `)

    channelIds.forEach((channelId, index) => {
      const peerId = `peer-${index}`
      insertChannel.run(channelId, activityAt, activityAt)
      insertUser.run(peerId, peerId, `${peerId}@example.com`)
      insertMember.run(`v-${index}`, channelId, "viewer", activityAt)
      insertMember.run(`p-${index}`, channelId, peerId, activityAt)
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
