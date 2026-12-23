import { createHash } from "node:crypto"
import { FORUM_ARCHIVE_TAG, WORK_THREAD_HEADER, type ChannelListItem, type CommunityCliChannelGroup } from "@alook/shared"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createMigratedDb } from "../../../shared/test/helpers/migrated-db"
import type { ApiEnv } from "../types"

let currentDb: ReturnType<typeof createMigratedDb>["db"]
vi.mock("../services/db", () => ({ getDb: () => currentDb, getPrimaryDb: () => currentDb }))

import { app } from "../app"

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex")
const BOT_KEY = "crk_test_channel_list_bot_key"
const MACHINE_KEY = "cmk_test_channel_list_machine_key"
const TEST_ENV = { DB: {} as D1Database, BETTER_AUTH_SECRET: "channel-list-test-secret" } as ApiEnv
const WT_HDRS = { Authorization: `Bearer ${MACHINE_KEY}`, [WORK_THREAD_HEADER]: "wt_1" }
const BOT_HDRS = { Authorization: `Bearer ${BOT_KEY}` }
const req = (path: string, headers: Record<string, string>) =>
  app.request(`https://alook.ai/api/community${path}`, { headers }, TEST_ENV)

describe("CLI channel list routes (real migrated SQLite, Bot + Work Thread)", () => {
  let handle: ReturnType<typeof createMigratedDb>

  const seedUser = (id: string, name: string, disc: string, isBot = 0, owner: string | null = null, deletedAt: string | null = null) =>
    handle.sqlite.prepare(
      `INSERT INTO user (id, name, email, emailVerified, discriminator, isBot, ownerUserId, deletedAt, createdAt, updatedAt)
       VALUES (?, ?, ?, 1, ?, ?, ?, ?, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
    ).run(id, name, `${id}@example.test`, disc, isBot, owner, deletedAt)

  const seedMsg = (id: string, ch: string, author: string, seq: number, content: string, at: string, type = "default") => {
    handle.sqlite.prepare(
      `INSERT INTO community_message (id, channel_id, author_id, seq, content, type, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(id, ch, author, seq, content, type, at)
    handle.sqlite.prepare(
      `UPDATE community_channel SET last_seq = MAX(last_seq, ?), last_visible_seq = MAX(last_visible_seq, CASE WHEN ? != 'system' THEN ? ELSE 0 END) WHERE id = ?`,
    ).run(seq, type, seq, ch)
  }

  beforeEach(() => {
    handle = createMigratedDb()
    currentDb = handle.db
    seedUser("u_owner", "Gus", "1813")
    seedUser("u_bot", "Maia", "6751", 1, "u_owner")
    seedUser("u_alice", "Alice", "0001")
    seedUser("u_blocked", "Blocked", "0002")
    seedUser("u_deleted", "Gone", "0003", 0, null, "2026-01-02T00:00:00.000Z")

    handle.sqlite.exec(`
      INSERT INTO community_machine (id, user_id, display_name, status, created_at, updated_at) VALUES ('mach_1', 'u_owner', 'Mac', 'online', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
      INSERT INTO community_machine_credential (id, user_id, machine_id, credential_hash, do_name, created_at) VALUES ('cred_1', 'u_owner', 'mach_1', '${sha256(MACHINE_KEY)}', 'do_mach_1', '2026-01-01T00:00:00.000Z');
      INSERT INTO community_bot_binding (user_id, machine_id, runtime, is_active, created_at) VALUES ('u_bot', 'mach_1', 'claude', 1, '2026-01-01T00:00:00.000Z');
      INSERT INTO community_agent_runner_key (id, user_id, machine_id, agent_id, runner_key_hash, do_name, created_at) VALUES ('rk_1', 'u_owner', 'mach_1', 'u_bot', '${sha256(BOT_KEY)}', 'do_rk_1', '2026-01-01T00:00:00.000Z');
      INSERT INTO community_server (id, name, discriminator, owner_id, created_at) VALUES ('srv_1', 'Alook', '5620', 'u_owner', '2026-01-01T00:00:00.000Z');
      INSERT INTO community_server_member (id, server_id, user_id, role, joined_at) VALUES
        ('sm_owner', 'srv_1', 'u_owner', 'owner', '2026-01-01T00:00:00.000Z'), ('sm_bot', 'srv_1', 'u_bot', 'member', '2026-01-01T00:00:00.000Z'), ('sm_alice', 'srv_1', 'u_alice', 'member', '2026-01-01T00:00:00.000Z');
      INSERT INTO community_channel (id, server_id, name, type, position, created_at, last_message_at, creator_id) VALUES
        ('ch_gen', 'srv_1', 'general', 'text', 0, '2026-01-01T00:00:00.000Z', '2026-01-02T00:03:00.000Z', NULL),
        ('ch_forum', 'srv_1', 'issues', 'forum', 1, '2026-01-01T00:00:00.000Z', '2026-01-02T00:01:00.000Z', NULL),
        ('dm_alice', NULL, NULL, 'dm', 0, '2026-01-01T00:00:00.000Z', '2026-01-02T00:06:00.000Z', NULL),
        ('dm_blocked', NULL, NULL, 'dm', 0, '2026-01-01T00:00:00.000Z', '2026-01-02T00:09:00.000Z', NULL),
        ('dm_deleted', NULL, NULL, 'dm', 0, '2026-01-01T00:00:00.000Z', '2026-01-02T00:08:00.000Z', NULL),
        ('grp_1', NULL, 'Launch', 'group_dm', 0, '2026-01-01T00:00:00.000Z', '2026-01-02T00:04:00.000Z', NULL),
        ('wt_1', NULL, 'Ship 397', 'work_thread', 0, '2026-01-01T00:00:00.000Z', '2026-01-02T00:05:00.000Z', 'u_owner');
      INSERT INTO work_thread_meta (channel_id, owner_user_id, machine_id, runtime, status, created_at, updated_at) VALUES ('wt_1', 'u_owner', 'mach_1', 'claude', 'idle', '2026-01-01T00:00:00.000Z', '2026-01-02T00:05:00.000Z');
      INSERT INTO community_channel_member (id, channel_id, user_id, relation, source, added_at) VALUES
        ('m_dm_a1', 'dm_alice', 'u_owner', 'access', 'added', '2026-01-01T00:00:00.000Z'), ('m_dm_a2', 'dm_alice', 'u_alice', 'access', 'added', '2026-01-01T00:00:00.000Z'),
        ('m_dm_b1', 'dm_blocked', 'u_owner', 'access', 'added', '2026-01-01T00:00:00.000Z'), ('m_dm_b2', 'dm_blocked', 'u_blocked', 'access', 'added', '2026-01-01T00:00:00.000Z'),
        ('m_dm_d1', 'dm_deleted', 'u_owner', 'access', 'added', '2026-01-01T00:00:00.000Z'), ('m_dm_d2', 'dm_deleted', 'u_deleted', 'access', 'added', '2026-01-01T00:00:00.000Z'),
        ('m_grp_1', 'grp_1', 'u_owner', 'access', 'added', '2026-01-01T00:00:00.000Z'), ('m_grp_2', 'grp_1', 'u_bot', 'access', 'added', '2026-01-01T00:00:00.000Z'), ('m_grp_3', 'grp_1', 'u_alice', 'access', 'added', '2026-01-01T00:00:00.000Z'),
        ('m_wt_1', 'wt_1', 'u_owner', 'access', 'added', '2026-01-01T00:00:00.000Z'), ('m_wt_2', 'wt_1', 'u_bot', 'access', 'added', '2026-01-01T00:00:00.000Z');
      INSERT INTO community_friendship (id, requester_id, addressee_id, status, blocker_id, created_at, updated_at) VALUES ('fr_block', 'u_owner', 'u_blocked', 'blocked', 'u_owner', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
    `)

    seedMsg("op_397", "ch_forum", "u_owner", 397, "Issue 397", "2026-01-02T00:01:00.000Z")
    seedMsg("op_398", "ch_forum", "u_owner", 398, "Tagged Archived", "2026-01-02T00:01:10.000Z")
    seedMsg("op_399", "ch_forum", "u_owner", 399, "Col Archived", "2026-01-02T00:01:20.000Z")
    seedMsg("gen_1", "ch_gen", "u_alice", 1, "hello @Maia#6751", "2026-01-02T00:03:00.000Z")
    seedMsg("gen_2", "ch_gen", "u_bot", 2, "system receipt", "2026-01-02T00:03:30.000Z", "system")

    handle.sqlite.exec(`
      INSERT INTO community_channel (id, server_id, name, type, parent_channel_id, parent_message_id, archived, created_at, last_message_at) VALUES
        ('th_397', 'srv_1', 'Channel list', 'thread', 'ch_forum', 'op_397', 0, '2026-01-02T00:01:00.000Z', '2026-01-02T00:07:00.000Z'),
        ('th_398', 'srv_1', 'Old Post', 'thread', 'ch_forum', 'op_398', 0, '2026-01-02T00:01:10.000Z', '2026-01-02T00:09:00.000Z'),
        ('th_399', 'srv_1', 'Closed Post', 'thread', 'ch_forum', 'op_399', 1, '2026-01-02T00:01:20.000Z', '2026-01-02T00:09:30.000Z'),
        ('th_side', 'srv_1', 'Side discussion', 'thread', 'ch_gen', 'gen_1', 0, '2026-01-02T00:03:10.000Z', '2026-01-02T00:03:20.000Z');
      INSERT INTO community_message_tag (id, message_id, tag) VALUES ('tag_arch', 'op_398', '${FORUM_ARCHIVE_TAG}');
      INSERT INTO community_channel_member (id, channel_id, user_id, relation, source, added_at) VALUES
        ('m_th_o', 'th_397', 'u_owner', 'notify', 'spoke', '2026-01-02T00:01:00.000Z'),
        ('m_th_b', 'th_397', 'u_bot', 'notify', 'mention', '2026-01-02T00:01:00.000Z'),
        ('m_th_arch', 'th_398', 'u_owner', 'notify', 'spoke', '2026-01-02T00:01:10.000Z');
    `)

    seedMsg("th397_1", "th_397", "u_alice", 1, "please check @Gus#1813 @Maia#6751", "2026-01-02T00:07:00.000Z")
    seedMsg("thside_1", "th_side", "u_alice", 1, "side reply", "2026-01-02T00:03:20.000Z")
    seedMsg("dm_1", "dm_alice", "u_alice", 1, "ping in DM", "2026-01-02T00:06:00.000Z")
    seedMsg("grp_m1", "grp_1", "u_alice", 1, "group hello", "2026-01-02T00:04:00.000Z")
    seedMsg("wt_m1", "wt_1", "u_bot", 1, "ready @Gus#1813", "2026-01-02T00:05:00.000Z")

    handle.sqlite.exec(`
      INSERT INTO community_mention (id, message_id, user_id, kind, read, created_at, channel_id, message_seq) VALUES
        ('mn_gen_bot', 'gen_1', 'u_bot', 'mention', 1, '2026-01-02T00:03:00.000Z', 'ch_gen', 1),
        ('mn_th_owner', 'th397_1', 'u_owner', 'mention', 1, '2026-01-02T00:07:00.000Z', 'th_397', 1),
        ('mn_th_bot', 'th397_1', 'u_bot', 'mention', 0, '2026-01-02T00:07:00.000Z', 'th_397', 1);
      INSERT OR REPLACE INTO account_channel_cursor (account_id, channel_id, participating, floor_seq, read_seq, read_message_id, read_at, has_unread, updated_rev) VALUES
        ('u_bot', 'ch_gen', 0, 0, 1, 'gen_1', '2026-01-02T00:03:00.000Z', 0, 0),
        ('u_owner', 'th_397', 1, 0, 1, 'th397_1', '2026-01-02T00:07:00.000Z', 0, 0);
    `)
  })

  afterEach(() => handle.sqlite.close())

  it("serves global recent list (?view=recent) for Work Thread sorted by last.at DESC, excluding archived posts and blocked/deleted DMs", async () => {
    const res = await req("/servers/channels?view=recent&limit=10", WT_HDRS)
    expect(res.status).toBe(200)
    const body = (await res.json()) as { channels: ChannelListItem[] }
    const refs = body.channels.map((c) => c.ref)
    expect(refs).toEqual([
      "/Alook#5620/issues/#397", "/.dm/Alice#0001", "/.work/wt_1", "/.group/grp_1", "/Alook#5620/general", "/Alook#5620/issues",
    ])
    for (const excluded of ["/Alook#5620/issues/#398", "/Alook#5620/issues/#399", "/.dm/Blocked#0002", "/.dm/Gone#0003"]) {
      expect(refs).not.toContain(excluded)
    }
    expect(body.channels[0]).toMatchObject({
      ref: "/Alook#5620/issues/#397",
      unread: 0,
      unrepliedMention: true,
      unrepliedMentionRef: "/Alook#5620/issues/#397#1",
      last: { at: "2026-01-02T00:07:00.000Z", from: "@Alice#0001", text: "please check @Gus#1813 @Maia#6751" },
    })
    const serialized = JSON.stringify(body)
    expect(serialized).not.toContain("isBot")
    expect(serialized).not.toContain("ownerUserId")

    // Bot caller: covers bot-accessible work_thread_meta join + participating thread opener seq parity
    const botRecentRes = await req("/servers/channels?view=recent&limit=10", BOT_HDRS)
    expect(botRecentRes.status).toBe(200)
    const botRecentBody = (await botRecentRes.json()) as { channels: ChannelListItem[] }
    expect(botRecentBody.channels.map((c) => c.ref)).toEqual([
      "/Alook#5620/issues/#397", "/.work/wt_1", "/.group/grp_1", "/Alook#5620/general", "/Alook#5620/issues",
    ])
  })

  it("serves --server .dm with Direct Messages category excluding blocked/deleted peers, and enriched --server <handle> for Bot", async () => {
    const dmRes = await req("/servers/resolve/channels?server=.dm", WT_HDRS)
    expect(dmRes.status).toBe(200)
    const dmBody = (await dmRes.json()) as { groups: CommunityCliChannelGroup<ChannelListItem["type"]>[] }
    expect(dmBody.groups).toEqual([{
      category: { name: "Direct Messages", private: true },
      channels: [{
        ref: "/.dm/Alice#0001", name: "Alice#0001", type: "dm", visibility: "private", unread: 1,
        last: { at: "2026-01-02T00:06:00.000Z", from: "@Alice#0001", text: "ping in DM" },
      }],
    }])

    const srvRes = await req("/servers/resolve/channels?server=Alook%235620", BOT_HDRS)
    expect(srvRes.status).toBe(200)
    const srvBody = (await srvRes.json()) as { groups: CommunityCliChannelGroup[] }
    expect(srvBody.groups[0]?.channels.find((c) => c.name === "general")).toMatchObject({
      ref: "/Alook#5620/general", unread: 0, unrepliedMention: true, unrepliedMentionRef: "/Alook#5620/general#1",
      last: { at: "2026-01-02T00:03:00.000Z", from: "@Alice#0001", text: "hello @Maia#6751" },
    })
  })

  it("serves --channel <ref> for active forum posts and text side threads, and rejects mutually exclusive server+channel", async () => {
    const forumRes = await req(`/servers/resolve/channels?channel=${encodeURIComponent("/Alook#5620/issues")}`, BOT_HDRS)
    expect(forumRes.status).toBe(200)
    expect((await forumRes.json()) as { channels: ChannelListItem[] }).toEqual({
      channels: [{
        ref: "/Alook#5620/issues/#397", name: "Channel list", type: "thread", visibility: "public", unread: 1,
        last: { at: "2026-01-02T00:07:00.000Z", from: "@Alice#0001", text: "please check @Gus#1813 @Maia#6751" },
        unrepliedMention: true, unrepliedMentionRef: "/Alook#5620/issues/#397#1",
      }],
    })

    const sideRes = await req(`/servers/resolve/channels?channel=${encodeURIComponent("/Alook#5620/general")}`, WT_HDRS)
    expect(sideRes.status).toBe(200)
    expect(((await sideRes.json()) as { channels: ChannelListItem[] }).channels.map((c) => c.ref)).toEqual(["/Alook#5620/general/#1"])

    expect((await req("/servers/resolve/channels?server=.dm&channel=%2FAlook%235620%2Fissues", BOT_HDRS)).status).toBe(400)
    expect((await req("/servers/channels?view=recent&limit=500", BOT_HDRS)).status).toBe(400)
    expect((await req("/servers/resolve/channels?server=Unknown%239999", BOT_HDRS)).status).toBe(404)

    // Private category channel: Bot without access receives 404 (anti-oracle) on --channel and does not see it in --server
    handle.sqlite.exec(`
      INSERT INTO community_category (id, server_id, name, position, private) VALUES ('cat_priv', 'srv_1', 'Secret', 2, 1);
      INSERT INTO community_channel (id, server_id, category_id, name, type, position, created_at) VALUES ('ch_secret', 'srv_1', 'cat_priv', 'secret', 'forum', 2, '2026-01-01T00:00:00.000Z');
    `)
    expect((await req(`/servers/resolve/channels?channel=${encodeURIComponent("/Alook#5620/secret")}`, BOT_HDRS)).status).toBe(404)
    const botSrv = (await (await req("/servers/resolve/channels?server=Alook%235620", BOT_HDRS)).json()) as { groups: CommunityCliChannelGroup[] }
    expect(botSrv.groups.flatMap((g) => g.channels).map((c) => c.name)).not.toContain("secret")
  })
})
