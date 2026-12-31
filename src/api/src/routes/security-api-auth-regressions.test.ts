import {
  BUSINESS_SCHEMA_VERSION,
  COMMUNITY_BOT_ACTOR_HEADER,
  COMMUNITY_CONTRACT_HEADER,
} from "@alook/shared"
import { type Database, queries } from "@alook/shared/db"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createMigratedDb } from "../../../shared/test/helpers/migrated-db"
import type { ApiEnv } from "../types"
import { makeSignedSessionCookie } from "./route-test-helpers"

let currentDb: Database | null = null

vi.mock("../services/db", () => ({
  getDb: () => currentDb!,
  getPrimaryDb: () => currentDb!,
}))

vi.mock("../services/rate-limit", () => ({
  checkRateLimit: vi.fn(async () => ({ allowed: true, remaining: 99, resetAt: Date.now() + 60_000 })),
}))

import { hashAutomationSecret } from "../services/automation-crypto"
import { app } from "../app"

const SECRET = "sec26-api-auth-regressions-secret"
const STAMP = "2026-12-26T00:00:00.000Z"
const CONTRACT = { [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION) }
const API = "/api/community"

type TestStore = ReturnType<typeof createMigratedDb>

const humanHeaders = (token: string, extra: Record<string, string> = {}) => ({
  Cookie: makeSignedSessionCookie(SECRET, token),
  ...CONTRACT,
  ...extra,
})
const botHeaders = (token: string) => ({ Authorization: `Bearer ${token}`, ...CONTRACT })

const createEnv = (): ApiEnv =>
  ({
    DB: {} as D1Database,
    COMMUNITY_MEDIA: { delete: vi.fn(async () => undefined) } as unknown as R2Bucket,
    WS_DO_WORKER: { fetch: vi.fn(async () => Response.json({ ok: true, sent: 1, online: [], offline: [] })) } as unknown as Fetcher,
    BETTER_AUTH_SECRET: SECRET,
  }) as ApiEnv

type ChannelSeed = Partial<Record<"srvId" | "catId" | "name" | "type" | "policy" | "botDef" | "parentCh" | "parentMsg", string | null>> & {
  id: string
  creatorId: string
}

