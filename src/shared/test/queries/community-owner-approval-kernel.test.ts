import { afterEach, beforeEach, describe, expect, it } from "vitest"
import type Sqlite from "better-sqlite3"
import type { Database } from "../../src/db"
import { communityServerSetupRequest } from "../../src/db/server-setup-schema"
import { OwnerApprovalRequestError } from "../../src/community/owner-approval"
import { assertApprovalActors, createOwnerApprovalOps } from "../../src/db/queries/community/owner-approval-kernel"
import { createMigratedDb } from "../helpers/migrated-db"

class TestApprovalError extends OwnerApprovalRequestError {}

const opsAllowOwner = createOwnerApprovalOps({
  table: communityServerSetupRequest,
  entity: "server_setup",
  allowOwnerAsRequester: true,
  notFoundMessage: "Not found",
  ErrorClass: TestApprovalError,
  project: (row) => row.id,
})

const opsBotOnly = createOwnerApprovalOps({
  table: communityServerSetupRequest,
  entity: "server_setup",
  allowOwnerAsRequester: false,
  notFoundMessage: "Not found",
  ErrorClass: TestApprovalError,
  project: (row) => row.id,
})

let sqlite: Sqlite.Database
let db: Database
let queryLog: { sql: string; params: unknown[] }[]

function makeSpec(name: string) {
  return {
    name,
    slug: name.toLowerCase().replace(/\s+/g, "-"),
    description: "",
    reason: "Kernel test",
    members: [
      {
        userId: "owner",
        name: "Owner",
        discriminator: "0001",
        image: null,
        avatarVersion: 0,
        isBot: false,
        isOwner: true,
      },
    ],
    categories: [{ name: "Public", private: false, channels: [{ name: "all", type: "text" as const }] }],
  }
}

beforeEach(() => {
  queryLog = []
  ;({ sqlite, db } = createMigratedDb({
    logQuery(sql, params) {
      queryLog.push({ sql, params })
    },
  }))

  const insertUser = sqlite.prepare(
    "INSERT INTO user(id,name,email,emailVerified,createdAt,updatedAt,isBot,ownerUserId,discriminator) " +
      "VALUES (?,?,?,?,?,?,?,?,?)",
  )
  insertUser.run("owner", "Owner", "owner@test.local", 1, "now", "now", 0, null, "0001")
  insertUser.run("stranger", "Stranger", "stranger@test.local", 1, "now", "now", 0, null, "0099")
  insertUser.run("bot-1", "Maia", "bot1@test.local", 1, "now", "now", 1, "owner", "0002")
  insertUser.run("foreign-bot", "Foreign", "foreign@test.local", 1, "now", "now", 1, "stranger", "0003")
})

afterEach(() => sqlite.close())

