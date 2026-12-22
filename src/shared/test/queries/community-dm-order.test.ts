import type Sqlite from "better-sqlite3"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import type { Database } from "../../src/db"
import { createOrGetDM, getDMBetween, listDMs, listReadableDmMemberUserIds } from "../../src/db/queries/community/dm"
import { resolveChannelContentRecipientUserIds, resolveChannelNotificationRecipientUserIds } from "../../src/db/queries/community/members-resolver"
import { createGroupDM, listGroupDMs } from "../../src/db/queries/community/group-dm"
import { createMessage } from "../../src/db/queries/community/message"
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

  it("keeps lastMessageAt and DM/group/channel sort order unchanged on type=system messages while incrementing messageCount", async () => {
    const t0 = "2026-09-27T01:00:00.000Z"
    const t1 = "2026-09-27T02:00:00.000Z"
    const t2 = "2026-09-27T03:00:00.000Z"

    for (const id of ["viewer", "peer_old", "peer_new", "peer_empty", "peer_g"]) {
      sqlite.prepare("INSERT INTO user (id, name, email) VALUES (?, ?, ?)").run(id, id, `${id}@example.com`)
    }
    sqlite.prepare(
      "INSERT INTO community_server (id, name, description, owner_id, created_at, discriminator) VALUES ('s1', 'Srv', '', 'viewer', ?, '0001')",
    ).run(t0)

    const insertChan = sqlite.prepare(`
      INSERT INTO community_channel (id, server_id, name, type, parent_channel_id, message_count, last_message_at, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `)
    insertChan.run("dm_old", null, null, "dm", null, 1, t1, t0)
    insertChan.run("dm_new", null, null, "dm", null, 1, t2, t0)
    insertChan.run("dm_empty", null, null, "dm", null, 0, null, t0)
    insertChan.run("ch_text", "s1", "general", "text", null, 2, t1, t0)
    insertChan.run("th_child", "s1", "side-thread", "thread", "ch_text", 0, null, t0)

    const insertMember = sqlite.prepare(`
      INSERT INTO community_channel_member (id, channel_id, user_id, relation, added_at)
      VALUES (?, ?, ?, 'access', ?)
    `)
    for (const [cid, peer] of [["dm_old", "peer_old"], ["dm_new", "peer_new"], ["dm_empty", "peer_empty"]] as const) {
      insertMember.run(`m_v_${cid}`, cid, "viewer", t0)
      insertMember.run(`m_p_${cid}`, cid, peer, t0)
    }

    const grpOld = await createGroupDM(db, { creatorId: "viewer", memberIds: ["peer_old", "peer_g"], name: "Old Crew" })
    const grpNew = await createGroupDM(db, { creatorId: "viewer", memberIds: ["peer_new", "peer_g"], name: "New Crew" })
    sqlite.prepare("UPDATE community_channel SET last_message_at = ?, created_at = ?, message_count = 1 WHERE id = ?").run(t1, t0, grpOld.id)
    sqlite.prepare("UPDATE community_channel SET last_message_at = ?, created_at = ?, message_count = 1 WHERE id = ?").run(t2, t0, grpNew.id)

    const readChan = (id: string) =>
      sqlite.prepare("SELECT message_count AS messageCount, last_message_at AS lastMessageAt FROM community_channel WHERE id = ?").get(id) as {
        messageCount: number
        lastMessageAt: string | null
      }

    const sysDmOld = await createMessage(db, { authorId: "peer_old", channelId: "dm_old", type: "system", content: "Sent DM to @Other#0001" })
    const sysDmEmpty = await createMessage(db, { authorId: "peer_empty", channelId: "dm_empty", type: "system", content: "Received DM from @Other#0001" })
    const sysGrpOld = await createMessage(db, { authorId: "viewer", channelId: grpOld.id, type: "system", content: "Added peer_g to the group" })
    const sysText = await createMessage(db, { authorId: "viewer", channelId: "ch_text", type: "system", content: "Started a thread" })
    const sysThread = await createMessage(db, { authorId: "viewer", channelId: "th_child", type: "system", content: "Thread notice" })

    expect(readChan("dm_old")).toEqual({ messageCount: 2, lastMessageAt: t1 })
    expect(sysDmOld.updatedChannelMetrics).toEqual({ messageCount: 2, lastMessageAt: t1 })
    expect(readChan("dm_empty")).toEqual({ messageCount: 1, lastMessageAt: null })
    expect(sysDmEmpty.updatedChannelMetrics).toEqual({ messageCount: 1, lastMessageAt: null })
    expect(readChan(grpOld.id)).toEqual({ messageCount: 2, lastMessageAt: t1 })
    expect(sysGrpOld.updatedChannelMetrics).toEqual({ messageCount: 2, lastMessageAt: t1 })
    expect(readChan("ch_text")).toEqual({ messageCount: 3, lastMessageAt: t1 })
    expect(sysText.updatedChannelMetrics).toEqual({ messageCount: 3, lastMessageAt: t1 })
    expect(readChan("th_child")).toEqual({ messageCount: 1, lastMessageAt: null })
    expect(sysThread.updatedChannelMetrics).toEqual({ messageCount: 1, lastMessageAt: null })

    expect((await listDMs(db, "viewer")).map((r) => r.id)).toEqual(["dm_new", "dm_old", "dm_empty"])
    expect((await listGroupDMs(db, "viewer")).map((r) => r.id)).toEqual([grpNew.id, grpOld.id])

    const realDmOld = await createMessage(db, { authorId: "peer_old", channelId: "dm_old", content: "Real ping" })
    const realGrpOld = await createMessage(db, { authorId: "viewer", channelId: grpOld.id, content: "Real group message" })

    expect(readChan("dm_old")).toEqual({ messageCount: 3, lastMessageAt: realDmOld.createdAt })
    expect(realDmOld.updatedChannelMetrics).toEqual({ messageCount: 3, lastMessageAt: realDmOld.createdAt })
    expect(readChan(grpOld.id)).toEqual({ messageCount: 3, lastMessageAt: realGrpOld.createdAt })
    expect((await listDMs(db, "viewer")).map((r) => r.id)).toEqual(["dm_old", "dm_new", "dm_empty"])
    expect((await listGroupDMs(db, "viewer")).map((r) => r.id)).toEqual([grpOld.id, grpNew.id])
  })

  it("excludes blocked DM peers from listReadableDmMemberUserIds and channel recipient resolvers in both directions", async () => {
    const t0 = "2026-09-27T01:00:00.000Z"
    sqlite.prepare("INSERT INTO user (id, name, email) VALUES ('u_a', 'Alice', 'a@t.test'), ('u_b', 'Bob', 'b@t.test')").run()
    sqlite.prepare("INSERT INTO community_channel (id, type, created_at) VALUES ('dm_blk', 'dm', ?)").run(t0)
    sqlite.prepare("INSERT INTO community_channel_member (id, channel_id, user_id, relation, added_at) VALUES ('m1', 'dm_blk', 'u_a', 'access', ?), ('m2', 'dm_blk', 'u_b', 'access', ?)").run(t0, t0)

    expect((await listReadableDmMemberUserIds(db, "dm_blk")).sort()).toEqual(["u_a", "u_b"])
    expect((await resolveChannelContentRecipientUserIds(db, "dm_blk")).sort()).toEqual(["u_a", "u_b"])
    expect((await resolveChannelNotificationRecipientUserIds(db, "dm_blk")).sort()).toEqual(["u_a", "u_b"])

    sqlite.prepare("INSERT INTO community_friendship (id, requester_id, addressee_id, status, created_at, updated_at) VALUES ('fr_blk', 'u_a', 'u_b', 'blocked', ?, ?)").run(t0, t0)

    expect(await listReadableDmMemberUserIds(db, "dm_blk")).toEqual([])
    expect(await resolveChannelContentRecipientUserIds(db, "dm_blk")).toEqual([])
    expect(await resolveChannelNotificationRecipientUserIds(db, "dm_blk")).toEqual([])
  })
})
