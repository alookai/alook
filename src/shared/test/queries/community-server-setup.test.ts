import { beforeEach, afterEach, describe, it, expect } from "vitest"
import type Sqlite from "better-sqlite3"
import { communityServerSetupRequest } from "../../src/db/server-setup-schema"
import type { Database } from "../../src/db"
import {
  decideServerSetupRequest,
  getServerSetupRequest,
  hydrateServerSetupRequestsForDmMessages,
  submitServerSetupRequest,
} from "../../src/db/queries/community/server-setup"
import { createOrGetDM } from "../../src/db/queries/community/dm"
import { assertMigratedTableConstraints, createMigratedDb } from "../helpers/migrated-db"

let sqlite: Sqlite.Database
let db: Database
let queryLog: { sql: string; params: unknown[] }[]

beforeEach(() => {
  queryLog = []
  ;({ sqlite, db } = createMigratedDb({
    logQuery(sql, params) {
      queryLog.push({ sql, params })
    },
  }))

  const insertUser = sqlite.prepare(
    "INSERT INTO user(id,name,email,emailVerified,createdAt,updatedAt,isBot,ownerUserId,discriminator) VALUES (?,?,?,?,?,?,?,?,?)",
  )
  insertUser.run("owner", "Owner", "owner@test.local", 1, "now", "now", 0, null, "0001")
  insertUser.run("stranger", "Stranger", "stranger@test.local", 1, "now", "now", 0, null, "0099")
  insertUser.run("butler", "Mireille", "butler@test.local", 1, "now", "now", 1, "owner", "0002")
  insertUser.run("specialist", "Thiago", "specialist@test.local", 1, "now", "now", 1, "owner", "0003")
  insertUser.run("other-bot", "Foreign", "other-bot@test.local", 1, "now", "now", 1, "stranger", "0004")
})

afterEach(() => sqlite.close())