describe("owner-approval-kernel on real migrated SQLite", () => {
  it("handles idempotent submit race, dm_only vs dm_or_thread, and rejects invalid target channels", async () => {
    const first = await opsAllowOwner.submit(db, {
      ownerId: "owner",
      requesterId: "bot-1",
      requestId: "k-req-1",
      targetMode: "dm_or_thread",
      messageType: "server_setup_request",
      clientNoncePrefix: "kernel-test",
      authorKind: "bot",
      prepare: async () => makeSpec("Alpha"),
      buildRow: (base, spec) => ({ ...base, spec, result: null }),
      summarize: (spec) => `Request ${spec.name}`,
    })
    expect(first.isNew).toBe(true)

    const duplicate = await opsAllowOwner.submit(db, {
      ownerId: "owner",
      requesterId: "bot-1",
      requestId: "k-req-1",
      targetMode: "dm_or_thread",
      messageType: "server_setup_request",
      clientNoncePrefix: "kernel-test",
      authorKind: "bot",
      prepare: async () => makeSpec("Alpha"),
      buildRow: (base, spec) => ({ ...base, spec, result: null }),
      summarize: (spec) => `Request ${spec.name}`,
    })
    expect(duplicate.isNew).toBe(false)
    expect(duplicate.row.messageId).toBe(first.row.messageId)

    await expect(
      opsAllowOwner.submit(db, {
        ownerId: "owner",
        requesterId: "bot-1",
        requestId: "k-req-bad-chan",
        targetChannelId: "nonexistent-channel",
        targetMode: "dm_or_thread",
        messageType: "server_setup_request",
        clientNoncePrefix: "kernel-test",
        prepare: async () => makeSpec("Bad"),
        buildRow: (base, spec) => ({ ...base, spec, result: null }),
        summarize: (spec) => `Request ${spec.name}`,
      }),
    ).rejects.toMatchObject({ code: "INVALID_TARGET_CHANNEL", status: 403 })

    const dmOnly = await opsBotOnly.submit(db, {
      ownerId: "owner",
      requesterId: "bot-1",
      requestId: "k-req-dm-only",
      targetMode: "dm_only",
      messageType: "server_setup_request",
      clientNoncePrefix: "kernel-dm",
      prepare: async () => makeSpec("DmOnly"),
      buildRow: (base, spec) => ({ ...base, spec, result: null }),
      summarize: (spec) => `Request ${spec.name}`,
    })
    expect(dmOnly.isNew).toBe(true)
    expect(dmOnly.row.channelId).toBe(first.row.channelId)
  })

  it("rejects non-owner/wrong-requester actors and enforces allowOwnerAsRequester", async () => {
    const allowCfg = { allowOwnerAsRequester: true, ErrorClass: TestApprovalError }
    const botCfg = { allowOwnerAsRequester: false, ErrorClass: TestApprovalError }
    await expect(assertApprovalActors(db, "owner", "foreign-bot", allowCfg)).rejects.toMatchObject({
      code: "REQUESTER_UNAVAILABLE",
      status: 409,
    })
    await expect(assertApprovalActors(db, "missing-owner", "bot-1", allowCfg)).rejects.toMatchObject({
      code: "REQUESTER_UNAVAILABLE",
      status: 409,
    })
    await expect(assertApprovalActors(db, "owner", "owner", botCfg)).rejects.toMatchObject({
      code: "REQUESTER_UNAVAILABLE",
      status: 409,
    })
    const selfActors = await assertApprovalActors(db, "owner", "owner", allowCfg)
    expect(selfActors.owner.id).toBe("owner")
    expect(selfActors.requester.id).toBe("owner")
  })

  it("supports 2-phase claim, concurrent 409, release, retry, finalize, and decline guard", async () => {
    const submitted = await opsBotOnly.submit(db, {
      ownerId: "owner",
      requesterId: "bot-1",
      requestId: "k-req-cas",
      targetMode: "dm_only",
      messageType: "server_setup_request",
      clientNoncePrefix: "kernel-cas",
      prepare: async () => makeSpec("CasSpace"),
      buildRow: (base, spec) => ({ ...base, spec, result: null }),
      summarize: (spec) => `Request ${spec.name}`,
    })

    await expect(opsBotOnly.claim(db, "stranger", "k-req-cas")).rejects.toMatchObject({
      code: "REQUEST_NOT_FOUND",
      status: 404,
    })

    const claim1 = await opsBotOnly.claim(db, "owner", "k-req-cas")
    expect(claim1.kind).toBe("claimed")
    if (claim1.kind !== "claimed") throw new Error("expected claim")

    await expect(opsBotOnly.claim(db, "owner", "k-req-cas")).rejects.toMatchObject({
      code: "DECISION_IN_PROGRESS",
      status: 409,
    })
    await expect(opsBotOnly.decline(db, "owner", "k-req-cas")).rejects.toMatchObject({
      code: "DECISION_IN_PROGRESS",
      status: 409,
    })

    await opsBotOnly.release(db, "owner", "k-req-cas", claim1.decisionNonce)

    const claim2 = await opsBotOnly.claim(db, "owner", "k-req-cas")
    expect(claim2.kind).toBe("claimed")
    if (claim2.kind !== "claimed") throw new Error("expected second claim")

    const finalized = await opsBotOnly.finalize(
      db,
      "owner",
      "k-req-cas",
      claim2.decisionNonce,
      {
        id: "srv-1",
        name: "casspace",
        discriminator: "1234",
        handle: "casspace#1234",
        defaultChannelId: "ch-1",
        channels: [],
      },
      submitted.row.messageId,
    )
    expect(finalized.changed).toBe(true)
    expect(finalized.row.status).toBe("approved")

    expect((await opsBotOnly.claim(db, "owner", "k-req-cas")).kind).toBe("already_decided")
    const afterDecline = await opsBotOnly.decline(db, "owner", "k-req-cas")
    expect(afterDecline.changed).toBe(false)
    expect(afterDecline.row.status).toBe("approved")

    sqlite
      .prepare("UPDATE community_message SET deleted_at = '2026-01-01T00:00:00Z' WHERE id = ?")
      .run(submitted.row.messageId)
    expect(await opsBotOnly.get(db, "k-req-cas", { ownerId: "owner" })).toBeNull()
  })

  it("hydrates DM messages using UNIQUE(message_id) index with zero table SCAN and scopes by viewer", async () => {
    const submitted = await opsBotOnly.submit(db, {
      ownerId: "owner",
      requesterId: "bot-1",
      requestId: "k-req-hydrate",
      targetMode: "dm_only",
      messageType: "server_setup_request",
      clientNoncePrefix: "kernel-hyd",
      prepare: async () => makeSpec("HydrateSpace"),
      buildRow: (base, spec) => ({ ...base, spec, result: null }),
      summarize: (spec) => `Request ${spec.name}`,
    })

    queryLog = []
    expect((await opsBotOnly.hydrate(db, [], "owner")).size).toBe(0)
    expect(queryLog).toHaveLength(0)

    queryLog = []
    const forOwner = await opsBotOnly.hydrate(db, [submitted.row.messageId], "owner")
    expect(forOwner.get(submitted.row.messageId)).toBe("k-req-hydrate")

    const selectQuery = queryLog.find((entry) =>
      entry.sql.includes("community_server_setup_request"),
    )
    expect(selectQuery).toBeDefined()
    const plan = sqlite
      .prepare(`EXPLAIN QUERY PLAN ${selectQuery!.sql}`)
      .all(...selectQuery!.params) as Array<{ detail: string }>
    const hasTableScan = plan.some(
      (row) => /\bSCAN\b/.test(row.detail) && row.detail.includes("community_server_setup_request"),
    )
    expect(hasTableScan).toBe(false)
    expect(plan.some((row) => row.detail.includes("SEARCH community_server_setup_request USING INDEX"))).toBe(true)

    expect((await opsBotOnly.hydrate(db, [submitted.row.messageId], "bot-1")).get(submitted.row.messageId)).toBe(
      "k-req-hydrate",
    )
    expect((await opsBotOnly.hydrate(db, [submitted.row.messageId], "stranger")).size).toBe(0)
  })
})