function createFixtures(store: TestStore) {
  const { sqlite } = store
  const ins = (sql: string, rows: unknown[][]) => {
    const stmt = sqlite.prepare(sql)
    for (const row of rows) stmt.run(...row)
  }
  return {
    session: (userId: string, token: string) =>
      ins('INSERT INTO session (id,"expiresAt",token,"createdAt","updatedAt","userId") VALUES (?,?,?,?,?,?)', [
        [`sess_${token}`, "2099-01-01T00:00:00.000Z", token, STAMP, STAMP, userId],
      ]),
    users: (rows: Array<[string, string, string, (string | null)?]>) =>
      ins(
        'INSERT INTO user (id,email,name,discriminator,image,"avatarVersion","isBot","ownerUserId","deletedAt","createdAt","updatedAt") '
        + "VALUES (?,?,?,?,null,0,?,?,null,?,?)",
        rows.map(([id, name, disc, owner]) => [id, `${id}@example.test`, name, disc, owner ? 1 : 0, owner ?? null, STAMP, STAMP]),
      ),
    botKey: async (ownerId: string, botId: string, machineId = "mach_sec") => {
      ins("INSERT OR IGNORE INTO community_machine (id,user_id,display_name,created_at,updated_at) VALUES (?,?,?,?,?)", [
        [machineId, ownerId, "SecBox", STAMP, STAMP],
      ])
      ins(
        "INSERT OR IGNORE INTO community_bot_binding (user_id,machine_id,runtime,is_active,created_at) "
        + "VALUES (?,?,'claude',1,?)",
        [[botId, machineId, STAMP]],
      )
      return (await queries.communityMachine.mintAgentRunnerKey(store.db, { userId: ownerId, machineId, agentId: botId })).runnerKey
    },
    servers: (rows: Array<[string, string, string, string]>) =>
      ins(
        "INSERT INTO community_server (id,name,discriminator,owner_id,created_at) VALUES (?,?,?,?,?)",
        rows.map((r) => [...r, STAMP]),
      ),
    members: (rows: Array<[string, string, string, string, number, number?]>) =>
      ins(
        "INSERT INTO community_server_member (id,server_id,user_id,role,hide_my_bots,allow_bot_in_private_without_owner,joined_at) "
        + "VALUES (?,?,?,?,?,?,?)",
        rows.map(([id, srvId, userId, role, hide, allowPriv = 0]) => [id, srvId, userId, role, hide, allowPriv, STAMP]),
      ),
    category: (id: string, srvId: string, name: string, isPrivate: number) =>
      ins("INSERT INTO community_category (id,server_id,name,position,private) VALUES (?,?,?,0,?)", [[id, srvId, name, isPrivate]]),
    channels: (rows: ChannelSeed[]) =>
      ins(
        "INSERT INTO community_channel (id,server_id,category_id,name,type,topic,position,archived,message_count,"
        + "created_at,creator_id,posting_policy,bot_default_permission,parent_channel_id,parent_message_id) "
        + "VALUES (?,?,?,?,?,'',0,0,1,?,?,?,?,?,?)",
        rows.map((r) => [
          r.id, r.srvId ?? null, r.catId ?? null, r.name ?? null, r.type ?? "text", STAMP,
          r.creatorId, r.policy ?? "everyone", r.botDef ?? "write", r.parentCh ?? null, r.parentMsg ?? null,
        ]),
      ),
    channelMembers: (rows: Array<[string, string, string, string]>) =>
      ins(
        "INSERT INTO community_channel_member (id,channel_id,user_id,relation,added_at) VALUES (?,?,?,?,?)",
        rows.map((r) => [...r, STAMP]),
      ),
    invites: (rows: Array<[string, string, string, string, number?]>) =>
      ins(
        "INSERT INTO community_server_invite (id,server_id,created_by,token,max_uses,uses,created_at) VALUES (?,?,?,?,?,0,?)",
        rows.map(([id, srvId, createdBy, token, maxUses = 10]) => [id, srvId, createdBy, token, maxUses, STAMP]),
      ),
    messages: (rows: Array<[string, string, string, number, string]>) =>
      ins(
        "INSERT INTO community_message (id,author_id,content,type,channel_id,seq,created_at) VALUES (?,?,?,'default',?,?,?)",
        rows.map(([id, chId, authorId, seq, content]) => [id, authorId, content, chId, seq, STAMP]),
      ),
    marks: (rows: Array<[string, string, string, string, string]>) =>
      ins(
        "INSERT INTO community_message_mark (id,user_id,channel_id,message_id,note,created_at,updated_at) VALUES (?,?,?,?,?,?,?)",
        rows.map((r) => [...r, STAMP, STAMP]),
      ),
  }
}

