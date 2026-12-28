import { createHash } from "node:crypto"
import { WS_EVENTS } from "@alook/shared"
import { queries } from "@alook/shared/db"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createMigratedDb } from "../../../../shared/test/helpers/migrated-db"
import { fanOutDroppedBotState } from "../../services/fanout"
import type { ApiEnv } from "../../types"
import { createRouteRequester, makeApiEnv, makeExecutionCtx } from "../route-test-helpers"

let currentDb: ReturnType<typeof createMigratedDb>["db"]
vi.mock("../../services/db", () => ({ getDb: () => currentDb, getPrimaryDb: () => currentDb }))

import { app } from "../../app"

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex")
const SECRET = "orphan-task-marks-secret"
const OWNER_TOKEN = "sess_owner_token"
const BOT_KEY = "crk_orphan_test_bot_key"

type WsCapture = {
  targetUserId: string
  event: Record<string, unknown>
  viaDeliveries: boolean
}

function extractWsTargetUserId(url: string): string {
  const pathname = new URL(url).pathname
  const match = pathname.match(/\/broadcast\/(?:community\/)?user\/([^/]+)$/)
  return match ? decodeURIComponent(match[1]!).replace(/^u:/, "") : ""
}

describe("Bot Tasks orphan mark filtering & departure BOT_TASK_UPDATE fanout (real SQLite)", () => {
  let handle: ReturnType<typeof createMigratedDb>
  let wsEvents: WsCapture[]
  let env: ApiEnv
  let execCtxHandle: ReturnType<typeof makeExecutionCtx>
  const req = createRouteRequester(app, SECRET, { token: OWNER_TOKEN })

  const flushBackground = () => execCtxHandle.flush()

  const humanReq = async (method: string, path: string, body?: unknown) => {
    const res = await req.human(method, `/api/community${path}`, {
      env,
      execCtx: execCtxHandle.ctx,
      ...(body !== undefined ? { body } : {}),
    })
    await flushBackground()
    return res
  }

  const botReq = async (method: string, path: string, body?: unknown) => {
    const res = await req.bot(method, `/api/community${path}`, {
      env,
      execCtx: execCtxHandle.ctx,
      headers: { Authorization: `Bearer ${BOT_KEY}` },
      ...(body !== undefined ? { body } : {}),
    })
    await flushBackground()
    return res
  }

  const seedMark = (id: string, userId: string, channelId: string, messageId: string, note = "Work", at = "2026-12-20T01:00:00.000Z") =>
    handle.sqlite.prepare(
      `INSERT INTO community_message_mark (id, user_id, channel_id, message_id, note, following, blocked, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 1, 0, ?, ?)`,
    ).run(id, userId, channelId, messageId, note, at, at)

  const taskUpdateEvents = () => wsEvents.filter((e) => e.event.type === WS_EVENTS.BOT_TASK_UPDATE)

  beforeEach(() => {
    handle = createMigratedDb()
    currentDb = handle.db
    wsEvents = []
    execCtxHandle = makeExecutionCtx()
    env = makeApiEnv(SECRET, {
      wsFetch: vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
        if (init?.body) {
          const parsed = JSON.parse(String(init.body)) as Record<string, unknown>
          if (new URL(url).pathname.endsWith("/broadcast/community/deliveries") && Array.isArray(parsed.deliveries)) {
            for (const entry of parsed.deliveries as Array<{ userId: string; event: Record<string, unknown> }>) {
              wsEvents.push({ targetUserId: entry.userId, event: entry.event, viaDeliveries: true })
            }
          } else {
            const targetUserId = extractWsTargetUserId(url)
            if (Array.isArray(parsed.events)) {
              for (const ev of parsed.events) {
                wsEvents.push({ targetUserId, event: ev as Record<string, unknown>, viaDeliveries: false })
              }
            } else {
              wsEvents.push({ targetUserId, event: parsed, viaDeliveries: false })
            }
          }
        }
        return Response.json({ ok: true, sent: 1 })
      }),
    })

    const t0 = "2026-12-20T00:00:00.000Z"
    const expires = "2099-01-01T00:00:00.000Z"
    handle.sqlite.exec(`
      INSERT INTO user (id, name, email, emailVerified, discriminator, isBot, ownerUserId, createdAt, updatedAt) VALUES
        ('u_owner', 'Gus', 'gus@test.dev', 1, '1813', 0, NULL, '${t0}', '${t0}'),
        ('u_other', 'Other', 'other@test.dev', 1, '0002', 0, NULL, '${t0}', '${t0}'),
        ('b_jarvis', 'Jarvis', 'jarvis@bot.dev', 1, '9866', 1, 'u_owner', '${t0}', '${t0}'),
        ('b_maia', 'Maia', 'maia@bot.dev', 1, '6751', 1, 'u_owner', '${t0}', '${t0}'),
        ('b_other', 'OtherBot', 'otherbot@bot.dev', 1, '7777', 1, 'u_other', '${t0}', '${t0}');
      INSERT INTO session (id, userId, token, expiresAt, createdAt, updatedAt) VALUES
        ('s_owner', 'u_owner', '${OWNER_TOKEN}', '${expires}', '${t0}', '${t0}');
      INSERT INTO community_machine (id, user_id, display_name, status, created_at, updated_at) VALUES
        ('mach_1', 'u_owner', 'Mac', 'online', '${t0}', '${t0}');
      INSERT INTO community_bot_binding (user_id, machine_id, runtime, is_active, created_at) VALUES
        ('b_jarvis', 'mach_1', 'claude', 1, '${t0}'),
        ('b_maia', 'mach_1', 'claude', 1, '${t0}');
      INSERT INTO community_agent_runner_key (id, user_id, machine_id, agent_id, runner_key_hash, do_name, created_at) VALUES
        ('rk_jarvis', 'u_owner', 'mach_1', 'b_jarvis', '${sha256(BOT_KEY)}', 'do_rk_j', '${t0}');

      INSERT INTO community_server (id, name, description, owner_id, created_at, discriminator) VALUES
        ('srv_bug', 'alook-bug-report', '', 'u_owner', '${t0}', '0734'),
        ('srv_main', 'Alook', '', 'u_owner', '${t0}', '5620');
      INSERT INTO community_server_member (id, server_id, user_id, role, joined_at, hide_my_bots) VALUES
        ('sm_owner_bug', 'srv_bug', 'u_owner', 'owner', '${t0}', 0),
        ('sm_owner_main', 'srv_main', 'u_owner', 'owner', '${t0}', 0),
        ('sm_other_main', 'srv_main', 'u_other', 'member', '${t0}', 0),
        ('sm_jarvis_main', 'srv_main', 'b_jarvis', 'member', '${t0}', 0),
        ('sm_maia_main', 'srv_main', 'b_maia', 'member', '${t0}', 0),
        ('sm_other_bot', 'srv_main', 'b_other', 'member', '${t0}', 0);
      INSERT INTO community_category (id, server_id, name, position, private) VALUES
        ('cat_priv', 'srv_main', 'Private', 1, 1);
      INSERT INTO community_channel (id, server_id, category_id, name, type, creator_id, created_at) VALUES
        ('ch_bug_all', 'srv_bug', NULL, 'all', 'text', 'u_owner', '${t0}'),
        ('ch_main_pub', 'srv_main', NULL, 'general', 'text', 'u_owner', '${t0}'),
        ('ch_main_priv', 'srv_main', 'cat_priv', 'secret', 'text', 'u_owner', '${t0}'),
        ('grp12345', NULL, NULL, 'Squad', 'group_dm', 'u_owner', '${t0}');
      INSERT INTO community_channel_member (id, channel_id, user_id, relation, added_at) VALUES
        ('cm_owner_priv', 'ch_main_priv', 'u_owner', 'access', '${t0}'),
        ('cm_jarvis_priv', 'ch_main_priv', 'b_jarvis', 'access', '${t0}'),
        ('cm_other_priv', 'ch_main_priv', 'u_other', 'access', '${t0}'),
        ('cm_otherbot_priv', 'ch_main_priv', 'b_other', 'access', '${t0}'),
        ('cm_owner_gdm', 'grp12345', 'u_owner', 'access', '${t0}'),
        ('cm_jarvis_gdm', 'grp12345', 'b_jarvis', 'access', '${t0}');
      INSERT INTO community_message (id, author_id, content, type, created_at, channel_id, seq) VALUES
        ('msg_bug_orphan', 'u_owner', 'Ghost running bug task', 'default', '${t0}', 'ch_bug_all', 1),
        ('msg_main_pub', 'u_owner', 'Active main task', 'default', '${t0}', 'ch_main_pub', 1),
        ('msg_main_pub_2', 'u_owner', 'Second main task', 'default', '${t0}', 'ch_main_pub', 2),
        ('msg_main_priv', 'u_owner', 'Private main task', 'default', '${t0}', 'ch_main_priv', 1),
        ('msg_gdm', 'u_owner', 'Group task', 'default', '${t0}', 'grp12345', 1);
    `)
  })

  afterEach(async () => {
    await flushBackground()
    handle.sqlite.close()
  })

  it("hides historical pre-PR #1747 orphan marks from GET /bots/tasks and returns 404 on GET /bots/tasks/:messageId", async () => {
    seedMark("mk_orphan", "b_jarvis", "ch_bug_all", "msg_bug_orphan", "Still working")
    seedMark("mk_legit", "b_maia", "ch_main_pub", "msg_main_pub", "Live task", "2026-12-20T01:05:00.000Z")

    const listRes = await humanReq("GET", "/bots/tasks")
    expect(listRes.status).toBe(200)
    const listJson = (await listRes.json()) as { tasks: Array<{ id: string }> }
    expect(listJson.tasks.map((t) => t.id)).toEqual(["msg_main_pub"])

    expect((await humanReq("GET", "/bots/tasks/msg_bug_orphan")).status).toBe(404)
    expect((await humanReq("GET", "/bots/tasks/msg_main_pub")).status).toBe(200)
  })

  it(
    "emits BOT_TASK_UPDATE on bot revocations and cascading human-owner removals without human marks",
    async () => {
    const expectTaskEvent = (targetUserId: string, botId: string, channelId: string, messageId: string) => ({
      targetUserId,
      viaDeliveries: expect.any(Boolean),
      event: expect.objectContaining({
        type: WS_EVENTS.BOT_TASK_UPDATE,
        botId,
        channelId,
        messageId,
        state: "done",
      }),
    })

    // 1. Private channel bot kick -> emits BOT_TASK_UPDATE to u_owner
    seedMark("mk_priv", "b_jarvis", "ch_main_priv", "msg_main_priv")
    wsEvents = []
    expect((await humanReq("DELETE", "/channels/ch_main_priv/members/b_jarvis")).status).toBe(204)
    expect(taskUpdateEvents()).toEqual([expectTaskEvent("u_owner", "b_jarvis", "ch_main_priv", "msg_main_priv")])

    // 2. Group DM bot self-leave -> emits BOT_TASK_UPDATE to u_owner
    seedMark("mk_gdm", "b_jarvis", "grp12345", "msg_gdm")
    wsEvents = []
    expect((await botReq("DELETE", "/channels/resolve/members/self?ref=%2F.group%2Fgrp12345")).status).toBe(204)
    expect(taskUpdateEvents()).toEqual([expectTaskEvent("u_owner", "b_jarvis", "grp12345", "msg_gdm")])

    // 3. Channel permission override -> none removes 2 marks in one departure (exercises /broadcast/community/deliveries)
    seedMark("mk_perm_1", "b_jarvis", "ch_main_pub", "msg_main_pub")
    seedMark("mk_perm_2", "b_jarvis", "ch_main_pub", "msg_main_pub_2")
    wsEvents = []
    expect((await humanReq("PUT", "/channels/ch_main_pub/permissions/b_jarvis", { permission: "none" })).status).toBe(200)
    expect(taskUpdateEvents().map((e) => `${e.targetUserId}:${e.event.botId}:${e.event.messageId}`).sort()).toEqual([
      "u_owner:b_jarvis:msg_main_pub",
      "u_owner:b_jarvis:msg_main_pub_2",
    ])
    expect(taskUpdateEvents().every((e) => e.viaDeliveries)).toBe(true)

    // 4. Bot self-leave server -> emits BOT_TASK_UPDATE to u_owner
    handle.sqlite.prepare("DELETE FROM community_channel_member WHERE channel_id = 'ch_main_pub' AND user_id = 'b_jarvis' AND relation = 'perm_none'").run()
    seedMark("mk_leave", "b_jarvis", "ch_main_pub", "msg_main_pub")
    wsEvents = []
    expect((await botReq("POST", "/servers/resolve/leave?server=Alook%235620")).status).toBe(204)
    expect(taskUpdateEvents()).toEqual([expectTaskEvent("u_owner", "b_jarvis", "ch_main_pub", "msg_main_pub")])

    // 5. Server kick of bot -> emits BOT_TASK_UPDATE to u_owner
    seedMark("mk_kick", "b_maia", "ch_main_pub", "msg_main_pub")
    wsEvents = []
    expect((await humanReq("DELETE", "/servers/srv_main/members/sm_maia_main")).status).toBe(204)
    expect(taskUpdateEvents()).toEqual([expectTaskEvent("u_owner", "b_maia", "ch_main_pub", "msg_main_pub")])

    // 6. Server ban of bot -> emits BOT_TASK_UPDATE to u_owner
    handle.sqlite.prepare("INSERT INTO community_server_member (id, server_id, user_id, role, joined_at) VALUES ('sm_jarvis_2', 'srv_main', 'b_jarvis', 'member', '2026-12-20T01:04:00.000Z')").run()
    seedMark("mk_ban", "b_jarvis", "ch_main_pub", "msg_main_pub")
    wsEvents = []
    expect((await humanReq("POST", "/servers/srv_main/bans", { userId: "b_jarvis", reason: "test" })).status).toBe(201)
    expect(taskUpdateEvents()).toEqual([expectTaskEvent("u_owner", "b_jarvis", "ch_main_pub", "msg_main_pub")])

    // 7. DELETE /channels/:id/posters/:userId and DELETE /channels/:id/permissions/:userId when botDefaultPermission = 'none'
    handle.sqlite.prepare("INSERT INTO community_server_member (id, server_id, user_id, role, hide_my_bots, joined_at) VALUES ('sm_maia_2', 'srv_main', 'b_maia', 'member', 0, '2026-12-20T01:05:00.000Z')").run()
    handle.sqlite.prepare("UPDATE community_channel SET bot_default_permission = 'none' WHERE id = 'ch_main_pub'").run()
    handle.sqlite.prepare("INSERT INTO community_channel_member (id, channel_id, user_id, relation, added_at) VALUES ('cm_maia_post1', 'ch_main_pub', 'b_maia', 'poster', '2026-12-20T01:05:10.000Z')").run()
    seedMark("mk_poster_del", "b_maia", "ch_main_pub", "msg_main_pub")
    wsEvents = []
    expect((await humanReq("DELETE", "/channels/ch_main_pub/posters/b_maia")).status).toBe(200)
    expect(taskUpdateEvents()).toEqual([expectTaskEvent("u_owner", "b_maia", "ch_main_pub", "msg_main_pub")])

    handle.sqlite.prepare("INSERT INTO community_channel_member (id, channel_id, user_id, relation, added_at) VALUES ('cm_maia_post2', 'ch_main_pub', 'b_maia', 'poster', '2026-12-20T01:05:15.000Z')").run()
    seedMark("mk_perm_del", "b_maia", "ch_main_pub", "msg_main_pub")
    wsEvents = []
    expect((await humanReq("DELETE", "/channels/ch_main_pub/permissions/b_maia")).status).toBe(200)
    expect(taskUpdateEvents()).toEqual([expectTaskEvent("u_owner", "b_maia", "ch_main_pub", "msg_main_pub")])

    // 8. Tightening botDefaultPermission write -> none emits BOT_TASK_UPDATE to u_other for b_other
    handle.sqlite.prepare("UPDATE community_channel SET bot_default_permission = 'write' WHERE id = 'ch_main_pub'").run()
    seedMark("mk_tighten", "b_other", "ch_main_pub", "msg_main_pub")
    wsEvents = []
    expect((await humanReq("PATCH", "/channels/ch_main_pub", { botDefaultPermission: "none" })).status).toBe(200)
    expect(taskUpdateEvents()).toEqual([expectTaskEvent("u_other", "b_other", "ch_main_pub", "msg_main_pub")])

    // 9. R2-P1-3: Private channel human-owner kick cascading b_other emits BOT_TASK_UPDATE(done) for b_other
    seedMark("mk_priv_cascade", "b_other", "ch_main_priv", "msg_main_priv")
    wsEvents = []
    expect((await humanReq("DELETE", "/channels/ch_main_priv/members/u_other")).status).toBe(204)
    expect(taskUpdateEvents()).toEqual([
      expectTaskEvent("u_other", "b_other", "ch_main_priv", "msg_main_priv"),
    ])
    const privCascadeCount = handle.sqlite
      .prepare("SELECT COUNT(*) as c FROM community_message_mark WHERE id = 'mk_priv_cascade'")
      .get() as { c: number }
    expect(privCascadeCount.c).toBe(0)

    // 10. Human self-leave of private channel with own human mark emits 0 BOT_TASK_UPDATE
    handle.sqlite
      .prepare(
        "INSERT INTO community_channel_member (id, channel_id, user_id, relation, added_at)"
          + " VALUES ('cm_other_priv2', 'ch_main_priv', 'u_other', 'access', '2026-12-20T01:08:00.000Z')",
      )
      .run()
    seedMark("mk_human_self_priv", "u_owner", "ch_main_priv", "msg_main_priv")
    wsEvents = []
    expect((await humanReq("DELETE", "/channels/ch_main_priv/members/u_owner")).status).toBe(204)
    expect(taskUpdateEvents()).toEqual([])

    // 11. R2-P1-3: Server human-owner kick cascading b_other emits BOT_TASK_UPDATE(done) for b_other only
    seedMark("mk_srv_cascade_bot", "b_other", "ch_main_pub", "msg_main_pub")
    seedMark("mk_srv_cascade_human", "u_other", "ch_main_pub", "msg_main_pub_2")
    wsEvents = []
    expect((await humanReq("DELETE", "/servers/srv_main/members/sm_other_main")).status).toBe(204)
    expect(taskUpdateEvents()).toEqual([
      expectTaskEvent("u_other", "b_other", "ch_main_pub", "msg_main_pub"),
    ])
    const srvCascadeCount = handle.sqlite
      .prepare(
        "SELECT COUNT(*) as c FROM community_message_mark"
          + " WHERE id IN ('mk_srv_cascade_bot', 'mk_srv_cascade_human')",
      )
      .get() as { c: number }
    expect(srvCascadeCount.c).toBe(0)

    // 12. R2-P1-3: Server human-owner ban cascading b_other emits BOT_TASK_UPDATE(done) for b_other
    handle.sqlite.exec(`
      INSERT INTO community_server_member (id, server_id, user_id, role, hide_my_bots, joined_at) VALUES
        ('sm_other_rejoin', 'srv_main', 'u_other', 'member', 0, '2026-12-20T01:09:00.000Z'),
        ('sm_other_bot_rejoin', 'srv_main', 'b_other', 'member', 0, '2026-12-20T01:09:00.000Z');
    `)
    seedMark("mk_ban_cascade_bot", "b_other", "ch_main_pub", "msg_main_pub")
    wsEvents = []
    expect((await humanReq("POST", "/servers/srv_main/bans", { userId: "u_other", reason: "ban" })).status).toBe(201)
    expect(taskUpdateEvents()).toEqual([
      expectTaskEvent("u_other", "b_other", "ch_main_pub", "msg_main_pub"),
    ])

    // 13. R2-P1-3: Human-owner server self-leave cascading b_other emits BOT_TASK_UPDATE(done) for b_other
    const otherToken = "sess_other_leave_token"
    handle.sqlite.exec(`
      DELETE FROM community_server_ban WHERE server_id = 'srv_main' AND user_id = 'u_other';
      INSERT INTO session (id, userId, token, expiresAt, createdAt, updatedAt)
      VALUES (
        's_other', 'u_other', '${otherToken}',
        '2099-01-01T00:00:00.000Z', '2026-12-20T00:00:00.000Z', '2026-12-20T00:00:00.000Z'
      );
      INSERT INTO community_server_member (id, server_id, user_id, role, hide_my_bots, joined_at) VALUES
        ('sm_other_leave', 'srv_main', 'u_other', 'member', 0, '2026-12-20T01:10:00.000Z'),
        ('sm_other_bot_leave', 'srv_main', 'b_other', 'member', 0, '2026-12-20T01:10:00.000Z');
    `)
    seedMark("mk_leave_cascade_bot", "b_other", "ch_main_pub", "msg_main_pub")
    wsEvents = []
    const otherReq = createRouteRequester(app, SECRET, { token: otherToken })
    const leaveRes = await otherReq.human("POST", "/api/community/servers/srv_main/leave", {
      env,
      execCtx: execCtxHandle.ctx,
    })
    await flushBackground()
    expect(leaveRes.status).toBe(204)
    expect(taskUpdateEvents()).toEqual([
      expectTaskEvent("u_other", "b_other", "ch_main_pub", "msg_main_pub"),
    ])
  })

  it("registers waitUntil synchronously before the first await so async D1 lookups are never dropped after HTTP response", async () => {
    let releaseLookup!: () => void
    const lookupGate = new Promise<void>((resolve) => {
      releaseLookup = resolve
    })
    const realLookup = queries.user.getUsersByIdsInternal
    const lookupSpy = vi.spyOn(queries.user, "getUsersByIdsInternal").mockImplementationOnce(async (db, ids) => {
      await lookupGate
      return realLookup(db, ids)
    })
    const waitUntilSpy = vi.spyOn(execCtxHandle.ctx, "waitUntil")
    try {
      wsEvents = []
      void fanOutDroppedBotState(
        { db: currentDb, env, executionCtx: execCtxHandle.ctx },
        { removedMarks: [{ userId: "b_jarvis", channelId: "ch_main_pub", messageId: "msg_main_pub" }] },
        "2026-12-20T02:00:00.000Z",
      )
      // Must register waitUntil synchronously BEFORE the async D1 lookup resolves
      expect(waitUntilSpy).toHaveBeenCalledTimes(1)
      const flushPromise = execCtxHandle.flush()
      releaseLookup()
      await flushPromise
      expect(taskUpdateEvents()).toEqual([
        {
          targetUserId: "u_owner",
          viaDeliveries: false,
          event: expect.objectContaining({
            type: WS_EVENTS.BOT_TASK_UPDATE,
            botId: "b_jarvis",
            channelId: "ch_main_pub",
            messageId: "msg_main_pub",
            state: "done",
          }),
        },
      ])
    } finally {
      releaseLookup()
      lookupSpy.mockRestore()
      waitUntilSpy.mockRestore()
    }
  })

  it("P0-1 end-to-end: properties write/WS gating and Tasks read surfaces match Hide My Bots SSOT across server, Group DM, and owner's own bot", async () => {
    const t0 = "2026-12-20T00:00:00.000Z"
    handle.sqlite.exec(`
      UPDATE community_server_member SET hide_my_bots = 1 WHERE id IN ('sm_owner_main', 'sm_other_main', 'sm_jarvis_main', 'sm_maia_main', 'sm_other_bot');
      INSERT INTO community_channel_member (id, channel_id, user_id, relation, added_at) VALUES
        ('cm_otherbot_gdm', 'grp12345', 'b_other', 'access', '${t0}');
      INSERT INTO community_message (id, author_id, content, type, created_at, channel_id, seq) VALUES
        ('msg_srv_foreign_bot', 'b_other', 'Foreign bot in server', 'default', '${t0}', 'ch_main_pub', 10),
        ('msg_srv_own_bot', 'b_maia', 'Owner own bot in server', 'default', '${t0}', 'ch_main_pub', 11),
        ('msg_gdm_foreign_bot', 'b_other', 'Foreign bot in Group DM', 'default', '${t0}', 'grp12345', 2);
    `)
    const countEvents = (msgId: string) =>
      (handle.sqlite.prepare("SELECT COUNT(*) as c FROM community_bot_task_event WHERE message_id = ?").get(msgId) as { c: number }).c

    // 1. Server hide_my_bots=1 on u_other: b_other is hidden as human -> PUT writes 'marked' + WS, GET list & detail include it, DELETE writes 'done' + WS
    wsEvents = []
    expect((await botReq("PUT", "/messages/resolve/properties", {
      channel: "/Alook#5620/general", seq: 10, property: { type: "mark", value: true, note: "Helping hidden bot" },
    })).status).toBe(200)
    expect(countEvents("msg_srv_foreign_bot")).toBe(1)
    expect(taskUpdateEvents()).toHaveLength(1)
    expect(((await (await humanReq("GET", "/bots/tasks")).json()) as { tasks: Array<{ id: string }> }).tasks.map((t) => t.id))
      .toContain("msg_srv_foreign_bot")
    expect((await humanReq("GET", "/bots/tasks/msg_srv_foreign_bot")).status).toBe(200)

    wsEvents = []
    expect((await botReq("DELETE", "/messages/resolve/properties", {
      channel: "/Alook#5620/general", seq: 10, property: { type: "mark", value: true },
    })).status).toBe(200)
    expect(countEvents("msg_srv_foreign_bot")).toBe(2)
    expect(taskUpdateEvents()).toHaveLength(1)

    // 2. Owner's OWN bot (b_maia) even when u_owner has hide_my_bots=1 -> visible bot -> 0 events, 0 WS, 404 on detail
    wsEvents = []
    expect((await botReq("PUT", "/messages/resolve/properties", {
      channel: "/Alook#5620/general", seq: 11, property: { type: "mark", value: true, note: "Own bot chatter" },
    })).status).toBe(200)
    expect(countEvents("msg_srv_own_bot")).toBe(0)
    expect(taskUpdateEvents()).toEqual([])
    expect((await humanReq("GET", "/bots/tasks/msg_srv_own_bot")).status).toBe(404)

    // 3. Flip u_other to hide_my_bots=0 -> b_other is now visible bot -> 0 new events, 0 WS, 404 on detail (even with prior done rows!)
    handle.sqlite.exec("UPDATE community_server_member SET hide_my_bots = 0 WHERE id IN ('sm_other_main', 'sm_other_bot');")
    wsEvents = []
    expect((await botReq("PUT", "/messages/resolve/properties", {
      channel: "/Alook#5620/general", seq: 10, property: { type: "mark", value: true, note: "Now visible bot" },
    })).status).toBe(200)
    expect(countEvents("msg_srv_foreign_bot")).toBe(2)
    expect(taskUpdateEvents()).toEqual([])
    expect((await humanReq("GET", "/bots/tasks/msg_srv_foreign_bot")).status).toBe(404)

    // 4. Group DM non-friend foreign bot -> hidden as human -> writes event + WS + 200 on detail
    wsEvents = []
    expect((await botReq("PUT", "/messages/resolve/properties", {
      channel: "/.group/grp12345", seq: 2, property: { type: "mark", value: true, note: "Helping gdm hidden bot" },
    })).status).toBe(200)
    expect(countEvents("msg_gdm_foreign_bot")).toBe(1)
    expect(taskUpdateEvents()).toHaveLength(1)
    expect((await humanReq("GET", "/bots/tasks/msg_gdm_foreign_bot")).status).toBe(200)

    // 5. After accepted friendship in Group DM -> b_other becomes visible bot -> unmark/mark writes 0 events + 0 WS + 404 on detail
    handle.sqlite.exec(`
      INSERT INTO community_friendship (id, requester_id, addressee_id, status, created_at, updated_at)
      VALUES ('fr_owner_otherbot', 'u_owner', 'b_other', 'accepted', '${t0}', '${t0}');
    `)
    wsEvents = []
    expect((await botReq("DELETE", "/messages/resolve/properties", {
      channel: "/.group/grp12345", seq: 2, property: { type: "mark", value: true },
    })).status).toBe(200)
    expect(countEvents("msg_gdm_foreign_bot")).toBe(1)
    expect(taskUpdateEvents()).toEqual([])
    expect((await humanReq("GET", "/bots/tasks/msg_gdm_foreign_bot")).status).toBe(404)
  })

  it("broadcasts MESSAGE_MARK_CHANGED on human PUT/DELETE /messages/:id/marks (skipping no-op DELETE)", async () => {
    wsEvents = []
    expect((await humanReq("PUT", "/messages/msg_main_pub/marks", { channelId: "ch_main_pub" })).status).toBe(200)
    expect(wsEvents).toContainEqual(
      expect.objectContaining({
        targetUserId: "u_owner",
        event: expect.objectContaining({
          type: WS_EVENTS.MESSAGE_MARK_CHANGED,
          messageId: "msg_main_pub",
          channelId: "ch_main_pub",
          marked: true,
        }),
      }),
    )

    wsEvents = []
    expect((await humanReq("DELETE", "/messages/msg_main_pub/marks")).status).toBe(200)
    expect(wsEvents).toContainEqual(
      expect.objectContaining({
        targetUserId: "u_owner",
        event: expect.objectContaining({
          type: WS_EVENTS.MESSAGE_MARK_CHANGED,
          messageId: "msg_main_pub",
          channelId: "ch_main_pub",
          marked: false,
        }),
      }),
    )

    wsEvents = []
    expect((await humanReq("DELETE", "/messages/msg_main_pub/marks")).status).toBe(200)
    expect(wsEvents.filter((e) => e.event.type === WS_EVENTS.MESSAGE_MARK_CHANGED)).toEqual([])
  })
})