describe("server setup requests on real migrated SQLite", () => {
  it("matches migrated foreign keys, lookup indexes and constraints", async () => {
    assertMigratedTableConstraints(sqlite, communityServerSetupRequest, {
      expectedForeignKeyCount: 4,
      expectedIndexes: [
        "idx_server_setup_channel",
        "idx_server_setup_owner",
        "idx_server_setup_requester",
      ],
    })
  })

  it("rejects inviting non-owned bots or strangers before creating any card", async () => {
    await expect(
      submitServerSetupRequest(db, "owner", "butler", {
        requestId: "bad-bot",
        name: "My Space",
        reason: "Organize work",
        bots: ["Foreign#0004"],
      }),
    ).rejects.toMatchObject({ code: "BOT_NOT_FOUND", status: 404 })
    expect(await getServerSetupRequest(db, "bad-bot", { requesterId: "butler" })).toBeNull()
  })

  it("creates custom categories/channels without default #all, adds owned bots and private channel access on approval", async () => {
    const submitted = await submitServerSetupRequest(db, "owner", "butler", {
      requestId: "req-1",
      name: "Growth Lab",
      description: "Weekly experiments",
      reason: "Separate product experiments from daily chat",
      bots: ["Thiago#0003"],
      categories: [
        {
          name: "Workspace",
          private: false,
          channels: [
            { name: "ideas", type: "text", topic: "Pitch ideas" },
            { name: "tasks", type: "forum" },
          ],
        },
        {
          name: "Ops",
          private: true,
          channels: [
            { name: "review", type: "text", members: ["Thiago#0003"] },
          ],
        },
      ],
    })
    expect(submitted.isNew).toBe(true)
    expect(submitted.row.status).toBe("pending")
    expect(submitted.row.spec.members.map((member) => member.userId)).toEqual(["owner", "butler", "specialist"])

    // Idempotent retry returns the same request
    const retry = await submitServerSetupRequest(db, "owner", "butler", {
      requestId: "req-1",
      name: "Growth Lab",
      reason: "Separate product experiments from daily chat",
    })
    expect(retry.isNew).toBe(false)
    expect(retry.row.messageId).toBe(submitted.row.messageId)

    // Hydration query stays indexed on UNIQUE message_id
    queryLog = []
    const hydrated = await hydrateServerSetupRequestsForDmMessages(db, [submitted.row.messageId], "owner")
    const payload = hydrated.get(submitted.row.messageId)
    expect(payload?.name).toBe("Growth Lab")
    expect(payload?.members).toHaveLength(3)
    const selectQuery = queryLog.find((entry) => entry.sql.includes("community_server_setup_request"))
    expect(selectQuery).toBeDefined()
    const plan = sqlite.prepare(`EXPLAIN QUERY PLAN ${selectQuery!.sql}`).all(...selectQuery!.params) as Array<{ detail: string }>
    expect(plan.some((row) => row.detail.includes("SCAN community_server_setup_request"))).toBe(false)

    // Approve creates server, categories, channels, memberships, and omits default #all
    const approved = await decideServerSetupRequest(db, "owner", "req-1", "approve")
    expect(approved.changed).toBe(true)
    expect(approved.row.status).toBe("approved")
    expect(approved.row.result?.channels.map((ch) => `${ch.name}:${ch.type}:${ch.visibility}`)).toEqual([
      "ideas:text:public",
      "tasks:forum:public",
      "review:text:private",
    ])

    const serverId = approved.row.result!.id
    const memberRows = sqlite.prepare("SELECT user_id, role FROM community_server_member WHERE server_id = ? ORDER BY role DESC, user_id ASC").all(serverId) as Array<{ user_id: string; role: string }>
    expect(memberRows).toEqual([
      { user_id: "owner", role: "owner" },
      { user_id: "butler", role: "member" },
      { user_id: "specialist", role: "member" },
    ])

    const reviewChannel = approved.row.result!.channels.find((ch) => ch.name === "review")!
    const privateAccess = sqlite.prepare("SELECT user_id FROM community_channel_member WHERE channel_id = ? ORDER BY user_id ASC").all(reviewChannel.id) as Array<{ user_id: string }>
    expect(privateAccess.map((row) => row.user_id)).toEqual(["owner", "specialist"])

    // Repeated approval is idempotent
    const secondApprove = await decideServerSetupRequest(db, "owner", "req-1", "approve")
    expect(secondApprove.changed).toBe(false)
  })

  it("falls back to #all when no custom categories or channels are specified and supports decline", async () => {
    const submitted = await submitServerSetupRequest(db, "owner", "butler", {
      requestId: "req-default",
      name: "Quick Space",
      reason: "Default room",
    })
    const approved = await decideServerSetupRequest(db, "owner", "req-default", "approve")
    expect(approved.row.result?.channels.map((ch) => ch.name)).toEqual(["all"])

    const toDecline = await submitServerSetupRequest(db, "owner", "butler", {
      requestId: "req-decline",
      name: "Declined Space",
      reason: "Maybe later",
    })
    const declined = await decideServerSetupRequest(db, "owner", toDecline.row.id, "decline")
    expect(declined.changed).toBe(true)
    expect(declined.row.status).toBe("declined")
    expect(declined.row.result).toBeNull()
  })

  it("rolls back the approval claim to pending if server batch insertion fails", async () => {
    const { row } = await submitServerSetupRequest(db, "owner", "butler", {
      requestId: "req-batch-fail",
      name: "RollbackHub",
      reason: "Verify atomic rollback on batch failure",
      channels: [{ name: "general", type: "text" }],
    })
    sqlite.exec("CREATE TRIGGER reject_server_insert BEFORE INSERT ON community_server BEGIN SELECT RAISE(ABORT, 'server insert failed'); END")
    await expect(decideServerSetupRequest(db, "owner", row.id, "approve")).rejects.toThrow("server insert failed")
    const after = await getServerSetupRequest(db, row.id, { ownerId: "owner" })
    expect(after?.status).toBe("pending")
    expect(after?.result).toBeNull()
  })

  it("validates unverified targetChannelId for active DM sidechats and rejects foreign, archived, or conflicting retries", async () => {
    const dm = await createOrGetDM(db, { userId1: "owner", userId2: "butler" })
    sqlite
      .prepare(
        "INSERT INTO community_channel(id,server_id,name,type,parent_channel_id,creator_id,archived,created_at) VALUES (?,?,?,?,?,?,?,?)",
      )
      .run("sc-setup-active", null, "Setup Sidechat", "thread", dm.id, "owner", 0, "now")
    sqlite
      .prepare(
        "INSERT INTO community_channel(id,server_id,name,type,parent_channel_id,creator_id,archived,created_at) VALUES (?,?,?,?,?,?,?,?)",
      )
      .run("sc-setup-archived", null, "Archived", "thread", dm.id, "owner", 1, "now")
    sqlite
      .prepare(
        "INSERT INTO community_channel(id,server_id,name,type,parent_channel_id,creator_id,archived,created_at) VALUES (?,?,?,?,?,?,?,?)",
      )
      .run("foreign-setup-ch", null, "Other", "group_dm", null, "owner", 0, "now")

    const created = await submitServerSetupRequest(
      db,
      "owner",
      "butler",
      { requestId: "sc-setup-1", name: "SideSpace", reason: "From sidechat" },
      { targetChannelId: "sc-setup-active" },
    )
    expect(created.isNew).toBe(true)
    expect(created.row.channelId).toBe("sc-setup-active")

    const replay = await submitServerSetupRequest(
      db,
      "owner",
      "butler",
      { requestId: "sc-setup-1", name: "SideSpace", reason: "From sidechat" },
      { targetChannelId: "sc-setup-active" },
    )
    expect(replay.isNew).toBe(false)
    expect(replay.row.channelId).toBe("sc-setup-active")

    const replayWithoutTarget = await submitServerSetupRequest(db, "owner", "butler", {
      requestId: "sc-setup-1",
      name: "SideSpace",
      reason: "From sidechat",
    })
    expect(replayWithoutTarget.isNew).toBe(false)
    expect(replayWithoutTarget.row.channelId).toBe("sc-setup-active")

    await expect(
      submitServerSetupRequest(
        db,
        "owner",
        "butler",
        { requestId: "sc-setup-1", name: "SideSpace", reason: "From sidechat" },
        { targetChannelId: "other-ch" },
      ),
    ).rejects.toMatchObject({ code: "REQUEST_ID_CONFLICT", status: 409 })

    // Simulate concurrent insert race: another request wins the same requestId right before insert.
    sqlite
      .prepare(
        "INSERT INTO community_channel(id,server_id,name,type,parent_channel_id,creator_id,archived,created_at) VALUES (?,?,?,?,?,?,?,?)",
      )
      .run("sc-setup-active-2", null, "Setup Sidechat 2", "thread", dm.id, "owner", 0, "now")
    const origBatch = (db as unknown as { batch: (...args: unknown[]) => Promise<unknown> }).batch
    let injected = false
    ;(db as unknown as { batch: (...args: unknown[]) => Promise<unknown> }).batch = async (...args: unknown[]) => {
      if (!injected) {
        injected = true
        sqlite
          .prepare(
            "INSERT OR IGNORE INTO community_message (id,channel_id,author_id,content,type,seq,created_at) VALUES (?,?,?,?,?,?,?)",
          )
          .run("m-race-win", "sc-setup-active", "butler", "race", "server_setup_request", 99, "now")
        sqlite
          .prepare(
            "INSERT INTO community_server_setup_request (id,requester_id,owner_id,channel_id,message_id,status,spec,created_at) VALUES (?,?,?,?,?,?,?,?)",
          )
          .run("sc-setup-race", "butler", "owner", "sc-setup-active", "m-race-win", "pending", JSON.stringify({ name: "RaceSpace", reason: "win", categories: [], channels: [], bots: [] }), "now")
        throw new Error("UNIQUE constraint failed: community_server_setup_request.id")
      }
      return origBatch.apply(db, args)
    }
    try {
      const raceDedup = await submitServerSetupRequest(
        db,
        "owner",
        "butler",
        { requestId: "sc-setup-race", name: "RaceSpace", reason: "From sidechat" },
        { targetChannelId: "sc-setup-active" },
      )
      expect(raceDedup.isNew).toBe(false)
      expect(raceDedup.row.channelId).toBe("sc-setup-active")

      injected = false
      sqlite.prepare("DELETE FROM community_server_setup_request WHERE id = ?").run("sc-setup-race")
      await expect(
        submitServerSetupRequest(
          db,
          "owner",
          "butler",
          { requestId: "sc-setup-race", name: "RaceSpace", reason: "From sidechat" },
          { targetChannelId: "sc-setup-active-2" },
        ),
      ).rejects.toMatchObject({ code: "REQUEST_ID_CONFLICT", status: 409 })
    } finally {
      ;(db as unknown as { batch: (...args: unknown[]) => Promise<unknown> }).batch = origBatch
    }

    for (const badChannelId of ["sc-setup-archived", "foreign-setup-ch", dm.id, "missing-ch"]) {
      await expect(
        submitServerSetupRequest(
          db,
          "owner",
          "butler",
          { requestId: `bad-${badChannelId}`, name: "BadSpace", reason: "nope" },
          { targetChannelId: badChannelId },
        ),
      ).rejects.toMatchObject({ code: "INVALID_TARGET_CHANNEL", status: 403 })
    }
  })
})