describe("Track 1 security regressions: delegated bot auth, bots marks scope, stale invites & bot admin", () => {
  let store: TestStore
  let fx: ReturnType<typeof createFixtures>
  let env: ApiEnv

  const callApi = (method: string, path: string, headers: Record<string, string>, jsonBody?: unknown) =>
    app.request(
      `https://alook.ai${API}${path}`,
      {
        method,
        headers: jsonBody !== undefined ? { "Content-Type": "application/json", ...headers } : headers,
        ...(jsonBody !== undefined ? { body: JSON.stringify(jsonBody) } : {}),
      },
      env,
    )

  beforeEach(() => {
    store = createMigratedDb()
    currentDb = store.db
    fx = createFixtures(store)
    env = createEnv()
  })

  afterEach(() => {
    currentDb = null
    store.sqlite.close()
  })

  it("blocks X-Alook-Bot-Id with 403 on non-membership routes while allowing the 3 membership routes", async () => {
    fx.users([["owner", "Owner", "0001"], ["bot1", "BotOne", "9001", "owner"]])
    fx.session("owner", "tok_owner")
    const botKey = await fx.botKey("owner", "bot1")
    fx.servers([["srv_1", "Lab", "1001", "owner"]])
    fx.members([["sm_o", "srv_1", "owner", "owner", 0], ["sm_b", "srv_1", "bot1", "member", 1]])
    fx.category("cat_priv", "srv_1", "Private", 1)
    fx.channels([
      { id: "ch_pub", srvId: "srv_1", name: "general", creatorId: "owner" },
      { id: "ch_priv", srvId: "srv_1", catId: "cat_priv", name: "secret", creatorId: "owner" },
    ])
    fx.channelMembers([["cm_o", "ch_priv", "owner", "access"], ["cm_b", "ch_priv", "bot1", "access"]])
    fx.invites([["inv_1", "srv_1", "owner", "tok_inv", 5]])

    const delegated = humanHeaders("tok_owner", { [COMMUNITY_BOT_ACTOR_HEADER]: "bot1" })
    const deniedRoutes: Array<[string, string, unknown?]> = [
      ["GET", "/channels/ch_pub/messages"],
      ["POST", "/channels/ch_pub/messages", { content: "impersonated" }],
      ["GET", "/schedule/events"],
      ["POST", "/schedule/events", { title: "x" }],
      ["POST", "/messages/external-send", { channel: "wechat", to: "x", content: "hi" }],
      ["POST", "/invites/tok_inv/join"],
      ["GET", "/servers/channels?view=recent"],
    ]
    for (const [method, path, body] of deniedRoutes) {
      const res = await callApi(method, path, delegated, body)
      expect(res.status, `${method} ${path}`).toBe(403)
      expect(res.headers.get("Vary"), `${method} ${path}`).toContain(COMMUNITY_BOT_ACTOR_HEADER)
      await expect(res.json()).resolves.toMatchObject({
        error: { code: "not_allowed", message: "delegated bot actor is not allowed on this route" },
      })
    }

    const botSend = await callApi("POST", "/channels/resolve/messages", botHeaders(botKey), {
      channel: "/Lab#1001/general",
      content: { text: "authentic bot msg" },
    })
    expect(botSend.status).toBe(200)
    const botRecent = await callApi("GET", "/servers/channels?view=recent", botHeaders(botKey))
    expect(botRecent.status).toBe(200)

    const allowedRoutes: Array<[string, string, number]> = [
      ["GET", "/servers/channels", 200],
      ["DELETE", `/channels/resolve/members/self?ref=${encodeURIComponent("/Lab#1001/secret")}`, 204],
      ["POST", `/servers/resolve/leave?server=${encodeURIComponent("Lab#1001")}`, 204],
    ]
    for (const [method, path, expected] of allowedRoutes) {
      expect((await callApi(method, path, delegated)).status, `${method} ${path}`).toBe(expected)
    }
  })

  it("hides 3rd-party private DM, Group DM, and unreadable channel marks from GET /bots/:id/marks", async () => {
    fx.users([["owner", "Owner", "0001"], ["bot1", "BotOne", "9001", "owner"], ["stranger", "Stranger", "0002"]])
    fx.session("owner", "tok_owner")
    await fx.botKey("owner", "bot1")
    fx.servers([["srv_1", "Commons", "2001", "stranger"]])
    fx.members([
      ["sm_s", "srv_1", "stranger", "owner", 0],
      ["sm_o", "srv_1", "owner", "member", 0, 1],
      ["sm_b", "srv_1", "bot1", "member", 1],
    ])
    fx.category("cat_p", "srv_1", "Private", 1)
    fx.channels([
      { id: "ch_vis", srvId: "srv_1", name: "general", creatorId: "stranger" },
      { id: "ch_pn", srvId: "srv_1", name: "locked", creatorId: "stranger" },
      { id: "ch_priv", srvId: "srv_1", catId: "cat_p", name: "vault", creatorId: "stranger" },
      { id: "ch_dm", type: "dm", creatorId: "stranger" },
      { id: "ch_gdm", name: "SecretGroup", type: "group_dm", creatorId: "stranger" },
    ])
    fx.channelMembers([
      ["cm_pn", "ch_pn", "owner", "perm_none"], ["cm_ps", "ch_priv", "stranger", "access"], ["cm_pb", "ch_priv", "bot1", "access"],
      ["cm_ds", "ch_dm", "stranger", "access"], ["cm_db", "ch_dm", "bot1", "access"],
      ["cm_gs", "ch_gdm", "stranger", "access"], ["cm_gb", "ch_gdm", "bot1", "access"],
    ])
    fx.messages([
      ["m_vis", "ch_vis", "stranger", 1, "visible msg"], ["m_pn", "ch_pn", "stranger", 1, "perm_none secret"],
      ["m_priv", "ch_priv", "stranger", 1, "private vault secret"], ["m_dm", "ch_dm", "stranger", 1, "3p dm secret"],
      ["m_gdm", "ch_gdm", "stranger", 1, "3p group secret"],
    ])
    fx.marks([
      ["mk_vis", "bot1", "ch_vis", "m_vis", "ok"], ["mk_pn", "bot1", "ch_pn", "m_pn", "leak1"],
      ["mk_priv", "bot1", "ch_priv", "m_priv", "leak2"], ["mk_dm", "bot1", "ch_dm", "m_dm", "leak3"],
      ["mk_gdm", "bot1", "ch_gdm", "m_gdm", "leak4"],
    ])

    const res = await callApi("GET", "/bots/bot1/marks", humanHeaders("tok_owner"))
    expect(res.status).toBe(200)
    const body = (await res.json()) as { marked: Array<{ id: string; m: { content: string } }> }
    expect(body.marked.map((entry) => entry.id)).toEqual(["mk_vis"])
    expect(body.marked[0]?.m.content).toBe("visible msg")
  })

  it("revokes kicked owner invites, blocks unattended bot rejoin, fails closed on orphan bots, and blocks bot admin", async () => {
    fx.users([
      ["srv_owner", "SrvOwner", "0001"], ["alice", "Alice", "0002"], ["alice_bot", "AliceBot", "9002", "alice"],
      ["orphan_owner", "OrphanOwner", "0003"], ["orphan_bot", "OrphanBot", "9003", "orphan_owner"],
      ["legacy_bot", "LegacyBot", "9004", "srv_owner"], ["bob", "Bob", "0005"], ["bob_bot", "BobBot", "9005", "bob"],
      ["carol", "Carol", "0006"], ["carol_bot", "CarolBot", "9006", "carol"],
    ])
    fx.session("srv_owner", "tok_so")
    const aliceBotKey = await fx.botKey("alice", "alice_bot", "mach_alice")
    const orphanBotKey = await fx.botKey("orphan_owner", "orphan_bot", "mach_orphan")
    const legacyBotKey = await fx.botKey("srv_owner", "legacy_bot", "mach_legacy")

    fx.servers([["srv_sec", "SecGuild", "3001", "srv_owner"], ["srv_other", "OtherGuild", "3002", "alice"]])
    fx.members([
      ["sm_so", "srv_sec", "srv_owner", "owner", 1], ["sm_al", "srv_sec", "alice", "member", 0],
      ["sm_ab", "srv_sec", "alice_bot", "member", 1], ["sm_ob", "srv_sec", "orphan_bot", "member", 1],
      ["sm_lab", "srv_sec", "legacy_bot", "admin", 1], ["sm_al_o", "srv_other", "alice", "owner", 0],
      ["sm_bob", "srv_sec", "bob", "member", 0], ["sm_bb", "srv_sec", "bob_bot", "member", 0],
      ["sm_carol", "srv_sec", "carol", "member", 1], ["sm_cb", "srv_sec", "carol_bot", "member", 1],
    ])
    fx.invites([
      ["inv_al_sec", "srv_sec", "alice", "tok_al_sec"],
      ["inv_so_sec", "srv_sec", "srv_owner", "tok_so_sec"],
      ["inv_al_oth", "srv_other", "alice", "tok_al_oth"],
    ])
    fx.channels([
      { id: "ch_read", srvId: "srv_sec", name: "bot-read", creatorId: "srv_owner", botDef: "read" },
      { id: "ch_none", srvId: "srv_sec", name: "bot-none", creatorId: "srv_owner", botDef: "none" },
      { id: "ch_ao", srvId: "srv_sec", name: "announce", creatorId: "srv_owner", policy: "admins_only" },
      { id: "ch_forum", srvId: "srv_sec", name: "issues", type: "forum", creatorId: "srv_owner" },
    ])
    fx.messages([["m_other", "ch_forum", "srv_owner", 1, "Owner Post"], ["m_bot", "ch_forum", "legacy_bot", 2, "Bot Post"]])
    fx.channels([
      { id: "th_o", srvId: "srv_sec", name: "Owner", type: "thread", creatorId: "srv_owner", parentCh: "ch_forum", parentMsg: "m_other" },
      { id: "th_b", srvId: "srv_sec", name: "Bot", type: "thread", creatorId: "legacy_bot", parentCh: "ch_forum", parentMsg: "m_bot" },
    ])
    fx.channelMembers([
      ["cm_lab_pn", "ch_read", "legacy_bot", "perm_none"],
      ["cm_ob_post", "ch_none", "orphan_bot", "poster"],
    ])

    const ownerAuth = humanHeaders("tok_so")
    expect((await callApi("DELETE", "/servers/srv_sec/members/sm_al", ownerAuth)).status).toBe(204)
    const remainingInvites = (
      store.sqlite.prepare("SELECT id FROM community_server_invite ORDER BY id").all() as Array<{ id: string }>
    ).map((r) => r.id)
    expect(remainingInvites).toEqual(["inv_al_oth", "inv_so_sec"])

    fx.invites([["inv_stale", "srv_sec", "alice", "tok_stale", 5]])
    expect((await callApi("POST", "/invites/tok_stale/join", botHeaders(aliceBotKey))).status).toBe(403)
    expect(
      store.sqlite
        .prepare("SELECT COUNT(*) AS cnt FROM community_server_member WHERE server_id='srv_sec' AND user_id='alice_bot'")
        .get(),
    ).toEqual({ cnt: 0 })
    expect(store.sqlite.prepare("SELECT uses FROM community_server_invite WHERE id='inv_stale'").get()).toEqual({ uses: 0 })

    // Clearing a channel override on an orphaned bot keeps viewer-facing human parity ("write")
    // while actual enforcement fails closed to "none" (verified via 404 below).
    const clearOrphan = await callApi("DELETE", "/channels/ch_none/permissions/orphan_bot", ownerAuth)
    expect(clearOrphan.status).toBe(200)
    await expect(clearOrphan.json()).resolves.toMatchObject({ permission: null, resultingPermission: "write" })

    const readMsg = (ch: string) => `/channels/resolve/messages?ref=${encodeURIComponent(`/SecGuild#3001/${ch}`)}`
    const sendBody = (ch: string) => ({ channel: `/SecGuild#3001/${ch}`, content: { text: "x" } })
    const tagBody = (seq: number) => ({ channel: "/SecGuild#3001/issues", seq, property: { type: "tag", value: ["archived"] } })
    const botCases: Array<[string, string, string, unknown, number]> = [
      ["POST", "/channels/resolve/messages", orphanBotKey, sendBody("bot-read"), 403],
      ["GET", readMsg("bot-none"), orphanBotKey, undefined, 404],
      ["PUT", "/messages/resolve/properties", legacyBotKey, tagBody(1), 403],
      ["PUT", "/messages/resolve/properties", legacyBotKey, tagBody(2), 200],
      ["POST", "/channels/resolve/messages", legacyBotKey, sendBody("announce"), 403],
      ["GET", readMsg("bot-read"), legacyBotKey, undefined, 404],
    ]
    for (const [method, path, key, body, status] of botCases) {
      expect((await callApi(method, path, botHeaders(key), body)).status, `${method} ${path}`).toBe(status)
    }

    // Hidden bots (active hide_my_bots=1 or orphaned) mask bot identity; visible bot returns explicit bot error.
    for (const memberId of ["sm_cb", "sm_ob"]) {
      const promoteHiddenBot = await callApi("PATCH", `/servers/srv_sec/members/${memberId}`, ownerAuth, { role: "admin" })
      expect(promoteHiddenBot.status).toBe(400)
      await expect(promoteHiddenBot.json()).resolves.toMatchObject({
        error: { message: "cannot promote this member to admin" },
      })
    }
    const promoteVisibleBot = await callApi("PATCH", "/servers/srv_sec/members/sm_bb", ownerAuth, { role: "admin" })
    expect(promoteVisibleBot.status).toBe(400)
    await expect(promoteVisibleBot.json()).resolves.toMatchObject({
      error: { message: "cannot promote a bot to admin" },
    })
    expect((await callApi("PATCH", "/servers/srv_sec/members/sm_lab", ownerAuth, { role: "member" })).status).toBe(200)
  })

  it("enforces private Page share boundary and blocks SDK tokens on POST /channels/:id/messages", async () => {
    fx.users([
      ["alice", "Alice", "0001"],
      ["bob", "Bob", "0002"],
      ["carol", "Carol", "0003"],
    ])
    fx.session("alice", "tok_alice")
    fx.session("bob", "tok_bob")
    fx.servers([["srv_bob", "BobGuild", "4001", "bob"]])
    fx.members([
      ["sm_bob", "srv_bob", "bob", "owner", 0],
      ["sm_alice", "srv_bob", "alice", "member", 0],
    ])
    fx.channels([
      { id: "dm_ab", type: "dm", creatorId: "alice" },
      { id: "dm_bc", type: "dm", creatorId: "bob" },
      { id: "gdm_abc", type: "group_dm", name: "Group", creatorId: "alice" },
      { id: "ch_bob", srvId: "srv_bob", name: "public", creatorId: "bob" },
      { id: "ch_bob_2", srvId: "srv_bob", name: "archive", creatorId: "bob" },
    ])
    fx.channelMembers([
      ["cm_dm_a", "dm_ab", "alice", "access"],
      ["cm_dm_b", "dm_ab", "bob", "access"],
      ["cm_dm_bc_b", "dm_bc", "bob", "access"],
      ["cm_dm_bc_c", "dm_bc", "carol", "access"],
      ["cm_gdm_a", "gdm_abc", "alice", "access"],
      ["cm_gdm_b", "gdm_abc", "bob", "access"],
      ["cm_gdm_c", "gdm_abc", "carol", "access"],
    ])
    store.sqlite.exec(`
      INSERT INTO community_friendship (id, requester_id, addressee_id, status, created_at, updated_at) VALUES
        ('fr_ab', 'alice', 'bob', 'accepted', '${STAMP}', '${STAMP}'),
        ('fr_bc', 'bob', 'carol', 'accepted', '${STAMP}', '${STAMP}');
      INSERT INTO community_attachment (
        id, uploader_id, r2_key, filename, content_type, size, upload_scope, created_at
      ) VALUES
        ('att_p1', 'alice', 'attachments/p1.zip', 'p1.zip', 'application/zip', 64, 'human', '${STAMP}'),
        ('att_p2', 'alice', 'attachments/p2.zip', 'p2.zip', 'application/zip', 64, 'human', '${STAMP}'),
        ('att_p3', 'alice', 'attachments/p3.zip', 'p3.zip', 'application/zip', 64, 'human', '${STAMP}');
      INSERT INTO community_page (
        id, artifact_id, archive_attachment_id, owner_user_id, bot_id, public_share_token, type, title, created_at
      ) VALUES
        ('pg_priv', 'art_p1', 'att_p1', 'alice', NULL, NULL, 'page', 'Alice Private Note', '${STAMP}'),
        ('pg_dm_th', 'art_p2', 'att_p2', 'alice', NULL, NULL, 'page', 'Alice DM Thread Note', '${STAMP}'),
        ('pg_gdm', 'art_p3', 'att_p3', 'alice', NULL, NULL, 'page', 'Alice Group Note', '${STAMP}');
      INSERT INTO community_message (id, author_id, content, type, channel_id, seq, created_at) VALUES
        ('m_dm_1', 'alice', '', 'default', 'dm_ab', 1, '${STAMP}'),
        ('m_gdm_1', 'alice', '', 'default', 'gdm_abc', 1, '${STAMP}');
      INSERT INTO community_channel (
        id, server_id, parent_channel_id, parent_message_id, name, type, topic, position, archived,
        message_count, created_at, creator_id, posting_policy, bot_default_permission
      ) VALUES (
        'dm_th_ab', NULL, 'dm_ab', 'm_dm_1', 'Sidechat', 'thread', '', 0, 0,
        1, '${STAMP}', 'alice', 'everyone', 'write'
      );
      INSERT INTO community_message (id, author_id, content, type, channel_id, seq, created_at) VALUES
        ('m_dm_th_1', 'alice', '', 'default', 'dm_th_ab', 1, '${STAMP}');
      INSERT INTO community_message_page (message_id, page_id) VALUES
        ('m_dm_1', 'pg_priv'),
        ('m_dm_th_1', 'pg_dm_th'),
        ('m_gdm_1', 'pg_gdm');
    `)

    // 1. DM peer Bob cannot re-bind Alice's private 1:1 DM Page (or 1:1 DM thread Page) into Bob's
    // server or another 1:1 DM -> 403, but CAN share into the SAME 1:1 DM -> 201
    const peerShare = await callApi("POST", "/channels/ch_bob/messages", humanHeaders("tok_bob"), {
      content: "",
      page: { id: "pg_priv" },
    })
    expect(peerShare.status).toBe(403)
    const peerOtherDmShare = await callApi("POST", "/channels/dm_bc/messages", humanHeaders("tok_bob"), {
      content: "",
      page: { id: "pg_priv" },
    })
    expect(peerOtherDmShare.status).toBe(403)
    const peerDmThreadOutward = await callApi("POST", "/channels/ch_bob/messages", humanHeaders("tok_bob"), {
      content: "",
      page: { id: "pg_dm_th" },
    })
    expect(peerDmThreadOutward.status).toBe(403)
    expect(
      store.sqlite
        .prepare("SELECT COUNT(*) AS cnt FROM community_message_page WHERE page_id = 'pg_priv'")
        .get(),
    ).toEqual({ cnt: 1 })

    const peerSameDmShare = await callApi("POST", "/channels/dm_ab/messages", humanHeaders("tok_bob"), {
      content: "",
      page: { id: "pg_priv" },
    })
    expect(peerSameDmShare.status).toBe(201)

    // 1b. Non-owner Bob CAN share a private Page from a readable Group DM to another chat -> 201
    const peerGdmShare = await callApi("POST", "/channels/ch_bob/messages", humanHeaders("tok_bob"), {
      content: "",
      page: { id: "pg_gdm" },
    })
    expect(peerGdmShare.status).toBe(201)

    // 2. SDK aac_* write token cannot attach { page: { id } } even for the Page owner -> 403
    const sdkToken = `aac_${"b".repeat(64)}`
    await queries.automation.createAccessCode(
      store.db,
      "alice",
      {
        name: "SDK Writer",
        expiresIn: "30d",
        permissions: [
          { permission: "sdk.read", limit: 100, period: "day" },
          { permission: "sdk.write", limit: 100, period: "day" },
        ],
      },
      await hashAutomationSecret(sdkToken),
    )
    const sdkHeaders = { Authorization: `Bearer ${sdkToken}`, ...CONTRACT }
    const sdkPageRes = await callApi("POST", "/channels/ch_bob/messages", sdkHeaders, {
      content: "",
      page: { id: "pg_priv" },
    })
    expect(sdkPageRes.status).toBe(403)
    const sdkNullPageRes = await callApi("POST", "/channels/ch_bob/messages", sdkHeaders, {
      content: "sneaky",
      page: null,
    })
    expect(sdkNullPageRes.status).toBe(403)

    // Plain SDK text message without page still works -> 201
    const sdkTextRes = await callApi("POST", "/channels/ch_bob/messages", sdkHeaders, {
      content: "plain sdk message",
    })
    expect(sdkTextRes.status).toBe(201)

    // 2b. Forward route: DM peer Bob cannot forward Alice's private DM Page into Bob's server -> 403
    const peerFwdPriv = await callApi("POST", "/messages/forward", humanHeaders("tok_bob"), {
      sourceChannelId: "dm_ab",
      targetChannelId: "ch_bob",
      messageIds: ["m_dm_1"],
    })
    expect(peerFwdPriv.status).toBe(403)
    expect(
      store.sqlite
        .prepare("SELECT COUNT(*) AS cnt FROM community_message_page WHERE page_id = 'pg_priv'")
        .get(),
    ).toEqual({ cnt: 2 })

    // 2c. Forward route: owner Alice's SDK aac_* token cannot forward her own private Page -> 403,
    // while forwarding a plain text message without a Page still succeeds -> 201
    store.sqlite.exec(`
      INSERT INTO community_message (id, author_id, content, type, channel_id, seq, created_at)
      VALUES ('m_dm_text', 'alice', 'plain note', 'default', 'dm_ab', 3, '${STAMP}');
    `)
    const sdkFwdPage = await callApi("POST", "/messages/forward", sdkHeaders, {
      sourceChannelId: "dm_ab",
      targetChannelId: "ch_bob",
      messageIds: ["m_dm_1"],
    })
    expect(sdkFwdPage.status).toBe(403)
    const sdkFwdText = await callApi("POST", "/messages/forward", sdkHeaders, {
      sourceChannelId: "dm_ab",
      targetChannelId: "ch_bob",
      messageIds: ["m_dm_text"],
    })
    expect(sdkFwdText.status).toBe(201)

    // 3. Page owner Alice shares her private Page to server channel ch_bob -> 201
    const ownerShare = await callApi("POST", "/channels/ch_bob/messages", humanHeaders("tok_alice"), {
      content: "",
      page: { id: "pg_priv" },
    })
    expect(ownerShare.status).toBe(201)
    const ownerShareBody = (await ownerShare.json()) as { message: { id: string } }

    // 3b. Once bound in readable server channel ch_bob, non-owner teammate Bob CAN share it to
    // chat via POST /channels/:id/messages { page } (201) AND forward it (201), while SDK aac_*
    // stays blocked (403) on BOTH routes, and outward 1:1 DM forward from dm_ab stays blocked (403)
    const peerServerShare = await callApi("POST", "/channels/ch_bob_2/messages", humanHeaders("tok_bob"), {
      content: "",
      page: { id: "pg_priv" },
    })
    expect(peerServerShare.status).toBe(201)
    const peerServerFwd = await callApi("POST", "/messages/forward", humanHeaders("tok_bob"), {
      sourceChannelId: "ch_bob",
      targetChannelId: "ch_bob_2",
      messageIds: [ownerShareBody.message.id],
    })
    expect(peerServerFwd.status).toBe(201)
    const sdkServerFwd = await callApi("POST", "/messages/forward", sdkHeaders, {
      sourceChannelId: "ch_bob",
      targetChannelId: "ch_bob_2",
      messageIds: [ownerShareBody.message.id],
    })
    expect(sdkServerFwd.status).toBe(403)
    const peerStillDmOutwardFwd = await callApi("POST", "/messages/forward", humanHeaders("tok_bob"), {
      sourceChannelId: "dm_ab",
      targetChannelId: "ch_bob_2",
      messageIds: ["m_dm_1"],
    })
    expect(peerStillDmOutwardFwd.status).toBe(403)

    // 4. Once Alice enables publicShareToken, Bob (with read access) can share or forward even from 1:1 DM -> 201
    store.sqlite
      .prepare("UPDATE community_page SET public_share_token = 'pub_tok_1' WHERE id = 'pg_priv'")
      .run()
    const peerPublicShare = await callApi("POST", "/channels/ch_bob/messages", humanHeaders("tok_bob"), {
      content: "",
      page: { id: "pg_priv" },
    })
    expect(peerPublicShare.status).toBe(201)
    const peerPublicFwd = await callApi("POST", "/messages/forward", humanHeaders("tok_bob"), {
      sourceChannelId: "dm_ab",
      targetChannelId: "ch_bob",
      messageIds: ["m_dm_1"],
    })
    expect(peerPublicFwd.status).toBe(201)
  })
})
