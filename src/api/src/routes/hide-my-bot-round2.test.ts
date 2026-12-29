import type { DatabaseSync } from "node:sqlite"
import {
  BUSINESS_SCHEMA_VERSION,
  COMMUNITY_CONTRACT_HEADER,
  pickMaskedBotStatus,
  WS_EVENTS,
} from "@alook/shared"
import { createDb, queries } from "@alook/shared/db"
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"
import {
  createBudgetedD1,
  createMigratedBudgetSqlite,
  signBetterAuthSessionCookie,
} from "../../../shared/test/helpers/budget-d1"
import { app } from "../app"
import type { ApiEnv } from "../types"

const TEST_SECRET = "hide-my-bot-round2-secret-9412"

describe("Hide My Bots Round 2 API security regressions", () => {
  let sqlite: DatabaseSync
  let d1: D1Database
  let env: ApiEnv
  let botRunnerKey: string
  let wsPayloads: Array<{ url: string; body: unknown }>

  const nowMs = Date.now()
  const nowIso = new Date(nowMs).toISOString()
  const oldIso = new Date(nowMs - 3_600_000).toISOString()
  const futureIso = new Date(nowMs + 30 * 86_400_000).toISOString()

  const callApi = async (path: string, init?: RequestInit) => {
    const bg: Promise<unknown>[] = []
    const ctx = {
      waitUntil: (p: Promise<unknown>) => {
        bg.push(p)
      },
      passThroughOnException: () => {},
    } as unknown as ExecutionContext
    const res = await app.fetch(new Request(`http://localhost:3000${path}`, init), env, ctx)
    if (bg.length > 0) await Promise.allSettled(bg)
    return res
  }

  const humanReq = (token: string, path: string, method = "GET", body?: unknown) =>
    callApi(path, {
      method,
      headers: {
        cookie: signBetterAuthSessionCookie(token, TEST_SECRET),
        origin: "http://localhost:3000",
        "content-type": "application/json",
        [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    })

  const botReq = (path: string, method = "GET") =>
    callApi(path, {
      method,
      headers: { authorization: `Bearer ${botRunnerKey}` },
    })

  const expectJson = async <T = Record<string, unknown>>(res: Response, status = 200): Promise<T> => {
    expect(res.status).toBe(status)
    return (await res.json()) as T
  }

  const extractWsEvents = (targetUserId?: string) =>
    wsPayloads.flatMap((entry) => {
      const body = (typeof entry.body === "string" ? JSON.parse(entry.body) : entry.body) as Record<
        string,
        unknown
      >
      if (Array.isArray(body.deliveries)) {
        return (body.deliveries as Array<{ userId: string; event: Record<string, unknown> }>)
          .filter((d) => !targetUserId || d.userId === targetUserId)
          .map((d) => d.event)
      }
      if (Array.isArray(body.userIds) && (body.message || body.event)) {
        if (targetUserId && !(body.userIds as string[]).includes(targetUserId)) return []
        return [(body.message ?? body.event) as Record<string, unknown>]
      }
      if (
        targetUserId
        && !entry.url.includes(encodeURIComponent(targetUserId))
        && !entry.url.includes(targetUserId)
      ) {
        return []
      }
      const ev = (body.payload ?? body.message ?? body) as Record<string, unknown>
      return ev && typeof ev.type === "string" ? [ev] : []
    })

  beforeAll(async () => {
    sqlite = createMigratedBudgetSqlite()
    const insertUser = sqlite.prepare(
      `INSERT INTO user (
        id, name, email, emailVerified, image, avatarVersion,
        createdAt, updatedAt, discriminator, isBot, ownerUserId, deletedAt
      ) VALUES (?, ?, ?, 1, NULL, 0, ?, ?, ?, ?, ?, NULL)`,
    )
    const insertSession = sqlite.prepare(
      `INSERT INTO session (id, token, userId, expiresAt, createdAt, updatedAt)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    sqlite.exec("BEGIN")
    insertUser.run("admin_u", "ServerAdmin", "admin@r2.test", oldIso, oldIso, "1000", 0, null)
    insertUser.run("owner_u", "AliceOwner", "owner@r2.test", oldIso, oldIso, "1001", 0, null)
    insertUser.run("stranger_u", "EveStranger", "stranger@r2.test", oldIso, oldIso, "1003", 0, null)
    insertUser.run("outsider_u", "MalloryOut", "outsider@r2.test", oldIso, oldIso, "1004", 0, null)
    insertUser.run("bot_stealth", "StealthBot", "stealth@bots.test", oldIso, oldIso, "6011", 1, "owner_u")
    insertUser.run("bot_joiner", "JoinBot", "join@bots.test", oldIso, oldIso, "6012", 1, "owner_u")
    insertUser.run("owner_orph2", "GhostOwner2", "orph2@r2.test", oldIso, oldIso, "9911", 0, null)
    insertUser.run("bot_orph2", "OrphBot2", "borph2@bots.test", oldIso, oldIso, "9912", 1, "owner_orph2")
    for (const [id, tok, uid] of [
      ["s-admin", "tok-admin", "admin_u"],
      ["s-owner", "tok-owner", "owner_u"],
      ["s-stranger", "tok-stranger", "stranger_u"],
      ["s-outsider", "tok-outsider", "outsider_u"],
    ]) {
      insertSession.run(id, tok, uid, futureIso, oldIso, oldIso)
    }
    sqlite.exec(`
      INSERT INTO community_user_profile (user_id, about_me, status_emoji, status_text)
      VALUES ('bot_stealth', 'Top-secret bio', '⚡', 'Working'),
             ('bot_orph2', 'Orphan bio', '🤖', 'Orphan');
      INSERT INTO community_machine (
        id, user_id, display_name, hostname, platform, arch, status, last_seen_at, created_at, updated_at
      ) VALUES (
        'm-owner', 'owner_u', 'Mac', 'mac.local', 'darwin', 'arm64',
        'online', '${nowIso}', '${oldIso}', '${nowIso}'
      );
      INSERT INTO community_bot_binding (user_id, machine_id, runtime, is_active, created_at)
      VALUES ('bot_stealth', 'm-owner', 'claude-code', 1, '${oldIso}'),
             ('bot_joiner', 'm-owner', 'codex-cli', 1, '${oldIso}');
      INSERT INTO community_server (id, name, discriminator, description, owner_id, created_at)
      VALUES ('srv_hidden', 'HiddenSrv', '5620', '', 'admin_u', '${oldIso}'),
             ('srv_open', 'OpenSrv', '5621', '', 'admin_u', '${oldIso}');
      INSERT INTO community_server_member (id, server_id, user_id, role, hide_my_bots, joined_at)
      VALUES ('sm_ha', 'srv_hidden', 'admin_u', 'owner', 1, '${oldIso}'),
             ('sm_ho', 'srv_hidden', 'owner_u', 'member', 1, '${oldIso}'),
             ('sm_hs', 'srv_hidden', 'stranger_u', 'member', 1, '${oldIso}'),
             ('sm_hb', 'srv_hidden', 'bot_stealth', 'member', 1, '${oldIso}'),
             ('sm_oa', 'srv_open', 'admin_u', 'owner', 1, '${oldIso}'),
             ('sm_oo', 'srv_open', 'owner_u', 'member', 0, '${oldIso}'),
             ('sm_os', 'srv_open', 'stranger_u', 'member', 1, '${oldIso}'),
             ('sm_ob', 'srv_open', 'bot_stealth', 'member', 0, '${oldIso}'),
             ('sm_open_orph2', 'srv_open', 'bot_orph2', 'member', 0, '${oldIso}');
      INSERT INTO community_channel (
        id, server_id, name, type, topic, position, creator_id, created_at
      ) VALUES ('ch_open', 'srv_open', 'open-chat', 'text', '', 0, 'admin_u', '${oldIso}'),
               ('dm_r2_unfriended', NULL, NULL, 'dm', '', 0, 'outsider_u', '${oldIso}');
      INSERT INTO community_channel_member (id, channel_id, user_id, relation, added_at)
      VALUES ('cm_dm_r2_1', 'dm_r2_unfriended', 'outsider_u', 'access', '${oldIso}'),
             ('cm_dm_r2_2', 'dm_r2_unfriended', 'bot_stealth', 'access', '${oldIso}'),
             ('cm_open_orph2_post', 'ch_open', 'bot_orph2', 'poster', '${oldIso}');
    `)
    sqlite.exec("COMMIT")

    d1 = createBudgetedD1(sqlite).d1
    wsPayloads = []
    const wsFetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(input, init)
      const url = new URL(req.url)
      if (url.pathname.includes("rate-limit")) {
        return Response.json({ allowed: true, remaining: 100, retryAfterSec: 0 })
      }
      if (url.pathname.endsWith("/presence/server") || url.pathname.endsWith("/presence")) {
        return Response.json({ onlineUserIds: ["stranger_u", "bot_stealth", "admin_u"] })
      }
      const text = await req.clone().text().catch(() => "")
      try {
        wsPayloads.push({ url: url.pathname, body: text ? JSON.parse(text) : null })
      } catch {
        wsPayloads.push({ url: url.pathname, body: text })
      }
      return Response.json({ ok: true, delivered: 1, failedUserIds: [] })
    }
    env = {
      DB: d1,
      BETTER_AUTH_SECRET: TEST_SECRET,
      BETTER_AUTH_URL: "http://localhost:3000",
      WS_DO_WORKER: { fetch: wsFetch },
      WS_SERVER: { idFromName: () => "do-id", get: () => ({ fetch: wsFetch }) },
    } as unknown as ApiEnv

    const db = createDb(d1)
    const issued = await queries.communityMachine.mintAgentRunnerKey(db, {
      userId: "owner_u",
      machineId: "m-owner",
      agentId: "bot_stealth",
    })
    botRunnerKey = issued.runnerKey
  })

  beforeEach(() => {
    wsPayloads.length = 0
  })

  afterAll(() => {
    sqlite.close()
  })

  it("masks 1:1 DM bot members and pushes masked PROFILE_UPDATE + STATUS_UPDATE on unfriend/block", async () => {
    const stealthPreset = pickMaskedBotStatus("bot_stealth")

    const dmMembersRes = await expectJson<{
      profiles: Array<{ id: string; kind: string; statusEmoji?: string | null; statusText?: string | null }>
    }>(await humanReq("tok-outsider", "/api/community/channels/dm_r2_unfriended/members?relation=access"))
    expect(dmMembersRes.profiles.find((p) => p.id === "bot_stealth")).toMatchObject({
      id: "bot_stealth",
      kind: "human",
      statusEmoji: stealthPreset.statusEmoji,
      statusText: stealthPreset.statusText,
    })

    // Human unfriend -> hidden bot masked in real time
    sqlite.exec(`
      INSERT OR REPLACE INTO community_friendship (id, requester_id, addressee_id, status, created_at, updated_at)
      VALUES ('fr_r2_unfriend', 'outsider_u', 'bot_stealth', 'accepted', '${oldIso}', '${oldIso}');
    `)
    wsPayloads.length = 0
    expect((await humanReq("tok-outsider", "/api/community/friends/fr_r2_unfriend", "DELETE")).status).toBe(204)
    const afterHumanUnfriend = extractWsEvents("outsider_u")
    expect(afterHumanUnfriend).toContainEqual(
      expect.objectContaining({
        type: WS_EVENTS.PROFILE_UPDATE,
        userId: "bot_stealth",
        kind: "human",
        ownerUserId: null,
        aboutMe: "",
      }),
    )
    expect(afterHumanUnfriend).toContainEqual(
      expect.objectContaining({
        type: WS_EVENTS.STATUS_UPDATE,
        userId: "bot_stealth",
        statusEmoji: stealthPreset.statusEmoji,
        statusText: stealthPreset.statusText,
      }),
    )

    // Bot-initiated unfriend -> hidden bot masked in real time
    sqlite.exec(`
      INSERT OR REPLACE INTO community_friendship (id, requester_id, addressee_id, status, created_at, updated_at)
      VALUES ('fr_r2_bot_unfriend', 'bot_stealth', 'outsider_u', 'accepted', '${oldIso}', '${oldIso}');
    `)
    wsPayloads.length = 0
    expect((await botReq("/api/community/friends/resolve?username=MalloryOut%231004", "DELETE")).status).toBe(200)
    expect(extractWsEvents("outsider_u")).toContainEqual(
      expect.objectContaining({ type: WS_EVENTS.PROFILE_UPDATE, userId: "bot_stealth", kind: "human" }),
    )

    // Block of hidden bot -> masked; unblock cleans up
    sqlite.exec(`
      INSERT OR REPLACE INTO community_friendship (id, requester_id, addressee_id, status, created_at, updated_at)
      VALUES ('fr_r2_block_bot', 'outsider_u', 'bot_stealth', 'accepted', '${oldIso}', '${oldIso}');
    `)
    wsPayloads.length = 0
    expect((await humanReq("tok-outsider", "/api/community/users/bot_stealth/block", "POST")).status).toBe(200)
    expect(extractWsEvents("outsider_u")).toContainEqual(
      expect.objectContaining({ type: WS_EVENTS.PROFILE_UPDATE, userId: "bot_stealth", kind: "human" }),
    )
    expect((await humanReq("tok-outsider", "/api/community/users/bot_stealth/unblock", "POST")).status).toBe(200)

    // Unfriending a bot that remains visible in srv_open MUST NOT mask it
    sqlite.exec(`
      INSERT OR REPLACE INTO community_friendship (id, requester_id, addressee_id, status, created_at, updated_at)
      VALUES ('fr_r2_vis_unfriend', 'stranger_u', 'bot_stealth', 'accepted', '${oldIso}', '${oldIso}');
    `)
    wsPayloads.length = 0
    expect((await humanReq("tok-stranger", "/api/community/friends/fr_r2_vis_unfriend", "DELETE")).status).toBe(204)
    expect(
      extractWsEvents("stranger_u").filter(
        (e) => e.type === WS_EVENTS.PROFILE_UPDATE && e.userId === "bot_stealth",
      ),
    ).toEqual([])
  })

  it("marks visible bots on server members/search/MEMBER_JOIN and fails closed on orphan bots", async () => {
    const db = createDb(d1)

    const openMembersStranger = await expectJson<{
      members: Array<{ userId: string; kind?: string; isBot?: boolean; ownerUserId?: string }>
    }>(await humanReq("tok-stranger", "/api/community/servers/srv_open/members"))
    expect(openMembersStranger.members.find((m) => m.userId === "bot_stealth")).toMatchObject({
      userId: "bot_stealth",
      kind: "bot",
    })
    expect(openMembersStranger.members.find((m) => m.userId === "bot_stealth")?.isBot).toBeUndefined()
    expect(openMembersStranger.members.find((m) => m.userId === "admin_u")?.kind).toBe("human")

    const openSearchOwner = await expectJson<{
      members: Array<{ userId: string; kind?: string; isBot?: boolean; ownerUserId?: string }>
    }>(await humanReq("tok-owner", "/api/community/servers/srv_open/members/search?q=Stealth"))
    expect(openSearchOwner.members.find((m) => m.userId === "bot_stealth")).toMatchObject({
      userId: "bot_stealth",
      kind: "bot",
      isBot: true,
      ownerUserId: "owner_u",
    })

    const hiddenSearchStranger = await expectJson<{
      members: Array<{ userId: string; kind?: string; isBot?: boolean; ownerUserId?: string }>
    }>(await humanReq("tok-stranger", "/api/community/servers/srv_hidden/members/search?q=Stealth"))
    expect(hiddenSearchStranger.members.find((m) => m.userId === "bot_stealth")).toMatchObject({
      userId: "bot_stealth",
      kind: "human",
    })
    expect(hiddenSearchStranger.members.find((m) => m.userId === "bot_stealth")?.isBot).toBeUndefined()

    wsPayloads.length = 0
    expect(
      (await humanReq("tok-owner", "/api/community/servers/srv_open/members", "POST", { userId: "bot_joiner" }))
        .status,
    ).toBe(201)
    expect(extractWsEvents()).toContainEqual(
      expect.objectContaining({
        type: WS_EVENTS.MEMBER_JOIN,
        serverId: "srv_open",
        member: expect.objectContaining({ userId: "bot_joiner", kind: "bot" }),
      }),
    )

    wsPayloads.length = 0
    expect(
      (await humanReq("tok-owner", "/api/community/servers/srv_hidden/members", "POST", { userId: "bot_joiner" }))
        .status,
    ).toBe(201)
    expect(extractWsEvents()).toContainEqual(
      expect.objectContaining({
        type: WS_EVENTS.MEMBER_JOIN,
        serverId: "srv_hidden",
        member: expect.objectContaining({ userId: "bot_joiner", kind: "human" }),
      }),
    )

    // Orphan bot with hide_my_bots=0 (owner_orph2 absent from srv_open) fails closed across ALL visibility twins
    const postersJson = await expectJson<{
      posters: Array<{ userId: string; kind: string }>
    }>(await humanReq("tok-admin", "/api/community/channels/ch_open/posters"))
    expect(postersJson.posters.find((p) => p.userId === "bot_orph2")?.kind).toBe("human")

    const profileCard = await expectJson<{ id: string; kind: string }>(
      await humanReq("tok-stranger", "/api/community/users/bot_orph2/profile"),
    )
    expect(profileCard).toMatchObject({ id: "bot_orph2", kind: "human" })

    const orphanCandidate = { id: "bot_orph2", isBot: true, ownerUserId: "owner_orph2" }
    expect(
      (await queries.communityUserProfile.resolveHiddenBotIdsInServer(db, "srv_open", [orphanCandidate])).has(
        "bot_orph2",
      ),
    ).toBe(true)
    expect(
      (await queries.communityUserProfile.resolveHiddenBotServerIds(db, ["srv_open"], orphanCandidate)).has(
        "srv_open",
      ),
    ).toBe(true)
    expect(
      (
        await queries.communityUserProfile.resolveHiddenBotIdsForViewer(db, "stranger_u", [orphanCandidate])
      ).has("bot_orph2"),
    ).toBe(true)

    const hiddenKeys = await queries.communityUserProfile.resolveHiddenBotChannelKeys(db, [
      { botId: "bot_orph2", channelId: "ch_open" },
    ])
    expect(hiddenKeys.has("bot_orph2\u0000ch_open")).toBe(true)
    expect(hiddenKeys.get("bot_orph2\u0000ch_open")).toBeNull()

    // Round 4 P2-4: all 5 visibility-twin SQL sites enforce ownerMember + active ownerUser fail-closed
    sqlite.exec(`
      INSERT OR IGNORE INTO community_machine (
        id, user_id, display_name, hostname, platform, arch, status, last_seen_at, created_at, updated_at
      ) VALUES (
        'm-orph2', 'owner_orph2', 'OrphMac', 'orph.local', 'darwin', 'arm64',
        'online', '${nowIso}', '${oldIso}', '${nowIso}'
      );
      INSERT OR IGNORE INTO community_bot_binding (user_id, machine_id, runtime, is_active, created_at)
      VALUES ('bot_orph2', 'm-orph2', 'claude-code', 1, '${oldIso}');
      INSERT INTO user (
        id, name, email, emailVerified, image, avatarVersion,
        createdAt, updatedAt, discriminator, isBot, ownerUserId, deletedAt
      ) VALUES (
        'owner_del_srv', 'DeletedOwner', 'delown@r2.test', 1, NULL, 0,
        '${oldIso}', '${oldIso}', '9913', 0, NULL, '${nowIso}'
      ), (
        'bot_del_owner', 'DelOwnerBot', 'bdelown@bots.test', 1, NULL, 0,
        '${oldIso}', '${oldIso}', '9914', 1, 'owner_del_srv', NULL
      ), (
        'bot_observer', 'ObsBot', 'bobs@bots.test', 1, NULL, 0,
        '${oldIso}', '${oldIso}', '9915', 1, 'admin_u', NULL
      );
      INSERT INTO community_user_profile (user_id, about_me, status_emoji, status_text)
      VALUES ('bot_del_owner', 'DelOwner bio', '⚡', 'Working');
      INSERT INTO community_server_member (id, server_id, user_id, role, hide_my_bots, joined_at) VALUES
        ('sm_open_del_o', 'srv_open', 'owner_del_srv', 'member', 0, '${oldIso}'),
        ('sm_open_del_b', 'srv_open', 'bot_del_owner', 'member', 0, '${oldIso}'),
        ('sm_open_obs_b', 'srv_open', 'bot_observer', 'member', 0, '${oldIso}');
      INSERT INTO community_machine (
        id, user_id, display_name, hostname, platform, arch, status, last_seen_at, created_at, updated_at
      ) VALUES (
        'm-del-own', 'owner_del_srv', 'DelMac', 'del.local', 'darwin', 'arm64',
        'online', '${nowIso}', '${oldIso}', '${nowIso}'
      );
      INSERT INTO community_bot_binding (user_id, machine_id, runtime, is_active, created_at)
      VALUES ('bot_del_owner', 'm-del-own', 'claude-code', 1, '${oldIso}');
      INSERT INTO community_message (id, channel_id, seq, author_id, content, created_at)
      VALUES ('msg_open_mark', 'ch_open', 1, 'admin_u', 'hello', '${oldIso}');
      INSERT INTO community_message_mark (id, message_id, channel_id, user_id, note, created_at, updated_at) VALUES
        ('mk_orph', 'msg_open_mark', 'ch_open', 'bot_orph2', 'orphan-note', '${oldIso}', '${oldIso}'),
        ('mk_del', 'msg_open_mark', 'ch_open', 'bot_del_owner', 'del-owner-note', '${oldIso}', '${oldIso}'),
        ('mk_vis', 'msg_open_mark', 'ch_open', 'bot_stealth', 'visible-note', '${oldIso}', '${oldIso}');
    `)

    // 1. listServerBotPresenceAndStatuses
    const srvPres = await queries.communityMachine.listServerBotPresenceAndStatuses(db, "srv_open")
    expect(srvPres.botUserIds).toEqual(expect.arrayContaining(["bot_stealth", "bot_orph2", "bot_del_owner"]))
    expect(srvPres.visibleBotUserIds).toContain("bot_stealth")
    expect(srvPres.visibleBotUserIds).not.toContain("bot_orph2")
    expect(srvPres.visibleBotUserIds).not.toContain("bot_del_owner")
    expect(srvPres.botStatuses.map((s) => s.userId)).toContain("bot_stealth")
    expect(srvPres.botStatuses.map((s) => s.userId)).not.toContain("bot_orph2")
    expect(srvPres.botStatuses.map((s) => s.userId)).not.toContain("bot_del_owner")

    // 2. listVisibleServerIdsForBots
    const visServers = await queries.communityMember.listVisibleServerIdsForBots(db, [
      "bot_stealth",
      "bot_orph2",
      "bot_del_owner",
    ])
    expect(visServers.get("bot_stealth")).toEqual(["srv_open"])
    expect(visServers.get("bot_orph2")).toBeUndefined()
    expect(visServers.get("bot_del_owner")).toBeUndefined()

    // 3. getBotCoMemberAudienceSplit
    const orphSplit = await queries.communityMember.getBotCoMemberAudienceSplit(db, "bot_orph2")
    expect(orphSplit.visibleCoMembers).toEqual([])
    expect(orphSplit.hiddenOnlyCoMembers).toContain("stranger_u")
    const delSplit = await queries.communityMember.getBotCoMemberAudienceSplit(db, "bot_del_owner")
    expect(delSplit.visibleCoMembers).toEqual([])
    expect(delSplit.hiddenOnlyCoMembers).toContain("stranger_u")
    const visSplit = await queries.communityMember.getBotCoMemberAudienceSplit(db, "bot_stealth")
    expect(visSplit.visibleCoMembers).toContain("stranger_u")

    // 4. buildResourceProfilesQuery
    const resRows = await queries.communityUserProfile.buildResourceProfilesQuery(
      db,
      ["bot_stealth", "bot_orph2", "bot_del_owner"],
      "srv_open",
    )
    const hiddenRes = queries.communityUserProfile.hiddenBotIdsFromServerProfileRows(resRows)
    expect(hiddenRes.has("bot_stealth")).toBe(false)
    expect(hiddenRes.has("bot_orph2")).toBe(true)
    expect(hiddenRes.has("bot_del_owner")).toBe(true)

    // 5. listOtherBotMarks
    const otherMarks = await queries.communityMessageMark.listOtherBotMarks(db, "bot_observer", [
      "msg_open_mark",
    ])
    const markHandles = (otherMarks.get("msg_open_mark") ?? []).map((m) => m.handle)
    expect(markHandles).toContain("@StealthBot#6011")
    expect(markHandles).not.toContain("@OrphBot2#9912")
    expect(markHandles).not.toContain("@DelOwnerBot#9914")
  })

  it("hydrates forum thread participant bot profiles via actor-egress (A1-P2-1)", async () => {
    sqlite.exec(`
      INSERT INTO user (
        id, name, email, emailVerified, image, avatarVersion,
        createdAt, updatedAt, discriminator, isBot, ownerUserId, deletedAt
      ) VALUES (
        'owner_r9_a', 'OwnerR9A', 'or9a@r2.test', 1, NULL, 0,
        '${oldIso}', '${oldIso}', '6100', 0, NULL, NULL
      ), (
        'bot_forum_hid', 'ForumHiddenBot', 'bfh@bots.test', 1, '/api/community/bots/bot_forum_hid/avatar', 3,
        '${oldIso}', '${oldIso}', '6101', 1, 'owner_r9_a', NULL
      ), (
        'bot_forum_vis', 'ForumVisibleBot', 'bfv@bots.test', 1, '/api/community/bots/bot_forum_vis/avatar', 4,
        '${oldIso}', '${oldIso}', '6102', 1, 'owner_r9_a', NULL
      );
      INSERT INTO community_user_profile (user_id, about_me, status_emoji, status_text) VALUES
        ('bot_forum_hid', 'Secret hidden bio', '⚡', 'Secret work'),
        ('bot_forum_vis', 'Public bot bio', '⚡', 'Public work');
      INSERT INTO community_server_member (id, server_id, user_id, role, hide_my_bots, joined_at) VALUES
        ('sm_or9a', 'srv_open', 'owner_r9_a', 'member', 0, '${oldIso}'),
        ('sm_bfh', 'srv_open', 'bot_forum_hid', 'member', 1, '${oldIso}'),
        ('sm_bfv', 'srv_open', 'bot_forum_vis', 'member', 0, '${oldIso}');
      INSERT INTO community_channel (id, server_id, name, type, position, created_at)
      VALUES ('ch_forum_r9', 'srv_open', 'ideas', 'forum', 5, '${oldIso}');
      INSERT INTO community_message (id, channel_id, seq, author_id, content, created_at)
      VALUES ('msg_forum_op', 'ch_forum_r9', 1, 'admin_u', 'Forum opener', '${oldIso}');
      INSERT INTO community_channel (
        id, server_id, parent_channel_id, parent_message_id, name, type, creator_id, created_at
      ) VALUES (
        'thr_forum_r9', 'srv_open', 'ch_forum_r9', 'msg_forum_op', 'Post 1', 'thread', 'admin_u', '${oldIso}'
      );
      INSERT INTO community_channel_member (id, channel_id, user_id, relation, added_at) VALUES
        ('tp_bfh', 'thr_forum_r9', 'bot_forum_hid', 'notify', '${oldIso}'),
        ('tp_bfv', 'thr_forum_r9', 'bot_forum_vis', 'notify', '${oldIso}');
    `)

    const res = await expectJson<{
      included: {
        profiles: Array<{
          id: string
          kind?: string
          ownerUserId?: string | null
          avatar?: string | null
          statusEmoji?: string | null
          statusText?: string | null
        }>
      }
    }>(
      await humanReq(
        "tok-stranger",
        "/api/community/channels/ch_forum_r9/threads?include=parentMessage,participants",
      ),
    )

    const byId = new Map(res.included.profiles.map((p) => [p.id, p]))
    expect(byId.get("bot_forum_vis")).toMatchObject({
      id: "bot_forum_vis",
      kind: "bot",
      ownerUserId: "owner_r9_a",
      statusEmoji: "⚡",
      statusText: "Public work",
      avatar: "/api/community/users/bot_forum_vis/avatar?v=4",
    })
    const hidProfile = byId.get("bot_forum_hid")
    expect(hidProfile).toBeDefined()
    expect(hidProfile?.kind).toBe("human")
    expect(hidProfile?.ownerUserId).toBeUndefined()
    expect("ownerUserId" in (hidProfile ?? {})).toBe(false)
    expect(hidProfile?.avatar).toBe("/api/community/users/bot_forum_hid/avatar?v=3")
    expect(hidProfile?.statusText).not.toBe("Secret work")
    expect(JSON.stringify(res)).not.toContain("/api/community/bots/")

    // Also verify include=participants alone (items.length === 0) hydrates identically via prefetchedProfiles.
    const participantsOnlyRes = await expectJson<{
      included: {
        messages: unknown[]
        profiles: Array<{
          id: string
          kind?: string
          ownerUserId?: string | null
          avatar?: string | null
          statusEmoji?: string | null
          statusText?: string | null
        }>
      }
    }>(
      await humanReq(
        "tok-stranger",
        "/api/community/channels/ch_forum_r9/threads?include=participants",
      ),
    )
    expect(participantsOnlyRes.included.messages).toEqual([])
    const pOnlyById = new Map(participantsOnlyRes.included.profiles.map((p) => [p.id, p]))
    expect(pOnlyById.get("bot_forum_vis")).toMatchObject({
      id: "bot_forum_vis",
      kind: "bot",
      ownerUserId: "owner_r9_a",
      statusEmoji: "⚡",
      statusText: "Public work",
    })
    expect(pOnlyById.get("bot_forum_hid")).toMatchObject({
      id: "bot_forum_hid",
      kind: "human",
      avatar: "/api/community/users/bot_forum_hid/avatar?v=3",
    })
    expect("ownerUserId" in (pOnlyById.get("bot_forum_hid") ?? {})).toBe(false)
  })

  it(
    "enforces botDefaultPermission=none for visible bots while preserving anti-oracle on private thread participants",
    async () => {
    sqlite.exec(`
      INSERT INTO user (
        id, name, email, emailVerified, image, avatarVersion,
        createdAt, updatedAt, discriminator, isBot, ownerUserId, deletedAt
      ) VALUES (
        'owner_r9_b', 'OwnerR9B', 'or9b@r2.test', 1, NULL, 0,
        '${oldIso}', '${oldIso}', '6200', 0, NULL, NULL
      ), (
        'owner_r9_c', 'OwnerR9C', 'or9c@r2.test', 1, NULL, 0,
        '${oldIso}', '${oldIso}', '6204', 0, NULL, NULL
      ), (
        'bot_priv_vis', 'PrivVisBot', 'bpv@bots.test', 1, NULL, 0,
        '${oldIso}', '${oldIso}', '6201', 1, 'owner_r9_b', NULL
      ), (
        'bot_priv_hid', 'PrivHidBot', 'bph@bots.test', 1, NULL, 0,
        '${oldIso}', '${oldIso}', '6202', 1, 'owner_r9_b', NULL
      ), (
        'bot_priv_adm', 'PrivAdmBot', 'bpa@bots.test', 1, NULL, 0,
        '${oldIso}', '${oldIso}', '6203', 1, 'owner_r9_c', NULL
      );
      INSERT INTO community_server_member (id, server_id, user_id, role, hide_my_bots, joined_at) VALUES
        ('sm_or9b', 'srv_open', 'owner_r9_b', 'member', 0, '${oldIso}'),
        ('sm_or9c', 'srv_open', 'owner_r9_c', 'member', 0, '${oldIso}'),
        ('sm_bpv', 'srv_open', 'bot_priv_vis', 'member', 0, '${oldIso}'),
        ('sm_bph', 'srv_open', 'bot_priv_hid', 'member', 1, '${oldIso}'),
        ('sm_bpa', 'srv_open', 'bot_priv_adm', 'admin', 0, '${oldIso}');
      INSERT INTO community_category (id, server_id, name, private)
      VALUES ('cat_priv_r9', 'srv_open', 'Secret R9', 1);
      INSERT INTO community_channel (
        id, server_id, category_id, name, type, creator_id, bot_default_permission, created_at
      ) VALUES (
        'ch_priv_none', 'srv_open', 'cat_priv_r9', 'secret-none', 'text', 'admin_u', 'none', '${oldIso}'
      ), (
        'ch_priv_write', 'srv_open', 'cat_priv_r9', 'secret-write', 'text', 'admin_u', 'write', '${oldIso}'
      );
      INSERT INTO community_message (id, channel_id, seq, author_id, content, created_at) VALUES
        ('msg_pn_1', 'ch_priv_none', 1, 'admin_u', 'root', '${oldIso}'),
        ('msg_pw_1', 'ch_priv_write', 1, 'admin_u', 'root', '${oldIso}');
      INSERT INTO community_channel (
        id, server_id, parent_channel_id, parent_message_id, name, type, creator_id, created_at
      ) VALUES (
        'thr_pn_1', 'srv_open', 'ch_priv_none', 'msg_pn_1', 'side-none', 'thread', 'admin_u', '${oldIso}'
      ), (
        'thr_pw_1', 'srv_open', 'ch_priv_write', 'msg_pw_1', 'side-write', 'thread', 'admin_u', '${oldIso}'
      );
      INSERT INTO community_channel_member (id, channel_id, user_id, relation, added_at) VALUES
        ('cm_pn_adm', 'ch_priv_none', 'admin_u', 'access', '${oldIso}'),
        ('cm_pn_bpv', 'ch_priv_none', 'bot_priv_vis', 'access', '${oldIso}'),
        ('cm_pn_bph', 'ch_priv_none', 'bot_priv_hid', 'access', '${oldIso}'),
        ('cm_pw_adm', 'ch_priv_write', 'admin_u', 'access', '${oldIso}'),
        ('cm_pw_bpa_acc', 'ch_priv_write', 'bot_priv_adm', 'access', '${oldIso}'),
        ('cm_pw_bpa_none', 'ch_priv_write', 'bot_priv_adm', 'perm_none', '${oldIso}');
    `)

    // Visible bot without poster/perm_read on botDefaultPermission=none parent -> rejected (400).
    const visDenied = await humanReq("tok-admin", "/api/community/channels/thr_pn_1/participants", "POST", {
      userId: "bot_priv_vis",
    })
    expect(visDenied.status).toBe(400)

    // Hidden bot on botDefaultPermission=none parent -> 201 anti-oracle exemption.
    const hidAllowed = await humanReq("tok-admin", "/api/community/channels/thr_pn_1/participants", "POST", {
      userId: "bot_priv_hid",
    })
    expect(hidAllowed.status).toBe(201)

    // Granting explicit perm_read allows the visible bot to be added (201).
    sqlite.exec(`
      INSERT INTO community_channel_member (id, channel_id, user_id, relation, added_at)
      VALUES ('cm_pn_bpv_read', 'ch_priv_none', 'bot_priv_vis', 'perm_read', '${oldIso}');
    `)
    const visAllowed = await humanReq("tok-admin", "/api/community/channels/thr_pn_1/participants", "POST", {
      userId: "bot_priv_vis",
    })
    expect(visAllowed.status).toBe(201)

    // Bot with role='admin' and perm_none is NOT a human manager -> rejected (400).
    const botAdminDenied = await humanReq(
      "tok-admin",
      "/api/community/channels/thr_pw_1/participants",
      "POST",
      { userId: "bot_priv_adm" },
    )
    expect(botAdminDenied.status).toBe(400)
  })
})
