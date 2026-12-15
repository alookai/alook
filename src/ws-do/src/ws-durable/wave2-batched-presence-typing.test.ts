import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { BUSINESS_SCHEMA_VERSION, createLogger, TYPING_INDICATOR_THROTTLE_MS, WS_EVENTS } from "@alook/shared"
import type { Database } from "@alook/shared/db"
import { createMigratedDb } from "../../../shared/test/helpers/migrated-db"
import { ChannelAccessCache } from "./channel-access-cache"
import type { UserConnectionState, WsDurableContext } from "./internal"
import { createScopeRoomState } from "./scope-room"

let currentDb: Database | null = null

vi.mock("@alook/shared/db", async () => {
  const actual = await vi.importActual<typeof import("@alook/shared/db")>("@alook/shared/db")
  return {
    ...actual,
    createDb: () => {
      if (!currentDb) throw new Error("test db not initialized")
      return currentDb
    },
    withD1Retry: <T>(fn: () => Promise<T>) => fn(),
  }
})

import { renewMachineBotsPresence } from "./machine-presence"
import { handleClientTypingStart } from "./typing-fanout"

const STAMP = "2026-12-15T00:00:00.000Z"

describe("Wave 2 batched machine-presence & DM typing-fanout against migrated SQLite", () => {
  let store: ReturnType<typeof createMigratedDb>

  beforeEach(() => {
    store = createMigratedDb()
    currentDb = store.db
  })

  afterEach(() => {
    currentDb = null
    store.sqlite.close()
  })

  function makeContext(stubFetch: ReturnType<typeof vi.fn>): {
    context: WsDurableContext
    idFromName: ReturnType<typeof vi.fn>
  } {
    const idFromName = vi.fn((name: string) => ({ name }))
    const env = {
      DB: {} as D1Database,
      WS_DO: {
        idFromName,
        get: vi.fn(() => ({ fetch: stubFetch })),
      } as unknown as DurableObjectNamespace,
    } as WsDurableContext["env"]
    const ctx = {
      getWebSockets: vi.fn(() => []),
      waitUntil: vi.fn(),
      storage: {
        get: vi.fn(async () => undefined),
        put: vi.fn(async () => undefined),
        delete: vi.fn(async () => false),
      },
    } as unknown as DurableObjectState
    return {
      idFromName,
      context: {
        ctx,
        env,
        log: createLogger({ service: "ws-do-batched-test" }),
        typingDedup: new Map(),
        typingFanoutChains: new Map(),
        typingDedupMs: TYPING_INDICATOR_THROTTLE_MS,
        subrequestBatchSize: 40,
        channelAccessCache: new ChannelAccessCache(),
        scopeRoom: createScopeRoomState(),
      },
    }
  }

  it("renewMachineBotPresence batches server lookups across bots into one room RPC per shared server and reports failures", async () => {
    store.sqlite
      .prepare(
        'INSERT INTO user (id,email,name,discriminator,image,"avatarVersion","isBot","ownerUserId","createdAt","updatedAt") VALUES (?,?,?,?,null,0,?,?,?,?)',
      )
      .run("owner_1", "owner@test", "Owner", "0001", 0, null, STAMP, STAMP)
    store.sqlite
      .prepare(
        'INSERT INTO user (id,email,name,discriminator,image,"avatarVersion","isBot","ownerUserId","createdAt","updatedAt") VALUES (?,?,?,?,null,0,?,?,?,?)',
      )
      .run("bot_a", "bota@test", "BotA", "9001", 1, "owner_1", STAMP, STAMP)
    store.sqlite
      .prepare(
        'INSERT INTO user (id,email,name,discriminator,image,"avatarVersion","isBot","ownerUserId","createdAt","updatedAt") VALUES (?,?,?,?,null,0,?,?,?,?)',
      )
      .run("bot_b", "botb@test", "BotB", "9002", 1, "owner_1", STAMP, STAMP)
    store.sqlite
      .prepare(
        "INSERT INTO community_machine (id,user_id,display_name,created_at,updated_at) VALUES ('mach_1','owner_1','Box',?,?)",
      )
      .run(STAMP, STAMP)
    store.sqlite
      .prepare(
        "INSERT INTO community_bot_binding (user_id,machine_id,runtime,is_active,created_at) VALUES ('bot_a','mach_1','claude',1,?),('bot_b','mach_1','claude',1,?)",
      )
      .run(STAMP, STAMP)
    store.sqlite
      .prepare(
        "INSERT INTO community_server (id,name,discriminator,owner_id,created_at) VALUES ('srv_shared','Shared','1001','owner_1',?),('srv_solo','Solo','1002','owner_1',?)",
      )
      .run(STAMP, STAMP)
    store.sqlite
      .prepare(
        "INSERT INTO community_server_member (id,server_id,user_id,role,joined_at) VALUES ('m1','srv_shared','bot_a','member',?),('m2','srv_shared','bot_b','member',?),('m3','srv_solo','bot_a','member',?)",
      )
      .run(STAMP, STAMP, STAMP)

    const sentPayloads: unknown[] = []
    const stubFetch = vi.fn(async (req: Request) => {
      sentPayloads.push(await req.json())
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    })
    const { context } = makeContext(stubFetch)

    const ok = await renewMachineBotsPresence(context, "mach_1")
    expect(ok).toBe(true)
    expect(stubFetch).toHaveBeenCalledTimes(2)
    expect(sentPayloads).toEqual(
      expect.arrayContaining([
        { userIds: expect.arrayContaining(["bot_a", "bot_b"]) },
        { userId: "bot_a" },
      ]),
    )

    // Throwing room RPC returns false gracefully without rejecting
    const failingFetch = vi.fn(async () => {
      throw new Error("room unavailable")
    })
    const { context: failCtx } = makeContext(failingFetch)
    expect(await renewMachineBotsPresence(failCtx, "mach_1")).toBe(false)
  })

  it("handleClientTypingStart uses checkFriendshipRelationsBatch on 1:1 DM for accepted, blocked, and unfriended peers", async () => {
    store.sqlite
      .prepare(
        'INSERT INTO user (id,email,name,discriminator,image,"avatarVersion","isBot","createdAt","updatedAt") VALUES (?,?,?,?,null,0,0,?,?)',
      )
      .run("alice", "alice@test", "Alice", "0001", STAMP, STAMP)
    store.sqlite
      .prepare(
        'INSERT INTO user (id,email,name,discriminator,image,"avatarVersion","isBot","createdAt","updatedAt") VALUES (?,?,?,?,null,0,0,?,?)',
      )
      .run("bob", "bob@test", "Bob", "0002", STAMP, STAMP)
    store.sqlite
      .prepare(
        "INSERT INTO community_channel (id,server_id,name,type,topic,position,archived,message_count,created_at,creator_id) VALUES ('dm_1',NULL,'','dm','',0,0,0,?,'alice')",
      )
      .run(STAMP)
    store.sqlite
      .prepare(
        "INSERT INTO community_channel_member (id,channel_id,user_id,relation,added_at) VALUES ('cm1','dm_1','alice','access',?),('cm2','dm_1','bob','access',?)",
      )
      .run(STAMP, STAMP)
    store.sqlite
      .prepare(
        "INSERT INTO community_friendship (id,requester_id,addressee_id,status,created_at,updated_at) VALUES ('fr_1','alice','bob','accepted',?,?)",
      )
      .run(STAMP, STAMP)

    const stubFetch = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }))
    const { context } = makeContext(stubFetch)
    const state: UserConnectionState = {
      communityContract: BUSINESS_SCHEMA_VERSION,
      type: "user",
      userId: "alice",
      authenticated: true,
      sessionId: "sess-1",
      sessionValidUntil: Date.now() + 600_000,
    }
    const payload = { type: WS_EVENTS.TYPING_START, channelId: "dm_1" }

    // 1. Accepted friend -> fans out typing to Bob's user DO
    await handleClientTypingStart(context, state, payload)
    expect(stubFetch).toHaveBeenCalledTimes(1)

    // 2. Blocked peer -> blocked immediately by checkFriendshipRelationsBatch
    store.sqlite.prepare("UPDATE community_friendship SET status = 'blocked' WHERE id = 'fr_1'").run()
    stubFetch.mockClear()
    context.typingDedup.clear()
    await handleClientTypingStart(context, state, payload)
    expect(stubFetch).not.toHaveBeenCalled()

    // 3. Unfriended peer -> blocked immediately
    store.sqlite.prepare("DELETE FROM community_friendship WHERE id = 'fr_1'").run()
    context.typingDedup.clear()
    await handleClientTypingStart(context, state, payload)
    expect(stubFetch).not.toHaveBeenCalled()
  })
})
