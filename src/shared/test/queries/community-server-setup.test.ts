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
    expect(after?.decisionNonce).toBeNull()
  })

  it(
    "keeps status pending during active claim and blocks concurrent approve/decline with 409",
    async () => {
    const { row } = await submitServerSetupRequest(db, "owner", "butler", {
      requestId: "req-concurrent",
      name: "RaceHub",
      reason: "Verify zero half-committed approved-without-server window",
      channels: [{ name: "general", type: "text" }],
    })

    // Simulate an in-flight 2-phase claim lease
    sqlite
      .prepare("UPDATE community_server_setup_request SET decision_nonce = ? WHERE id = ?")
      .run("in-flight-nonce", row.id)

    const midFlight = await getServerSetupRequest(db, row.id, { ownerId: "owner" })
    expect(midFlight?.status).toBe("pending")
    expect(midFlight?.result).toBeNull()

    await expect(decideServerSetupRequest(db, "owner", row.id, "approve")).rejects.toMatchObject({
      code: "DECISION_IN_PROGRESS",
      status: 409,
    })
    await expect(decideServerSetupRequest(db, "owner", row.id, "decline")).rejects.toMatchObject({
      code: "DECISION_IN_PROGRESS",
      status: 409,
    })

    // Zero orphan servers created during blocked concurrent calls
    const servers = sqlite
      .prepare("SELECT id FROM community_server WHERE owner_id = ?")
      .all("owner") as Array<{ id: string }>
    expect(servers).toHaveLength(0)

    // Releasing the lease allows subsequent approve to commit atomically
    sqlite
      .prepare("UPDATE community_server_setup_request SET decision_nonce = NULL WHERE id = ?")
      .run(row.id)
    const approved = await decideServerSetupRequest(db, "owner", row.id, "approve")
    expect(approved.changed).toBe(true)
    expect(approved.row.status).toBe("approved")
    expect(approved.row.result?.id).toBeTruthy()
    const createdServer = sqlite
      .prepare("SELECT id FROM community_server WHERE id = ?")
      .get(approved.row.result!.id) as { id: string } | undefined
    expect(createdServer?.id).toBe(approved.row.result!.id)
  })

  it("aborts batch with 0 orphan servers and 404 if DM card is soft-deleted between claim and finalize", async () => {
    const { row } = await submitServerSetupRequest(db, "owner", "butler", {
      requestId: "req-soft-delete-race",
      name: "GhostHub",
      reason: "Verify soft-delete between claim and batch leaves 0 orphan servers",
      channels: [{ name: "general", type: "text" }],
    })

    // Trigger simulates concurrent soft-delete of the DM card immediately after
    // the 2-phase claim sets decision_nonce (before the atomic finalize+insert batch).
    sqlite.exec(`
      CREATE TRIGGER soft_delete_after_claim
      AFTER UPDATE OF decision_nonce ON community_server_setup_request
      WHEN NEW.decision_nonce IS NOT NULL AND NEW.status = 'pending'
      BEGIN
        UPDATE community_message SET deleted_at = '2026-01-01T00:00:00Z' WHERE id = NEW.message_id;
      END;
    `)

    await expect(decideServerSetupRequest(db, "owner", row.id, "approve")).rejects.toMatchObject({
      code: "REQUEST_NOT_FOUND",
      status: 404,
    })

    const orphanServers = sqlite
      .prepare("SELECT id FROM community_server WHERE owner_id = ?")
      .all("owner") as Array<{ id: string }>
    expect(orphanServers).toHaveLength(0)

    const rawReq = sqlite
      .prepare("SELECT status, result FROM community_server_setup_request WHERE id = ?")
      .get(row.id) as { status: string; result: string | null }
    expect(rawReq.status).toBe("pending")
    expect(rawReq.result).toBeNull()
  })
})
