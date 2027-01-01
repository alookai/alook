import type { DatabaseSync } from "node:sqlite"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { BUSINESS_SCHEMA_VERSION, COMMUNITY_CONTRACT_HEADER } from "@alook/shared"
import { createDb, queries } from "@alook/shared/db"
import { app } from "../app"
import {
  createBudgetedD1,
  createMigratedBudgetSqlite,
  signBetterAuthSessionCookie,
} from "../../../shared/test/helpers/budget-d1"
import type { ApiEnv } from "../types"

const TEST_SECRET = "schedule-source-status-test-secret"

type ScheduleEventDto = {
  id: string
  description: string
  sourceMessage: {
    id: string
    accessible: boolean
    status: string
    deliveryStatus?: string
    ref: string | null
    channelRef: string | null
    channelId?: string | null
    serverId?: string | null
    seq: number | null
    preview: string | null
  }
  lastExecution: { status: string; ackResult?: string | null } | null
}

describe("Schedule source status 5-branch API contract, precedence & privacy", () => {
  let sqlite: DatabaseSync
  let budgeted: ReturnType<typeof createBudgetedD1>
  let env: ApiEnv
  let botABearer: string
  let botBBearer: string

  const nowMs = Date.now()
  const nowIso = new Date(nowMs).toISOString()
  const futureIso = new Date(nowMs + 30 * 86_400_000).toISOString()

  const humanHeaders = (token = "tok-owner") => ({
    cookie: signBetterAuthSessionCookie(token, TEST_SECRET),
    [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
  })

  const callApi = (path: string, init?: RequestInit) =>
    app.fetch(new Request(`http://localhost:3000${path}`, init), env, {
      waitUntil: () => {},
      passThroughOnException: () => {},
    } as unknown as ExecutionContext)

  beforeAll(async () => {
    sqlite = createMigratedBudgetSqlite()
    sqlite.exec("BEGIN")

    const insertUser = sqlite.prepare(
      `INSERT INTO user (id, name, email, emailVerified, image, createdAt, updatedAt,
        discriminator, isBot, ownerUserId, deletedAt)
       VALUES (?, ?, ?, 1, NULL, ?, ?, ?, ?, ?, ?)`,
    )
    insertUser.run("owner", "Owner", "owner@s.test", nowIso, nowIso, "0001", 0, null, null)
    insertUser.run("ext_h", "External", "ext@s.test", nowIso, nowIso, "0002", 0, null, null)
    insertUser.run("del_peer", "DeletedPeer", "del@s.test", nowIso, nowIso, "0003", 0, null, nowIso)
    insertUser.run("bot_a", "BotA", "ba@bot.alook.internal", nowIso, nowIso, "1001", 1, "owner", null)
    insertUser.run("bot_b", "BotB", "bb@bot.alook.internal", nowIso, nowIso, "1002", 1, "owner", null)
    insertUser.run("bot_ro", "BotRo", "bro@bot.alook.internal", nowIso, nowIso, "1003", 1, "owner", null)

    sqlite.prepare(
      `INSERT INTO session (id, token, userId, expiresAt, createdAt, updatedAt)
       VALUES ('s-owner', 'tok-owner', 'owner', ?, ?, ?)`,
    ).run(futureIso, nowIso, nowIso)

    sqlite.prepare(
      `INSERT INTO community_machine
        (id, user_id, display_name, hostname, platform, arch, status,
         available_runtimes, last_seen_at, created_at, updated_at)
       VALUES ('m-1', 'owner', 'Mac', 'mac.local', 'darwin', 'arm64', 'online', '[]', ?, ?, ?)`,
    ).run(nowIso, nowIso, nowIso)
    sqlite.prepare(
      `INSERT INTO community_bot_binding (user_id, machine_id, runtime, is_active, created_at)
       VALUES ('bot_a', 'm-1', 'claude', 1, ?), ('bot_b', 'm-1', 'claude', 1, ?),
              ('bot_ro', 'm-1', 'claude', 1, ?)`,
    ).run(nowIso, nowIso, nowIso)

    sqlite.prepare(
      `INSERT INTO community_server (id, name, discriminator, description, owner_id, created_at)
       VALUES ('srv_1', 'Acme', '1024', '', 'owner', ?)`,
    ).run(nowIso)
    sqlite.prepare(
      `INSERT INTO community_server_member
        (id, server_id, user_id, role, hide_my_bots, bot_access_mode, joined_at)
       VALUES
        ('sm_o', 'srv_1', 'owner', 'owner', 0, 'read_write', ?),
        ('sm_ba', 'srv_1', 'bot_a', 'member', 0, 'read_write', ?),
        ('sm_bro', 'srv_1', 'bot_ro', 'member', 0, 'read_only', ?)`,
    ).run(nowIso, nowIso, nowIso)

    const insertCh = sqlite.prepare(
      `INSERT INTO community_channel
        (id, server_id, category_id, name, type, topic, position, parent_channel_id,
         creator_id, message_count, archived, parent_message_id, posting_policy,
         bot_default_permission, last_seq, last_visible_seq, created_at)
       VALUES (?, ?, NULL, ?, ?, '', 0, NULL, ?, 1, ?, NULL, 'everyone', ?, 1, 1, ?)`,
    )
    insertCh.run("ch_open", "srv_1", "engineering", "text", "owner", 0, "write", nowIso)
    insertCh.run("ch_arch", "srv_1", "archived-ops", "text", "owner", 1, "write", nowIso)
    insertCh.run("ch_muted", "srv_1", "muted-ops", "text", "owner", 0, "write", nowIso)
    insertCh.run("dm_bots", null, null, "dm", null, 0, "write", nowIso)
    insertCh.run("dm_unfriend", null, null, "dm", null, 0, "write", nowIso)
    insertCh.run("dm_del_peer", null, null, "dm", null, 0, "write", nowIso)

    const insertMsg = sqlite.prepare(
      `INSERT INTO community_message
        (id, author_id, content, channel_id, type, seq, created_at, deleted_at)
       VALUES (?, ?, ?, ?, 'default', ?, ?, ?)`,
    )
    insertMsg.run("m_open", "owner", "Standup anchor", "ch_open", 1, nowIso, null)
    insertMsg.run("m_open_softdel", "owner", "Deleted anchor", "ch_open", 2, nowIso, nowIso)
    insertMsg.run("m_arch_live", "owner", "Archived live anchor", "ch_arch", 1, nowIso, null)
    insertMsg.run("m_arch_del", "owner", "Archived deleted anchor", "ch_arch", 2, nowIso, nowIso)
    insertMsg.run("m_muted", "owner", "Muted anchor", "ch_muted", 1, nowIso, null)
    insertMsg.run("m_dm_live", "bot_a", "Secret bot-to-bot DM text", "dm_bots", 1, nowIso, null)
    insertMsg.run("m_dm_del", "bot_a", "Deleted hidden DM text", "dm_bots", 2, nowIso, nowIso)
    insertMsg.run("m_dm_unfriend", "bot_a", "Unfriended DM", "dm_unfriend", 1, nowIso, null)
    insertMsg.run("m_dm_del_peer", "bot_a", "Deleted peer DM", "dm_del_peer", 1, nowIso, null)

    sqlite.prepare(
      `INSERT INTO community_channel
        (id, server_id, category_id, name, type, topic, position, parent_channel_id,
         creator_id, message_count, archived, parent_message_id, posting_policy,
         bot_default_permission, last_seq, last_visible_seq, created_at)
       VALUES ('th_dm_arch', NULL, NULL, 'Archived DM Thread', 'thread', '', 0, 'dm_bots',
         'bot_a', 1, 1, 'm_dm_live', 'everyone', 'write', 1, 1, ?)`,
    ).run(nowIso)
    insertMsg.run("m_dm_arch", "bot_a", "Archived hidden DM thread", "th_dm_arch", 1, nowIso, null)

    sqlite.prepare(
      `INSERT INTO community_channel_member (id, channel_id, user_id, relation, source, added_at)
       VALUES
        ('c1', 'dm_bots', 'bot_a', 'access', 'added', ?),
        ('c2', 'dm_bots', 'bot_b', 'access', 'added', ?),
        ('c3', 'dm_unfriend', 'bot_a', 'access', 'added', ?),
        ('c4', 'dm_unfriend', 'ext_h', 'access', 'added', ?),
        ('c5', 'dm_del_peer', 'bot_a', 'access', 'added', ?),
        ('c6', 'dm_del_peer', 'del_peer', 'access', 'added', ?)`,
    ).run(nowIso, nowIso, nowIso, nowIso, nowIso, nowIso)

    sqlite.prepare(
      `INSERT INTO community_friendship (id, requester_id, addressee_id, status, created_at, updated_at)
       VALUES
        ('f1', 'bot_a', 'bot_b', 'accepted', ?, ?),
        ('f2', 'bot_a', 'del_peer', 'accepted', ?, ?)`,
    ).run(nowIso, nowIso, nowIso, nowIso)

    sqlite.prepare(
      `INSERT INTO community_notification_setting (id, user_id, server_id, channel_id, level)
       VALUES ('ns1', 'bot_a', NULL, 'ch_muted', 'nothing')`,
    ).run()

    const insertEv = sqlite.prepare(
      `INSERT INTO community_schedule_event
        (id, owner_user_id, created_by_user_id, title, description, start_at_ms,
         duration_minutes, time_zone, recurrence_json, occurrence_count, next_run_at_ms,
         source_message_id, source_channel_id, version, created_at_ms, updated_at_ms)
       VALUES (?, 'owner', ?, ?, ?, ?, 30, 'UTC', NULL, 0, ?, ?, ?, 1, ?, ?)`,
    )
    const t = nowMs + 3_600_000
    insertEv.run("ev_b1", "bot_a", "Branch 1", "Public ok", t, t, "m_open", "ch_open", nowMs, nowMs)
    insertEv.run("ev_b2", "bot_a", "Branch 2", "Private prompt", t + 1, t + 1, "m_dm_live", "dm_bots", nowMs, nowMs)
    insertEv.run(
      "ev_b3_unfriend", "bot_a", "B3 Unfriend", "Unfriend desc",
      t + 2, t + 2, "m_dm_unfriend", "dm_unfriend", nowMs, nowMs,
    )
    insertEv.run(
      "ev_b3_del_peer", "bot_a", "B3 DelPeer", "",
      t + 3, t + 3, "m_dm_del_peer", "dm_del_peer", nowMs, nowMs,
    )
    insertEv.run("ev_b3_kicked", "bot_b", "B3 Kicked", "", t + 4, t + 4, "m_open", "ch_open", nowMs, nowMs)
    insertEv.run("ev_b3_kicked_del", "bot_b", "B3 P1>P2", "", t + 5, t + 5, "m_open_softdel", "ch_open", nowMs, nowMs)
    insertEv.run("ev_b4_arch", "bot_a", "B4 Archived", "", t + 6, t + 6, "m_arch_live", "ch_arch", nowMs, nowMs)
    insertEv.run("ev_b4_ro", "bot_ro", "B4 ReadOnly", "", t + 7, t + 7, "m_open", "ch_open", nowMs, nowMs)
    insertEv.run("ev_b4_muted", "bot_a", "B4 Muted", "", t + 8, t + 8, "m_muted", "ch_muted", nowMs, nowMs)
    insertEv.run(
      "ev_b4_hidden_arch", "bot_a", "B4 HiddenArch", "",
      t + 12, t + 12, "m_dm_arch", "th_dm_arch", nowMs, nowMs,
    )
    insertEv.run("ev_b5_softdel", "bot_a", "B5 SoftDel", "", t + 9, t + 9, "m_open_softdel", "ch_open", nowMs, nowMs)
    insertEv.run("ev_b5_arch_del", "bot_a", "B5 P2>P3", "", t + 10, t + 10, "m_arch_del", "ch_arch", nowMs, nowMs)
    insertEv.run("ev_b5_hidden_del", "bot_a", "B5 HiddenDel", "", t + 11, t + 11, "m_dm_del", "dm_bots", nowMs, nowMs)
    insertEv.run("ev_ext_creator", "ext_h", "External creator", "", t + 13, t + 13, "m_open", "ch_open", nowMs, nowMs)

    sqlite.prepare(
      `INSERT INTO community_schedule_run
        (id, owner_user_id, event_id, event_version, bot_user_id, scheduled_at_ms,
         source_message_id, source_channel_id, title_snapshot, description_snapshot,
         status, last_error, acked_at_ms, ack_result, created_at_ms, updated_at_ms)
       VALUES
        ('r_b2', 'owner', 'ev_b2', 1, 'bot_a', ?, 'm_dm_live', 'dm_bots',
         'Branch 2', 'Private prompt', 'completed', NULL, ?, 'Private ack output', ?, ?)`,
    ).run(t + 1, nowMs, nowMs, nowMs)

    sqlite.exec("COMMIT")
    budgeted = createBudgetedD1(sqlite)
    env = {
      DB: budgeted.d1,
      BETTER_AUTH_SECRET: TEST_SECRET,
      BETTER_AUTH_URL: "http://localhost:3000",
      WS_INTERNAL_SECRET: "ws-secret",
      WS_DO_WORKER: { fetch: vi.fn(async () => new Response("{}", { status: 200 })) },
      TASK_QUEUE: { sendBatch: vi.fn(async () => undefined) },
    } as unknown as ApiEnv

    const db = createDb(budgeted.d1)
    botABearer = (
      await queries.communityMachine.mintAgentRunnerKey(db, {
        userId: "owner",
        machineId: "m-1",
        agentId: "bot_a",
      })
    ).runnerKey
    botBBearer = (
      await queries.communityMachine.mintAgentRunnerKey(db, {
        userId: "owner",
        machineId: "m-1",
        agentId: "bot_b",
      })
    ).runnerKey
  })

  afterAll(() => {
    sqlite.close()
  })

  it("classifies all 5 branches with exact P1->P5 precedence and zero private-chat leak for owner", async () => {
    budgeted.reset()
    const res = await callApi("/api/community/schedule/events", { headers: humanHeaders() })
    expect(res.status).toBe(200)
    const { events } = (await res.json()) as { events: ScheduleEventDto[] }
    const byId = new Map(events.map((e) => [e.id, e]))

    // Branch 1: Both accessible
    expect(byId.get("ev_b1")?.sourceMessage).toMatchObject({
      accessible: true,
      status: "accessible",
      deliveryStatus: "ready",
      ref: "/Acme#1024/engineering#1",
      preview: "Standup anchor",
    })

    // Branch 2: Viewer hidden, bot can post -> neutral ready + zero private leak
    expect(byId.get("ev_b2")?.sourceMessage).toEqual({
      id: "m_dm_live",
      accessible: false,
      status: "inaccessible",
      deliveryStatus: "ready",
      ref: null,
      channelRef: null,
      seq: null,
      preview: null,
    })

    // Branch 3: Unfriended DM, deleted peer DM, kicked bot on viewer-readable channel, and P1 > P2 precedence
    expect(byId.get("ev_b3_unfriend")?.sourceMessage).toMatchObject({
      accessible: false,
      status: "inaccessible",
      deliveryStatus: "lost_access",
      ref: null,
      preview: null,
    })
    expect(byId.get("ev_b3_del_peer")?.sourceMessage).toMatchObject({
      accessible: false,
      status: "inaccessible",
      deliveryStatus: "lost_access",
    })
    expect(byId.get("ev_b3_kicked")?.sourceMessage).toMatchObject({
      accessible: true,
      status: "accessible",
      deliveryStatus: "lost_access",
      ref: "/Acme#1024/engineering#1",
    })
    expect(byId.get("ev_b3_kicked_del")?.sourceMessage).toMatchObject({
      accessible: false,
      status: "inaccessible",
      deliveryStatus: "lost_access",
    })

    // Branch 4: Archived, bot read_only, and bot muted level='nothing' (viewer-readable keeps ref!)
    expect(byId.get("ev_b4_arch")?.sourceMessage).toMatchObject({
      accessible: true,
      status: "accessible",
      deliveryStatus: "cannot_post",
      ref: "/Acme#1024/archived-ops#1",
    })
    expect(byId.get("ev_b4_ro")?.sourceMessage).toMatchObject({
      accessible: true,
      status: "accessible",
      deliveryStatus: "cannot_post",
      ref: "/Acme#1024/engineering#1",
    })
    expect(byId.get("ev_b4_muted")?.sourceMessage).toMatchObject({
      accessible: true,
      status: "accessible",
      deliveryStatus: "cannot_post",
      ref: "/Acme#1024/muted-ops#1",
    })
    expect(byId.get("ev_b4_hidden_arch")?.sourceMessage).toEqual({
      id: "m_dm_arch",
      accessible: false,
      status: "inaccessible",
      deliveryStatus: "cannot_post",
      ref: null,
      channelRef: null,
      seq: null,
      preview: null,
    })

    // Branch 5: Soft-deleted anchor, P2 > P3 (deleted in archived channel), hidden deleted anchor w/ zero leak
    expect(byId.get("ev_b5_softdel")?.sourceMessage).toMatchObject({
      accessible: false,
      status: "deleted",
      deliveryStatus: "message_deleted",
      ref: null,
      preview: null,
    })
    expect(byId.get("ev_b5_arch_del")?.sourceMessage).toMatchObject({
      accessible: false,
      status: "deleted",
      deliveryStatus: "message_deleted",
      ref: null,
      preview: null,
    })
    expect(byId.get("ev_b5_hidden_del")?.sourceMessage).toEqual({
      id: "m_dm_del",
      accessible: false,
      status: "deleted",
      deliveryStatus: "message_deleted",
      ref: null,
      channelRef: null,
      seq: null,
      preview: null,
    })

    expect(budgeted.counters.d1Waves).toBeLessThanOrEqual(5)
    expect(budgeted.counters.d1Rpcs).toBeLessThanOrEqual(6)
  })

  it("redacts description, ackResult, and omits deliveryStatus for sibling bots without channel access", async () => {
    const res = await callApi("/api/community/schedule/events", {
      headers: { authorization: `Bearer ${botBBearer}` },
    })
    expect(res.status).toBe(200)
    const { events } = (await res.json()) as { events: ScheduleEventDto[] }
    const byId = new Map(events.map((e) => [e.id, e]))

    // bot_b is NOT in dm_unfriend (bot_a <-> ext_h): must redact description & omit deliveryStatus
    const unfriend = byId.get("ev_b3_unfriend")!
    expect(unfriend.description).toBe("")
    expect(unfriend.sourceMessage.accessible).toBe(false)
    expect(unfriend.sourceMessage.status).toBe("inaccessible")
    expect("deliveryStatus" in unfriend.sourceMessage).toBe(false)

    // bot_b IS in dm_bots (bot_a <-> bot_b): can read it cleanly
    const dmBots = byId.get("ev_b2")!
    expect(dmBots.sourceMessage.accessible).toBe(true)
    expect(dmBots.sourceMessage.deliveryStatus).toBe("ready")
    expect(dmBots.description).toBe("Private prompt")
    expect(dmBots.lastExecution?.ackResult).toBe("Private ack output")

    // Creator bot_a calling GET /events/:id sees its own event cleanly
    const detailRes = await callApi("/api/community/schedule/events/ev_b2", {
      headers: { authorization: `Bearer ${botABearer}` },
    })
    expect(detailRes.status).toBe(200)
    const { event } = (await detailRes.json()) as { event: ScheduleEventDto }
    expect(event.sourceMessage.accessible).toBe(true)
    expect(event.sourceMessage.deliveryStatus).toBe("ready")

    // GET /events/:id for a creator outside household bots resolves late extra creator profile cleanly
    const extRes = await callApi("/api/community/schedule/events/ev_ext_creator", {
      headers: humanHeaders(),
    })
    expect(extRes.status).toBe(200)
    const extBody = (await extRes.json()) as {
      event: ScheduleEventDto & { createdBy: { id: string; handle: string } }
    }
    expect(extBody.event.createdBy.id).toBe("ext_h")
    expect(extBody.event.createdBy.handle).toBe("@External#0002")
  })

  it("emits canonical lower_snake_case codes on schedule validation and source ref errors", async () => {
    const botHeaders = {
      authorization: `Bearer ${botABearer}`,
      "content-type": "application/json",
    }
    const badFields = await callApi("/api/community/schedule/events", {
      method: "POST",
      headers: botHeaders,
      body: JSON.stringify({
        title: "Standup",
        startAt: "2027-01-02T09:00:00Z",
        timeZone: "Invalid/Zone",
        sourceMessageRef: "/Acme#1024/engineering#1",
      }),
    })
    expect(badFields.status).toBe(400)
    await expect(badFields.json()).resolves.toMatchObject({ code: "invalid_schedule_fields" })

    const badRef = await callApi("/api/community/schedule/events", {
      method: "POST",
      headers: botHeaders,
      body: JSON.stringify({
        title: "Standup",
        startAt: "2027-01-02T09:00:00Z",
        timeZone: "UTC",
        sourceMessageRef: "not-a-ref",
      }),
    })
    expect(badRef.status).toBe(400)
    await expect(badRef.json()).resolves.toMatchObject({ code: "invalid_source_message_ref" })

    const missingSource = await callApi("/api/community/schedule/events", {
      method: "POST",
      headers: botHeaders,
      body: JSON.stringify({
        title: "Standup",
        startAt: "2027-01-02T09:00:00Z",
        timeZone: "UTC",
        sourceMessageRef: "/NoSuchServer#9999/general#1",
      }),
    })
    expect(missingSource.status).toBe(404)
    await expect(missingSource.json()).resolves.toMatchObject({ code: "schedule_source_not_found" })

    const badPatch = await callApi("/api/community/schedule/events/ev_b2", {
      method: "PATCH",
      headers: botHeaders,
      body: JSON.stringify({ title: "" }),
    })
    expect(badPatch.status).toBe(400)
    await expect(badPatch.json()).resolves.toMatchObject({ code: "invalid_schedule_update" })

    const badPatchRef = await callApi("/api/community/schedule/events/ev_b2", {
      method: "PATCH",
      headers: botHeaders,
      body: JSON.stringify({ sourceMessageRef: "invalid" }),
    })
    expect(badPatchRef.status).toBe(400)
    await expect(badPatchRef.json()).resolves.toMatchObject({ code: "invalid_source_message_ref" })
  })
})
