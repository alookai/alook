import type { DatabaseSync } from "node:sqlite"
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"
import { BUSINESS_SCHEMA_VERSION, COMMUNITY_CONTRACT_HEADER } from "@alook/shared"
import { app } from "../../app"
import {
  createBudgetedD1,
  createMigratedBudgetSqlite,
  signBetterAuthSessionCookie,
} from "../../../../shared/test/helpers/budget-d1"
import type { ApiEnv } from "../../types"

const TEST_SECRET = "bot-task-detail-wave-budget-secret"

describe("GET /api/community/bots/tasks/:messageId D1 serial-wave budget & Hide-My-Bots regression (real SQLite)", () => {
  let sqlite: DatabaseSync
  let budgeted: ReturnType<typeof createBudgetedD1>
  let env: ApiEnv

  const execCtx = {
    waitUntil: () => {},
    passThroughOnException: () => {},
  } as unknown as ExecutionContext

  const nowIso = "2026-12-23T10:00:00.000Z"
  const futureIso = "2027-12-23T10:00:00.000Z"

  const headers = (token = "tok-owner") => ({
    cookie: signBetterAuthSessionCookie(token, TEST_SECRET),
    origin: "http://localhost:3000",
    [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
  })

  const callApi = (path: string, token = "tok-owner") =>
    app.fetch(new Request(`http://localhost:3000${path}`, { headers: headers(token) }), env, execCtx)

  beforeAll(() => {
    sqlite = createMigratedBudgetSqlite()

    const insertUser = sqlite.prepare(
      `INSERT INTO user (id, name, email, emailVerified, image, createdAt, updatedAt, discriminator, isBot, ownerUserId, deletedAt)
       VALUES (?, ?, ?, 1, NULL, ?, ?, ?, ?, ?, NULL)`,
    )
    const insertSession = sqlite.prepare(
      `INSERT INTO session (id, token, userId, expiresAt, createdAt, updatedAt, ipAddress, userAgent)
       VALUES (?, ?, ?, ?, ?, ?, NULL, NULL)`,
    )
    const insertServerMember = sqlite.prepare(
      `INSERT INTO community_server_member (id, server_id, user_id, role, joined_at, hide_my_bots)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    const insertMachine = sqlite.prepare(
      `INSERT INTO community_machine (id, user_id, display_name, hostname, platform, arch, os_release, daemon_version, available_runtimes, status, created_at, updated_at)
       VALUES (?, ?, ?, 'host', 'darwin', 'arm64', '24.0', '1.0.0', '[]', 'online', ?, ?)`,
    )
    const insertBinding = sqlite.prepare(
      `INSERT INTO community_bot_binding (user_id, machine_id, runtime, is_active, created_at)
       VALUES (?, ?, 'claude', 1, ?)`,
    )
    const insertMessage = sqlite.prepare(
      `INSERT INTO community_message (id, channel_id, author_id, content, type, mention_type, reply_to_id, embeds, created_at, seq)
       VALUES (?, ?, ?, ?, 'default', NULL, ?, NULL, ?, ?)`,
    )
    const insertMark = sqlite.prepare(
      `INSERT INTO community_message_mark (id, user_id, channel_id, message_id, note, following, blocked, blocked_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    const insertEvent = sqlite.prepare(
      `INSERT INTO community_bot_task_event (id, owner_user_id, bot_id, channel_id, message_id, kind, note, blocked_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )

    insertUser.run("u-owner", "Owner", "owner@example.com", nowIso, nowIso, "1001", 0, null)
    insertUser.run("u-peer-vis", "PeerVisOwner", "pv@example.com", nowIso, nowIso, "1002", 0, null)
    insertUser.run("u-peer-hid", "PeerHidOwner", "ph@example.com", nowIso, nowIso, "1003", 0, null)
    insertUser.run("u-outsider", "Outsider", "out@example.com", nowIso, nowIso, "1004", 0, null)
    insertUser.run("u-secret-blocker", "SecretBlocker", "sb@example.com", nowIso, nowIso, "1005", 0, null)
    insertUser.run("b-own", "OwnBot", "own@bots.local", nowIso, nowIso, "2001", 1, "u-owner")
    insertUser.run("b-peer-vis", "VisiblePeer", "vis@bots.local", nowIso, nowIso, "2002", 1, "u-peer-vis")
    insertUser.run("b-peer-hid", "HiddenPeer", "hid@bots.local", nowIso, nowIso, "2003", 1, "u-peer-hid")

    insertSession.run("sess-owner", "tok-owner", "u-owner", futureIso, nowIso, nowIso)
    insertSession.run("sess-outsider", "tok-outsider", "u-outsider", futureIso, nowIso, nowIso)

    insertMachine.run("m-owner", "u-owner", "Owner Mac", nowIso, nowIso)
    insertMachine.run("m-pv", "u-peer-vis", "PV Mac", nowIso, nowIso)
    insertMachine.run("m-ph", "u-peer-hid", "PH Mac", nowIso, nowIso)
    insertBinding.run("b-own", "m-owner", nowIso)
    insertBinding.run("b-peer-vis", "m-pv", nowIso)
    insertBinding.run("b-peer-hid", "m-ph", nowIso)

    sqlite.prepare(
      `INSERT INTO community_server (id, name, discriminator, description, owner_id, icon, official, created_at)
       VALUES ('srv-1', 'PerfLab', '0001', '', 'u-owner', NULL, 0, ?)`,
    ).run(nowIso)
    insertServerMember.run("sm-owner", "srv-1", "u-owner", "owner", nowIso, 0)
    insertServerMember.run("sm-pv", "srv-1", "u-peer-vis", "member", nowIso, 0)
    // hide_my_bots = 1 keeps b-peer-hid fail-closed hidden for everyone in srv-1
    insertServerMember.run("sm-ph", "srv-1", "u-peer-hid", "member", nowIso, 1)
    insertServerMember.run("sm-b-own", "srv-1", "b-own", "member", nowIso, 0)
    insertServerMember.run("sm-b-pv", "srv-1", "b-peer-vis", "member", nowIso, 0)
    insertServerMember.run("sm-b-ph", "srv-1", "b-peer-hid", "member", nowIso, 1)

    sqlite.prepare(
      `INSERT INTO community_category (id, server_id, name, position, private)
       VALUES ('cat-pub', 'srv-1', 'Public', 0, 0), ('cat-priv', 'srv-1', 'Private', 1, 1)`,
    ).run()
    sqlite.prepare(
      `INSERT INTO community_channel (id, server_id, category_id, name, type, topic, position, parent_channel_id, creator_id, message_count, archived, parent_message_id, last_message_at, created_at, posting_policy, bot_default_permission)
       VALUES
         ('ch-pub', 'srv-1', 'cat-pub', 'general', 'text', '', 0, NULL, 'u-owner', 10, 0, NULL, ?, ?, 'everyone', 'write'),
         ('ch-priv', 'srv-1', 'cat-priv', 'secret', 'text', '', 1, NULL, 'u-peer-vis', 1, 0, NULL, ?, ?, 'everyone', 'write')`,
    ).run(nowIso, nowIso, nowIso, nowIso)

    // Private channel task (u-owner is NOT a member of cat-priv channel)
    insertMessage.run("msg-priv", "ch-priv", "u-peer-vis", "Private task", null, "2026-12-23T09:00:00.000Z", 1)

    // 1. Single-bot task with 2 ordered source attachments AND source replyToId (no reply attachments, no blockers)
    insertMessage.run("msg-quoted", "ch-pub", "u-owner", "Quoted context", null, "2026-12-23T09:00:00.000Z", 1)
    insertMessage.run("msg-solo", "ch-pub", "u-owner", "Solo task with spec", "msg-quoted", "2026-12-23T09:01:00.000Z", 2)
    sqlite.prepare(
      `INSERT INTO community_attachment (id, uploader_id, r2_key, filename, content_type, size, width, height, created_at)
       VALUES
         ('att-solo-1', 'u-owner', 'k/solo-1.png', 'solo-1.png', 'image/png', 1024, 200, 100, ?),
         ('att-solo', 'u-owner', 'k/solo.png', 'solo.png', 'image/png', 1024, 200, 100, ?)`,
    ).run(nowIso, nowIso)
    sqlite.prepare(
      `INSERT INTO community_message_attachment (message_id, attachment_id, position) VALUES ('msg-solo', 'att-solo-1', 1), ('msg-solo', 'att-solo', 0)`,
    ).run()
    insertMark.run("mk-solo", "b-own", "ch-pub", "msg-solo", "Working", 1, 0, null, "2026-12-23T09:01:10.000Z", "2026-12-23T09:01:10.000Z")
    insertEvent.run("ev-solo-1", "u-owner", "b-own", "ch-pub", "msg-solo", "marked", "Working", null, "2026-12-23T09:01:10.000Z")

    // 2. Multi-bot task: visible peer events + owned blocker + reply attachment (no hidden peer pagination overflow)
    insertMessage.run("msg-multi", "ch-pub", "u-owner", "Multi-bot task", null, "2026-12-23T09:10:00.000Z", 3)
    insertMessage.run("msg-multi-r1", "ch-pub", "b-own", "Attached screenshot", "msg-multi", "2026-12-23T09:11:00.000Z", 4)
    sqlite.prepare(
      `INSERT INTO community_attachment (id, uploader_id, r2_key, filename, content_type, size, width, height, created_at)
       VALUES ('att-reply', 'b-own', 'k/reply.png', 'reply.png', 'image/png', 2048, 320, 180, ?)`,
    ).run(nowIso)
    sqlite.prepare(
      `INSERT INTO community_message_attachment (message_id, attachment_id, position) VALUES ('msg-multi-r1', 'att-reply', 0)`,
    ).run()
    insertMark.run("mk-m-own", "b-own", "ch-pub", "msg-multi", "Waiting on Owner", 0, 1, '["u-owner"]', "2026-12-23T09:10:10.000Z", "2026-12-23T09:12:00.000Z")
    insertMark.run("mk-m-vis", "b-peer-vis", "ch-pub", "msg-multi", "Reviewing", 1, 0, null, "2026-12-23T09:10:20.000Z", "2026-12-23T09:11:30.000Z")
    insertEvent.run("ev-m-1", "u-owner", "b-own", "ch-pub", "msg-multi", "blocked", "Waiting on Owner", '["u-owner"]', "2026-12-23T09:12:00.000Z")
    insertEvent.run("ev-m-2", "u-peer-vis", "b-peer-vis", "ch-pub", "msg-multi", "progress", "Reviewing", null, "2026-12-23T09:11:30.000Z")

    // 3. Multi-bot task with hasMoreEvents + hiddenPeerBotIds > 0 + hidden peer blocked mark (fail-closed Hide My Bots)
    insertMessage.run("msg-hmb", "ch-pub", "u-owner", "HMB task", null, "2026-12-23T09:20:00.000Z", 5)
    insertMark.run("mk-h-own", "b-own", "ch-pub", "msg-hmb", "Own running", 1, 0, null, "2026-12-23T09:20:10.000Z", "2026-12-23T09:20:10.000Z")
    insertMark.run("mk-h-hid", "b-peer-hid", "ch-pub", "msg-hmb", "Stealth blocked", 0, 1, '["u-secret-blocker"]', "2026-12-23T09:20:20.000Z", "2026-12-23T09:20:20.000Z")
    // 1 older owned event + 3 newer hidden-peer events, queried with ?limit=2 so initial page overflows with hidden events
    insertEvent.run("ev-h-own", "u-owner", "b-own", "ch-pub", "msg-hmb", "marked", "Own started", null, "2026-12-23T09:21:00.000Z")
    insertEvent.run("ev-h-hid-1", "u-peer-hid", "b-peer-hid", "ch-pub", "msg-hmb", "progress", "Stealth 1", null, "2026-12-23T09:22:00.000Z")
    insertEvent.run("ev-h-hid-2", "u-peer-hid", "b-peer-hid", "ch-pub", "msg-hmb", "progress", "Stealth 2", null, "2026-12-23T09:23:00.000Z")
    insertEvent.run("ev-h-hid-3", "u-peer-hid", "b-peer-hid", "ch-pub", "msg-hmb", "blocked", "Stealth 3", '["u-secret-blocker"]', "2026-12-23T09:24:00.000Z")

    // 4. Multi-bot task where a foreign peer bot is blocked on a distinct user (peer mark excluded from owned-bot view)
    insertMessage.run("msg-peer-blk", "ch-pub", "u-owner", "Peer-only blocker task", null, "2026-12-23T09:30:00.000Z", 6)
    insertMark.run("mk-pb-own", "b-own", "ch-pub", "msg-peer-blk", "Own running", 1, 0, null, "2026-12-23T09:30:10.000Z", "2026-12-23T09:30:10.000Z")
    insertMark.run("mk-pb-vis", "b-peer-vis", "ch-pub", "msg-peer-blk", "Blocked on PeerVisOwner", 0, 1, '["u-peer-vis"]', "2026-12-23T09:30:20.000Z", "2026-12-23T09:30:20.000Z")
    insertEvent.run("ev-pb-1", "u-peer-vis", "b-peer-vis", "ch-pub", "msg-peer-blk", "blocked", "Blocked on PeerVisOwner", '["u-peer-vis"]', "2026-12-23T09:30:20.000Z")

    // 5. Other human teammate (included), hidden foreign bot in server with hide_my_bots=1 (included as human!),
    // visible foreign bot running (404), owner's own bot even with hide_my_bots=1 (404), and visible bot blockedBy owner (200)
    insertMessage.run("msg-human-teammate", "ch-pub", "u-peer-vis", "Teammate human request", null, "2026-12-23T09:40:00.000Z", 7)
    insertMark.run("mk-ht-own", "b-own", "ch-pub", "msg-human-teammate", "Helping teammate", 1, 0, null, "2026-12-23T09:40:10.000Z", "2026-12-23T09:40:10.000Z")
    insertMessage.run("msg-hidden-foreign-bot", "ch-pub", "b-peer-hid", "Hidden foreign bot request", null, "2026-12-23T09:40:30.000Z", 10)
    insertMark.run("mk-hfb-own", "b-own", "ch-pub", "msg-hidden-foreign-bot", "Helping hidden bot as human", 1, 0, null, "2026-12-23T09:40:40.000Z", "2026-12-23T09:40:40.000Z")
    insertMessage.run("msg-own-bot-chatter", "ch-pub", "b-own", "Owner own bot chatter", null, "2026-12-23T09:40:50.000Z", 11)
    insertMark.run("mk-obc-own", "b-own", "ch-pub", "msg-own-bot-chatter", "Self chatter", 1, 0, null, "2026-12-23T09:40:55.000Z", "2026-12-23T09:40:55.000Z")
    insertMessage.run("msg-bot-chatter", "ch-pub", "b-peer-vis", "Bot chatter", null, "2026-12-23T09:41:00.000Z", 8)
    insertMark.run("mk-bc-own", "b-own", "ch-pub", "msg-bot-chatter", "Bot-to-bot note", 1, 0, null, "2026-12-23T09:41:10.000Z", "2026-12-23T09:41:10.000Z")
    insertMessage.run("msg-bot-blocked-owner", "ch-pub", "b-peer-vis", "Bot escalation", null, "2026-12-23T09:42:00.000Z", 9)
    insertMark.run("mk-bbo-own", "b-own", "ch-pub", "msg-bot-blocked-owner", "Need owner decision", 1, 1, '["u-owner"]', "2026-12-23T09:42:10.000Z", "2026-12-23T09:42:10.000Z")

    budgeted = createBudgetedD1(sqlite)
    env = {
      DB: budgeted.d1,
      BETTER_AUTH_SECRET: TEST_SECRET,
      BETTER_AUTH_URL: "http://localhost:3000",
      WS_INTERNAL_SECRET: "ws-secret",
    } as unknown as ApiEnv
  })

  afterAll(() => {
    sqlite.close()
  })

  beforeEach(() => {
    budgeted.reset()
  })

  it("single-bot task with source attachment + source replyTo completes in <= 3 total D1 waves (2 post-auth) on primary", async () => {
    const res = await callApi("/api/community/bots/tasks/msg-solo")
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      sourceMessage: { id: string; attachments?: Array<{ id: string }>; replyTo?: { id: string; text: string } }
      events: Array<{ id: string }>
    }
    expect(body.sourceMessage.id).toBe("msg-solo")
    expect(body.sourceMessage.attachments?.map((a) => a.id)).toEqual(["att-solo", "att-solo-1"])
    expect(body.sourceMessage.replyTo).toMatchObject({ id: "msg-quoted", text: "Quoted context" })
    expect(body.events.map((e) => e.id)).toEqual(["ev-solo-1"])

    // Wave 0: auth | Wave 1: preflight batch (3 SQL) | Wave 2: detail batch (10 SQL incl. sourceAttachments + sourceReplyTo)
    expect(budgeted.counters.d1Waves).toBeLessThanOrEqual(3)
    expect(budgeted.counters.d1Batches).toBe(2)
    expect(budgeted.counters.d1Queries).toBeLessThanOrEqual(14)
    expect(budgeted.counters.withSessionModes).toEqual(["first-primary", "first-primary"])
  })

  it("multi-bot task (with visible foreign peer bot excluded) completes in <= 4 total D1 waves (3 post-auth) with 0 peer leakage", async () => {
    const res = await callApi("/api/community/bots/tasks/msg-multi")
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      task: { status: string; blockedBy?: Array<{ id: string }>; participants: Array<{ botId: string }> }
      replies: Array<{ id: string; attachments?: Array<{ id: string }> }>
      events: Array<{ id: string; botId: string }>
    }
    expect(body.task.status).toBe("blocked")
    expect(body.task.blockedBy?.map((b) => b.id)).toEqual(["u-owner"])
    expect(body.task.participants.map((p) => p.botId)).toEqual(["b-own"])
    expect(body.replies[0]?.attachments?.map((a) => a.id)).toEqual(["att-reply"])
    expect(body.events.map((e) => e.id)).toEqual(["ev-m-1"])

    // Wave 0: auth | Wave 1: preflight | Wave 2: detail (owned bots only in SQL) | Wave 3: Promise.all([hydrateReplies, resolveOwnedBlockers])
    expect(budgeted.counters.d1Waves).toBeLessThanOrEqual(4)
    expect(budgeted.counters.d1Batches).toBe(2)
    expect(budgeted.counters.d1Queries).toBeLessThanOrEqual(14)
  })

  it("historical pagination (?before=) routes data reads to first-unconstrained replica", async () => {
    const res = await callApi(
      `/api/community/bots/tasks/msg-multi?before=${encodeURIComponent("2026-12-23T09:12:00.000Z|ev-m-1")}`,
    )
    expect(res.status).toBe(200)
    const body = (await res.json()) as { replies: Array<{ id: string }>; events: Array<{ id: string }> }
    expect(body.replies.map((r) => r.id)).toEqual(["msg-multi-r1"])
    expect(body.events).toEqual([])

    // Auth middleware uses first-primary; route data queries use first-unconstrained for ?before=
    expect(budgeted.counters.withSessionModes).toEqual(["first-primary", "first-unconstrained"])
    expect(budgeted.counters.d1Waves).toBeLessThanOrEqual(4)
    expect(budgeted.counters.d1Batches).toBe(2)
    expect(budgeted.counters.d1Queries).toBeLessThanOrEqual(14)
  })

  it("owned-only SQL filtering excludes hidden peer bots with 0 re-fetch waves and completes in <= 3 total D1 waves", async () => {
    const res = await callApi("/api/community/bots/tasks/msg-hmb?limit=2")
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      task: { status: string; blockedBy?: unknown[]; participants: Array<{ botId: string }> }
      events: Array<{ id: string; botId: string }>
      hasMoreOlder: boolean
      nextBeforeCursor: string | null
    }
    expect(body.task.status).toBe("running")
    expect(body.task.blockedBy).toBeUndefined()
    expect(body.task.participants.map((p) => p.botId)).toEqual(["b-own"])
    expect(body.events.map((e) => e.id)).toEqual(["ev-h-own"])
    expect(body.hasMoreOlder).toBe(false)
    expect(body.nextBeforeCursor).toBeNull()
    const rawJson = JSON.stringify(body)
    expect(rawJson).not.toContain("b-peer-hid")
    expect(rawJson).not.toContain("HiddenPeer")
    expect(rawJson).not.toContain("u-secret-blocker")
    expect(rawJson).not.toContain("SecretBlocker")

    // Wave 0: auth | Wave 1: preflight | Wave 2: detail (0 peer lookup, 0 re-fetch wave!)
    expect(budgeted.counters.d1Waves).toBeLessThanOrEqual(3)
    expect(budgeted.counters.d1Batches).toBe(2)
    expect(budgeted.counters.d1Queries).toBeLessThanOrEqual(11)
  })

  it("excludes foreign peer-only blocked mark so task stays running with 0 peer blocker lookups (<= 3 waves)", async () => {
    const res = await callApi("/api/community/bots/tasks/msg-peer-blk")
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      task: { status: string; blockedBy?: Array<{ id: string; name: string }>; participants: Array<{ botId: string }> }
      events: Array<{ id: string; blockedBy?: Array<{ id: string }> }>
    }
    expect(body.task.status).toBe("running")
    expect(body.task.blockedBy).toBeUndefined()
    expect(body.task.participants.map((p) => p.botId)).toEqual(["b-own"])
    expect(body.events).toEqual([])
    expect(budgeted.counters.d1Waves).toBeLessThanOrEqual(3)
    expect(budgeted.counters.d1Batches).toBe(2)
    expect(budgeted.counters.d1Queries).toBeLessThanOrEqual(11)
  })

  it("unauthorized private channel request returns 404 in <= 2 waves (preflight only, zero detail queries)", async () => {
    const res = await callApi("/api/community/bots/tasks/msg-priv")
    expect(res.status).toBe(404)
    expect(budgeted.counters.d1Waves).toBeLessThanOrEqual(2)
    expect(budgeted.counters.d1Batches).toBe(1)
    expect(budgeted.counters.d1Queries).toBeLessThanOrEqual(4)
    expect(budgeted.counters.sqlLog.some((sql) => sql.includes("community_bot_task_event"))).toBe(false)
  })

  it("honors Hide My Bots across list & detail: includes human teammates & hidden foreign bots while excluding visible bots and owner's own bots unless blockedBy owner", async () => {
    const listRes = await callApi("/api/community/bots/tasks")
    expect(listRes.status).toBe(200)
    const listBody = (await listRes.json()) as {
      tasks: Array<{ id: string; author?: Record<string, unknown> }>
    }
    const ids = listBody.tasks.map((t) => t.id)
    expect(ids).toContain("msg-human-teammate")
    expect(ids).toContain("msg-hidden-foreign-bot")
    expect(ids).toContain("msg-bot-blocked-owner")
    expect(ids).not.toContain("msg-bot-chatter")
    expect(ids).not.toContain("msg-own-bot-chatter")
    // Verify author metadata on list tasks with zero Hide-My-Bots leakage & 0 extra D1 waves
    const byId = new Map(listBody.tasks.map((t) => [t.id, t]))
    expect(byId.get("msg-human-teammate")?.author).toEqual({
      id: "u-peer-vis",
      name: "PeerVisOwner",
      avatar: "P",
    })
    const hiddenBotAuthor = byId.get("msg-hidden-foreign-bot")?.author
    expect(hiddenBotAuthor).toEqual({
      id: "b-peer-hid",
      name: "HiddenPeer",
      avatar: "H",
    })
    expect("isBot" in hiddenBotAuthor!).toBe(false)
    expect("discriminator" in hiddenBotAuthor!).toBe(false)
    expect(budgeted.counters.d1Waves).toBeLessThanOrEqual(4)

    budgeted.reset()
    const teammateRes = await callApi("/api/community/bots/tasks/msg-human-teammate")
    expect(teammateRes.status).toBe(200)
    const teammateBody = (await teammateRes.json()) as { task: { author?: Record<string, unknown> } }
    expect(teammateBody.task.author).toEqual({
      id: "u-peer-vis",
      name: "PeerVisOwner",
      avatar: "P",
    })

    const hiddenForeignRes = await callApi("/api/community/bots/tasks/msg-hidden-foreign-bot")
    expect(hiddenForeignRes.status).toBe(200)
    const hiddenForeignBody = (await hiddenForeignRes.json()) as {
      task: { author?: Record<string, unknown> }
    }
    expect(hiddenForeignBody.task.author).toEqual({
      id: "b-peer-hid",
      name: "HiddenPeer",
      avatar: "H",
    })
    expect("isBot" in hiddenForeignBody.task.author!).toBe(false)

    const ownBotRes = await callApi("/api/community/bots/tasks/msg-own-bot-chatter")
    expect(ownBotRes.status).toBe(404)

    const botChatterRes = await callApi("/api/community/bots/tasks/msg-bot-chatter")
    expect(botChatterRes.status).toBe(404)

    const botBlockedOwnerRes = await callApi("/api/community/bots/tasks/msg-bot-blocked-owner")
    expect(botBlockedOwnerRes.status).toBe(200)
    const body = (await botBlockedOwnerRes.json()) as {
      task: { status: string; author?: Record<string, unknown>; blockedBy?: Array<{ id: string }> }
    }
    expect(body.task.status).toBe("blocked")
    expect(body.task.author).toEqual({ id: "b-peer-vis", name: "VisiblePeer", avatar: "V" })
    expect(body.task.blockedBy?.map((b) => b.id)).toEqual(["u-owner"])
  })
})
