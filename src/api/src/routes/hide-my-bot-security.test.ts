import type { DatabaseSync } from "node:sqlite"
import {
  BUSINESS_SCHEMA_VERSION,
  COMMUNITY_CONTRACT_HEADER,
  encodeCommunityUserTargetPathSegment,
  HUMAN_STATUS_PRESETS,
  parseMessageDeliveryBatch,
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
import { createActorEgress } from "../services/actor-egress"
import { splitBotProfileAudience } from "../services/fanout"
import { buildBotAvatarObjectKey } from "../services/media-cleanup"
import { hydrateBrowserMessage, loadCommittedMessageCore } from "../services/message-dispatcher-core"
import type { ApiEnv } from "../types"

const TEST_SECRET = "hide-my-bot-security-secret-7885"

describe("Hide My Bots end-to-end API security & red-team regression suite", () => {
  let sqlite: DatabaseSync
  let d1Wrap: { d1: D1Database; sqlLog: string[] }
  let env: ApiEnv
  let botRunnerKey: string

  const nowMs = Date.now()
  const nowIso = new Date(nowMs).toISOString()
  const oldIso = new Date(nowMs - 3_600_000).toISOString()
  const futureIso = new Date(nowMs + 30 * 86_400_000).toISOString()

  const signCookie = (token: string) => signBetterAuthSessionCookie(token, TEST_SECRET)

  const headersFor = (token: string, extra?: Record<string, string>) => ({
    cookie: signCookie(token),
    origin: "http://localhost:3000",
    "content-type": "application/json",
    [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
    ...extra,
  })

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

  const humanReq = (
    token: string,
    path: string,
    method = "GET",
    body?: unknown,
    extra?: Record<string, string>,
  ) =>
    callApi(path, {
      method,
      headers: headersFor(token, extra),
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    })

  const botReq = (path: string, method = "GET", body?: unknown, key = botRunnerKey) =>
    callApi(path, {
      method,
      headers: {
        authorization: `Bearer ${key}`,
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    })

  const expectJson = async <T = Record<string, unknown>>(res: Response, status = 200): Promise<T> => {
    expect(res.status).toBe(status)
    return (await res.json()) as T
  }

  const getWsPayloads = () =>
    (env as unknown as { __wsPayloads: Array<{ url: string; body: unknown }> }).__wsPayloads

  const setHideMyBots = (hideMyBots: boolean) =>
    humanReq("tok-owner", "/api/community/servers/srv_hidden/my-preferences", "PATCH", { hideMyBots })

  beforeAll(async () => {
    sqlite = createMigratedBudgetSqlite()

    const insertUser = sqlite.prepare(
      `INSERT INTO user (id, name, email, emailVerified, image, avatarVersion, avatarObjectKey, createdAt, updatedAt, discriminator, isBot, ownerUserId, deletedAt)
       VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
    )
    const insertSession = sqlite.prepare(
      `INSERT INTO session (id, token, userId, expiresAt, createdAt, updatedAt, ipAddress, userAgent)
       VALUES (?, ?, ?, ?, ?, ?, NULL, NULL)`,
    )

    sqlite.exec("BEGIN")
    insertUser.run("admin_u", "ServerAdmin", "admin@hmb.test", null, 0, null, oldIso, oldIso, "1000", 0, null)
    insertUser.run("owner_u", "AliceOwner", "owner@hmb.test", null, 0, null, oldIso, oldIso, "1001", 0, null)
    insertUser.run("friend_u", "BobFriend", "friend@hmb.test", null, 0, null, oldIso, oldIso, "1002", 0, null)
    insertUser.run("stranger_u", "EveStranger", "stranger@hmb.test", null, 0, null, oldIso, oldIso, "1003", 0, null)
    insertUser.run("outsider_u", "MalloryOut", "outsider@hmb.test", null, 0, null, oldIso, oldIso, "1004", 0, null)
    const botAvatarKey = buildBotAvatarObjectKey("bot_stealth", "v3")
    insertUser.run(
      "bot_stealth",
      "StealthBot",
      "bot-stealth@bots.alook.local",
      "/api/community/bots/bot_stealth/avatar",
      3,
      botAvatarKey,
      oldIso,
      oldIso,
      "6011",
      1,
      "owner_u",
    )
    insertUser.run(
      "bot_ban_target",
      "BanTargetBot",
      "bot-ban@bots.alook.local",
      null,
      0,
      null,
      oldIso,
      oldIso,
      "6012",
      1,
      "owner_u",
    )

    for (const [id, tok, uid] of [
      ["s-admin", "tok-admin", "admin_u"],
      ["s-owner", "tok-owner", "owner_u"],
      ["s-friend", "tok-friend", "friend_u"],
      ["s-stranger", "tok-stranger", "stranger_u"],
      ["s-outsider", "tok-outsider", "outsider_u"],
    ]) {
      insertSession.run(id, tok, uid, futureIso, oldIso, oldIso)
    }

    sqlite.prepare(
      `INSERT INTO community_user_profile (user_id, about_me, status_emoji, status_text)
       VALUES ('bot_stealth', 'Top-secret agent bio', '⚡', 'Working on it'),
              ('bot_ban_target', 'Another bot bio', '💭', 'Thinking')`,
    ).run()

    sqlite.prepare(
      `INSERT INTO community_machine (id, user_id, display_name, hostname, platform, arch, status, last_seen_at, created_at, updated_at)
       VALUES ('m-owner', 'owner_u', 'MacBook', 'mac.local', 'darwin', 'arm64', 'online', ?, ?, ?)`,
    ).run(nowIso, oldIso, nowIso)
    sqlite.prepare(
      `INSERT INTO community_bot_binding (user_id, machine_id, runtime, is_active, created_at)
       VALUES ('bot_stealth', 'm-owner', 'claude-code', 1, ?),
              ('bot_ban_target', 'm-owner', 'codex-cli', 1, ?)`,
    ).run(oldIso, oldIso)

    // srv_hidden: default hide_my_bots = 1 (omitted column to verify DEFAULT 1)
    // srv_open: owner_u explicitly sets hide_my_bots = 0
    sqlite.prepare(
      `INSERT INTO community_server (id, name, discriminator, description, owner_id, created_at)
       VALUES ('srv_hidden', 'HiddenSrv', '5620', '', 'admin_u', ?),
              ('srv_open', 'OpenSrv', '5621', '', 'admin_u', ?)`,
    ).run(oldIso, oldIso)

    sqlite.prepare(
      `INSERT INTO community_server_member (id, server_id, user_id, role, allow_bot_in_private_without_owner, joined_at)
       VALUES ('sm_ha', 'srv_hidden', 'admin_u', 'owner', 0, ?),
              ('sm_ho', 'srv_hidden', 'owner_u', 'member', 0, ?),
              ('sm_hf', 'srv_hidden', 'friend_u', 'member', 0, ?),
              ('sm_hs', 'srv_hidden', 'stranger_u', 'member', 0, ?),
              ('sm_hb', 'srv_hidden', 'bot_stealth', 'member', 0, ?),
              ('sm_hbt', 'srv_hidden', 'bot_ban_target', 'member', 0, ?)`,
    ).run(oldIso, oldIso, oldIso, oldIso, oldIso, oldIso)

    sqlite.prepare(
      `INSERT INTO community_server_member (id, server_id, user_id, role, hide_my_bots, joined_at)
       VALUES ('sm_oa', 'srv_open', 'admin_u', 'owner', 1, ?),
              ('sm_oo', 'srv_open', 'owner_u', 'member', 0, ?),
              ('sm_os', 'srv_open', 'stranger_u', 'member', 1, ?),
              ('sm_ob', 'srv_open', 'bot_stealth', 'member', 0, ?)`,
    ).run(oldIso, oldIso, oldIso, oldIso)

    sqlite.prepare(
      `INSERT INTO community_friendship (id, requester_id, addressee_id, status, created_at, updated_at)
       VALUES ('fr_bob_bot', 'friend_u', 'bot_stealth', 'accepted', ?, ?)`,
    ).run(oldIso, oldIso)

    sqlite.prepare(
      `INSERT INTO community_category (id, server_id, name, position, private)
       VALUES ('cat_pub', 'srv_hidden', 'Public', 0, 0),
              ('cat_priv', 'srv_hidden', 'Private', 1, 1)`,
    ).run()

    sqlite.prepare(
      `INSERT INTO community_channel (id, server_id, category_id, name, type, topic, position, parent_channel_id, creator_id, message_count, archived, bot_default_permission, last_message_at, created_at)
       VALUES ('ch_pub', 'srv_hidden', 'cat_pub', 'general', 'text', '', 0, NULL, 'admin_u', 1, 0, 'read', ?, ?),
              ('ch_priv', 'srv_hidden', 'cat_priv', 'secret', 'text', '', 1, NULL, 'admin_u', 0, 0, 'write', ?, ?),
              ('ch_priv_leave', 'srv_hidden', 'cat_priv', 'leave-room', 'text', '', 2, NULL, 'admin_u', 0, 0, 'write', ?, ?),
              ('th_pub', 'srv_hidden', NULL, 'thread-1', 'thread', '', 0, 'ch_pub', 'admin_u', 1, 0, 'write', ?, ?),
              ('gdm12345', NULL, NULL, 'Squad', 'group_dm', '', 0, NULL, 'owner_u', 0, 0, 'write', ?, ?)`,
    ).run(nowIso, oldIso, nowIso, oldIso, nowIso, oldIso, nowIso, oldIso, nowIso, oldIso)

    sqlite.prepare(
      `INSERT INTO community_channel_member (id, channel_id, user_id, relation, source, added_at)
       VALUES ('cm_priv_admin', 'ch_priv', 'admin_u', 'access', 'added', ?),
              ('cm_priv_l_admin', 'ch_priv_leave', 'admin_u', 'access', 'added', ?),
              ('cm_priv_l_bot', 'ch_priv_leave', 'bot_stealth', 'access', 'added', ?),
              ('cm_th_bot', 'th_pub', 'bot_stealth', 'notify', 'replied', ?),
              ('cm_gdm_o', 'gdm12345', 'owner_u', 'access', 'added', ?),
              ('cm_gdm_out', 'gdm12345', 'outsider_u', 'access', 'added', ?),
              ('cm_gdm_bot', 'gdm12345', 'bot_stealth', 'access', 'added', ?)`,
    ).run(oldIso, oldIso, oldIso, oldIso, oldIso, oldIso, oldIso)

    // Historical message with legacy pii_redactions embed + attachment with pii_filters (H12)
    sqlite.prepare(
      `INSERT INTO community_message (id, author_id, content, channel_id, type, embeds, seq, created_at)
       VALUES ('msg_bot_pii', 'bot_stealth', 'Legacy message [REDACTED]', 'ch_pub', 'default', ?, 1, ?)`,
    ).run(
      JSON.stringify([{ kind: "pii_redactions", spans: [{ start: 15, end: 25, filterId: "f1", filterName: "API Key" }] }]),
      nowIso,
    )
    sqlite.prepare(
      `INSERT INTO community_attachment (id, uploader_id, r2_key, filename, content_type, size, pii_filters, created_at)
       VALUES ('att_pii_1', 'bot_stealth', 'att/1.txt', 'note.txt', 'text/plain', 12, ?, ?)`,
    ).run(JSON.stringify([{ filterId: "f1", filterName: "API Key" }]), nowIso)
    sqlite.prepare(
      `INSERT INTO community_message_attachment (message_id, attachment_id, position)
       VALUES ('msg_bot_pii', 'att_pii_1', 0)`,
    ).run()

    sqlite.prepare(
      `INSERT INTO community_bot_channel_follow (bot_id, channel_id, server_id, created_at, updated_at)
       VALUES ('bot_stealth', 'ch_pub', 'srv_hidden', ?, ?)`,
    ).run(nowIso, nowIso)

    sqlite.exec("COMMIT")

    const budgeted = createBudgetedD1(sqlite)
    d1Wrap = { d1: budgeted.d1, sqlLog: budgeted.counters.sqlLog }
    const r2Fake = {
      async get(key: string) {
        if (key !== botAvatarKey) return null
        return {
          body: new Uint8Array([137, 80, 78, 71]),
          httpMetadata: { contentType: "image/png" },
          etag: "etag-bot-stealth",
          writeHttpMetadata(h: Headers) {
            h.set("content-type", "image/png")
          },
        }
      },
    }
    const wsPayloads: Array<{ url: string; body: unknown }> = []
    const wsFetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(input, init)
      const url = new URL(req.url)
      if (url.pathname.includes("rate-limit")) {
        return Response.json({ allowed: true, remaining: 100, retryAfterSec: 0 })
      }
      if (url.pathname.endsWith("/presence/users")) {
        const body = (await req.json()) as { ids?: string[]; userIds?: string[] }
        return Response.json({ online: [], offline: body.ids ?? body.userIds ?? [] })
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
      DB: d1Wrap.d1,
      COMMUNITY_MEDIA: r2Fake,
      BETTER_AUTH_SECRET: TEST_SECRET,
      BETTER_AUTH_URL: "http://localhost:3000",
      WS_DO_WORKER: { fetch: wsFetch },
      WS_SERVER: {
        idFromName: () => "do-id",
        get: () => ({ fetch: wsFetch }),
      },
    } as unknown as ApiEnv
    ;(env as unknown as { __wsPayloads: typeof wsPayloads }).__wsPayloads = wsPayloads

    const db = createDb(d1Wrap.d1)
    const issued = await queries.communityMachine.mintAgentRunnerKey(db, {
      userId: "owner_u",
      machineId: "m-owner",
      agentId: "bot_stealth",
    })
    botRunnerKey = issued.runnerKey
  })

  beforeEach(() => {
    d1Wrap.sqlLog.length = 0
  })

  afterAll(() => {
    sqlite.close()
  })

  it("enforces default hideMyBots=true, personal-only preferences, and uniform server masking with zero extra queries on members", async () => {
    const prefBody = await expectJson(await humanReq("tok-owner", "/api/community/servers/srv_hidden/my-preferences"))
    expect(prefBody).toMatchObject({ allowBotInPrivateWithoutOwner: false, hideMyBots: true })

    // Server admin CANNOT inspect or bypass hideMyBots in GET /servers/:id/members!
    d1Wrap.sqlLog.length = 0
    const membersBody = await expectJson<{ members: Array<Record<string, unknown>> }>(
      await humanReq("tok-admin", "/api/community/servers/srv_hidden/members"),
    )
    const stealth = membersBody.members.find((m) => m.userId === "bot_stealth")
    const preset = pickMaskedBotStatus("bot_stealth")
    expect(HUMAN_STATUS_PRESETS).toContainEqual({ emoji: preset.statusEmoji, text: preset.statusText })
    expect(stealth).toMatchObject({
      userId: "bot_stealth",
      avatar: "/api/community/users/bot_stealth/avatar?v=3",
      statusEmoji: preset.statusEmoji,
      statusText: preset.statusText,
    })
    expect(stealth?.isBot).toBeUndefined()
    // Zero extra per-bot hide_my_bots lookup query: only getMember + listMembersPaginated (with LEFT JOIN)!
    const hideSql = d1Wrap.sqlLog.filter((s) => s.includes("hide_my_bots"))
    expect(hideSql).toHaveLength(2)
    expect(hideSql[1]).toContain("member_page_bot_owner")

    // Uniform server hiding: even accepted friend and bot owner see masked member row in srv_hidden.
    for (const tok of ["tok-friend", "tok-owner"]) {
      const body = (await (await humanReq(tok, "/api/community/servers/srv_hidden/members")).json()) as {
        members: Array<Record<string, unknown>>
      }
      const row = body.members.find((m) => m.userId === "bot_stealth")
      expect(row?.isBot).toBeUndefined()
      expect(row?.statusEmoji).toBe(preset.statusEmoji)
    }
  })

  it("masks Profile API in hidden server for admin & friend, reveals ONLY to owner, and masks non-friends globally", async () => {
    const preset = pickMaskedBotStatus("bot_stealth")
    const runtimeHdr = { "x-alook-profile-runtime": "1" }

    // Hidden server: admin, friend, and stranger ALL get human profile with aboutMe="" & masked status.
    for (const tok of ["tok-admin", "tok-friend", "tok-stranger"]) {
      const body = await expectJson(await humanReq(tok, "/api/community/users/bot_stealth/profile?serverId=srv_hidden"))
      expect(body).toMatchObject({
        id: "bot_stealth",
        kind: "human",
        aboutMe: "",
        image: "/api/community/users/bot_stealth/avatar?v=3",
        statusEmoji: preset.statusEmoji,
        statusText: preset.statusText,
      })
      expect(body.runtime).toBeUndefined()
      expect(body.ownerProfile).toBeUndefined()
      expect(body.ownedByViewer).toBeUndefined()
    }

    // Sole exception: owner opening their own bot's Profile Card ALWAYS sees real bot info.
    const ownerProfile = await expectJson(
      await humanReq("tok-owner", "/api/community/users/bot_stealth/profile?serverId=srv_hidden", "GET", undefined, runtimeHdr),
    )
    expect(ownerProfile).toMatchObject({
      id: "bot_stealth",
      kind: "bot",
      runtime: "claude-code",
      aboutMe: "Top-secret agent bio",
      ownedByViewer: true,
      statusEmoji: "⚡",
      statusText: "Working on it",
    })

    // Direct bypass attempt without ?serverId= by outsider (no friendship, no open shared server) -> MASKED!
    const outsiderProfile = await expectJson(
      await humanReq("tok-outsider", "/api/community/users/bot_stealth/profile", "GET", undefined, runtimeHdr),
    )
    expect(outsiderProfile).toMatchObject({
      kind: "human",
      aboutMe: "",
      statusEmoji: preset.statusEmoji,
      statusText: preset.statusText,
    })

    // Accepted friend viewing globally (outside hidden server) -> REVEALED!
    const friendProfile = await expectJson(
      await humanReq("tok-friend", "/api/community/users/bot_stealth/profile", "GET", undefined, runtimeHdr),
    )
    expect(friendProfile).toMatchObject({
      kind: "bot",
      runtime: "claude-code",
      aboutMe: "Top-secret agent bio",
    })
  })

  it("unifies avatar URLs (/users/:id/avatar serves bot 200) and blocks /bots/:id/avatar oracle (404 when hidden)", async () => {
    expect((await humanReq("tok-outsider", "/api/community/users/bot_stealth/avatar?v=3")).status).toBe(200)
    expect((await humanReq("tok-outsider", "/api/community/bots/bot_stealth/avatar?v=3")).status).toBe(404)
    // Owner and accepted friend can still fetch /bots/:id/avatar if legacy link hits it.
    expect((await humanReq("tok-owner", "/api/community/bots/bot_stealth/avatar?v=3")).status).toBe(200)
  })

  it("masks ALL non-friend bots in Friend Search, outgoing friend requests, pending list, and H5 requester cancel", async () => {
    const preset = pickMaskedBotStatus("bot_stealth")

    // Even stranger_u (who shares srv_open where hide_my_bots=0!) MUST see human-indistinguishable search & request!
    const searchBody = await expectJson<{ users: Array<Record<string, unknown>> }>(
      await humanReq("tok-stranger", "/api/community/users/search?q=StealthBot"),
    )
    const hit = searchBody.users.find((u) => u.id === "bot_stealth")
    expect(hit).toMatchObject({ id: "bot_stealth", image: "/api/community/users/bot_stealth/avatar?v=3" })
    expect("isBot" in (hit ?? {})).toBe(false)
    expect("ownerUserId" in (hit ?? {})).toBe(false)

    // Outgoing friend request redacts needsOwnerApproval -> null
    const reqBody = await expectJson<{ id?: string; friendshipId?: string; needsOwnerApproval?: unknown }>(
      await humanReq("tok-stranger", "/api/community/friends/request", "POST", { userId: "bot_stealth" }),
      201,
    )
    expect(reqBody.needsOwnerApproval).toBeNull()

    // Pending list masks outgoing bot profile + needsOwnerApproval=null
    const pendingBody = await expectJson<{
      pending: Array<{ id: string; userId: string; kind: string; needsOwnerApproval?: unknown }>
      resources: { profiles: Array<Record<string, unknown>> }
    }>(await humanReq("tok-stranger", "/api/community/friends/pending"))
    const outgoingRow = pendingBody.pending.find((r) => r.userId === "bot_stealth")
    expect(outgoingRow).toBeDefined()
    expect(outgoingRow?.kind).toBe("outgoing")
    expect(outgoingRow?.needsOwnerApproval ?? null).toBeNull()
    const pendingBotProfile = pendingBody.resources.profiles.find((p) => p.id === "bot_stealth")
    expect(pendingBotProfile).toBeDefined()
    expect(pendingBotProfile?.kind).toBe("human")
    expect(pendingBotProfile?.aboutMe).toBe("")
    expect(pendingBotProfile?.statusEmoji).toBe(preset.statusEmoji)

    // H5: Requester can cancel outgoing bot friend request with identical 200 { ok: true }!
    expect(
      await expectJson(await humanReq("tok-stranger", `/api/community/friends/${outgoingRow!.id}/reject`, "POST")),
    ).toEqual({ ok: true })
  })

  it("closes H2, H3, H4, H6, H8, H9, H10, H11, H12, M1, M2, M4 and owner-only following-bots", async () => {
    const preset = pickMaskedBotStatus("bot_stealth")

    // H2: POST /messages/batch strips authorEmail/authorIsBot/authorOwnerUserId/srv:clientNonce/bot_trigger_request,
    // canonicalizes authorImage, and rejects archived non-forum threads (404)
    sqlite.exec(`
      UPDATE community_message SET client_nonce = 'srv:bot-internal-1' WHERE id = 'msg_bot_pii';
      INSERT OR REPLACE INTO community_channel (
        id, server_id, name, type, parent_channel_id, creator_id, archived, created_at
      ) VALUES ('th_archived_sec', 'srv_hidden', 'archived-side', 'thread', 'ch_pub', 'owner_u', 1, '2026-12-20T00:00:00Z');
    `)
    const batchMsgBody = await expectJson<{ messages: Array<Record<string, unknown>> }>(
      await humanReq("tok-stranger", "/api/community/messages/batch", "POST", { channelId: "ch_pub", ids: ["msg_bot_pii"] }),
    )
    expect(batchMsgBody.messages[0]?.authorEmail).toBeUndefined()
    expect(batchMsgBody.messages[0]?.authorIsBot).toBeUndefined()
    expect(batchMsgBody.messages[0]?.authorOwnerUserId).toBeUndefined()
    expect(batchMsgBody.messages[0]?.clientNonce).toBeNull()
    expect(batchMsgBody.messages[0]?.authorImage).toBe("/api/community/users/bot_stealth/avatar?v=3")

    expect(
      (await humanReq("tok-stranger", "/api/community/messages/batch", "POST", {
        channelId: "ch_pub",
        firstInChannelIds: ["th_archived_sec"],
      })).status,
    ).toBe(404)

    // H3: POST /channels/participants/batch strips userIsBot/userOwnerUserId, canonicalizes userImage,
    // and rejects archived non-forum threads (404)
    const batchPartBody = await expectJson<{ participants: Array<Record<string, unknown>> }>(
      await humanReq("tok-stranger", "/api/community/channels/participants/batch", "POST", {
        parentChannelId: "ch_pub",
        channelIds: ["th_pub"],
      }),
    )
    expect(batchPartBody.participants[0]?.userImage).toBe("/api/community/users/bot_stealth/avatar?v=3")
    expect(batchPartBody.participants[0]?.userIsBot).toBeUndefined()
    expect(batchPartBody.participants[0]?.userOwnerUserId).toBeUndefined()

    expect(
      (await humanReq("tok-stranger", "/api/community/channels/participants/batch", "POST", {
        parentChannelId: "ch_pub",
        channelIds: ["th_archived_sec"],
      })).status,
    ).toBe(404)

    // H4: POST /channels DM with non-friend bot returns identical 403 payload to non-friend human (zero oracle!)
    const dmBotRes = await humanReq("tok-outsider", "/api/community/channels", "POST", { type: "dm", userId: "bot_stealth" })
    const dmHumanRes = await humanReq("tok-outsider", "/api/community/channels", "POST", { type: "dm", userId: "friend_u" })
    expect(dmBotRes.status).toBe(403)
    expect(dmHumanRes.status).toBe(403)
    expect(await dmBotRes.json()).toEqual(await dmHumanRes.json())

    // H6: POST/GET /servers/:id/bans masks isBot: false for hidden bot
    expect(
      (await humanReq("tok-admin", "/api/community/servers/srv_hidden/bans", "POST", { userId: "bot_ban_target", reason: "test" })).status,
    ).toBe(201)
    const bansBody = await expectJson<{ bans: Array<{ userId: string; isBot: boolean }> }>(
      await humanReq("tok-admin", "/api/community/servers/srv_hidden/bans"),
    )
    expect(bansBody.bans.find((b) => b.userId === "bot_ban_target")?.isBot).toBe(false)

    // H8 & H12: GET /channels/:id/messages masks bot profile AND strips legacy pii_redactions embed & piiFiltered
    const msgsBody = await expectJson<{
      messages: Array<{ id: string; embeds?: unknown[]; attachments: Array<Record<string, unknown>> }>
      profiles: Array<Record<string, unknown>>
    }>(await humanReq("tok-stranger", "/api/community/channels/ch_pub/messages"))
    const msg = msgsBody.messages.find((m) => m.id === "msg_bot_pii")
    expect(msg).toBeDefined()
    expect(msg?.embeds ?? []).toEqual([])
    expect(msg?.attachments[0]?.piiFiltered).toBeUndefined()
    expect(msg?.attachments[0]?.piiFilters).toBeUndefined()
    const msgBotProfile = msgsBody.profiles.find((p) => p.id === "bot_stealth")
    expect(msgBotProfile).toBeDefined()
    expect(msgBotProfile?.kind).toBe("human")
    expect(msgBotProfile?.aboutMe).toBe("")
    expect(msgBotProfile?.statusEmoji).toBe(preset.statusEmoji)

    // H9: GET /servers/:id/presence returns uniformly sorted online & offline arrays
    const presenceBody = await expectJson<{ online: string[]; offline: string[] }>(
      await humanReq("tok-stranger", "/api/community/servers/srv_hidden/presence"),
    )
    expect(presenceBody.online).toEqual([...presenceBody.online].sort((a, b) => a.localeCompare(b)))
    expect(presenceBody.offline).toEqual([...presenceBody.offline].sort((a, b) => a.localeCompare(b)))

    // H10: GET /channels/:id/permissions hides implicit botDefaultPermission ("read_only") for hidden bot
    const permsBody = await expectJson<{ readOnlyUserIds: string[]; noAccessUserIds: string[] }>(
      await humanReq("tok-admin", "/api/community/channels/ch_pub/permissions"),
    )
    expect(permsBody.readOnlyUserIds).not.toContain("bot_stealth")

    // H11: GET /users/me/dms masks non-friend Group DM bot profile
    const dmsBody = await expectJson<{
      conversations: Array<{ id: string; memberPreviews?: Array<Record<string, unknown>> }>
    }>(await humanReq("tok-outsider", "/api/community/users/me/dms"))
    const gdmConv = dmsBody.conversations.find((conv) => conv.id === "gdm12345")
    const gdmBotProfile = gdmConv?.memberPreviews?.find((p) => p.id === "bot_stealth")
    expect(gdmBotProfile).toBeDefined()
    expect(gdmBotProfile?.kind).toBe("human")
    expect(gdmBotProfile?.statusEmoji).toBe(preset.statusEmoji)

    // P0-3: Private channel add succeeds identically to humans (zero 403 / addRestrictedReason oracle!)
    // and transfer ownership error stays neutral.
    const exclBody = await expectJson<{ members: Array<{ userId: string; addRestrictedReason?: string }> }>(
      await humanReq("tok-admin", "/api/community/servers/srv_hidden/members?excludeChannelId=ch_priv"),
    )
    const exclBot = exclBody.members.find((m) => m.userId === "bot_stealth")
    expect(exclBot).toBeDefined()
    expect(exclBot?.addRestrictedReason).toBeUndefined()

    expect((await humanReq("tok-admin", "/api/community/channels/ch_priv/members", "POST", { userId: "bot_stealth" })).status).toBe(201)

    const transferRes = await humanReq(
      "tok-admin",
      "/api/community/servers/srv_hidden/transfer-ownership",
      "POST",
      { targetUserId: "bot_stealth" },
    )
    expect(transferRes.status).toBe(400)
    expect((await transferRes.text()).toLowerCase()).not.toContain("bot")

    // P0-3: Leaving a 2-member private channel with a hidden bot succeeds (NO 409 last-human oracle!)
    expect((await humanReq("tok-admin", "/api/community/channels/ch_priv_leave/members/admin_u", "DELETE")).status).toBe(204)

    // Pin auth-before-surface-type: non-member probing a non-pinnable thread/DM gets 403/404, never 400 surface oracle!
    expect((await humanReq("tok-outsider", "/api/community/channels/th_pub/pins", "POST", { messageId: "msg_bot_pii" })).status).toBe(403)
    expect((await humanReq("tok-outsider", "/api/community/channels/th_pub/pins/msg_bot_pii", "DELETE")).status).toBe(403)

    // M4: Bot-authenticated server members list masks hidden bot status too
    const botMembersBody = await expectJson<{
      members: Array<{ handle: string; status: { emoji: string | null; text: string } }>
    }>(await botReq("/api/community/servers/resolve/members?server=HiddenSrv%235620"))
    const botSelfRow = botMembersBody.members.find((m) => m.handle === "StealthBot#6011")
    expect(botSelfRow?.status).toEqual({ emoji: preset.statusEmoji, text: preset.statusText })

    // Owner-only following-bots: owner sees own bot; admin/stranger see ZERO other users' bots
    const ownerFollowBody = await expectJson<{ channels: Record<string, Array<{ id: string }>> }>(
      await humanReq("tok-owner", "/api/community/servers/srv_hidden/following-bots"),
    )
    expect(ownerFollowBody.channels.ch_pub?.map((b) => b.id)).toEqual(["bot_stealth"])
    expect(await expectJson(await humanReq("tok-admin", "/api/community/servers/srv_hidden/following-bots"))).toEqual({ channels: {} })

    // Removed dead channel-level following-bots endpoint returns 404.
    expect((await humanReq("tok-owner", "/api/community/channels/ch_pub/following-bots")).status).toBe(404)
  })

  it("closes Evan audit P0-1 (?serverId membership), P0-3 (Group DM WS), P1-6 (pins), and P1-7 (permissions/posters parity)", async () => {
    const preset = pickMaskedBotStatus("bot_stealth")
    const wsPayloads = getWsPayloads()
    wsPayloads.length = 0

    // P0-1: Non-member of srv_open supplying ?serverId=srv_open MUST fail closed (masked human)!
    const spoofedBody = await expectJson(
      await humanReq("tok-outsider", "/api/community/users/bot_stealth/profile?serverId=srv_open", "GET", undefined, {
        "x-alook-profile-runtime": "1",
      }),
    )
    expect(spoofedBody).toMatchObject({
      kind: "human",
      aboutMe: "",
      statusEmoji: preset.statusEmoji,
      statusText: preset.statusText,
    })
    expect(spoofedBody.runtime).toBeUndefined()
    expect(spoofedBody.ownerProfile).toBeUndefined()

    // P1-6: GET /channels/:id/pins in hidden server masks bot author profile!
    expect((await humanReq("tok-admin", "/api/community/channels/ch_pub/pins", "POST", { messageId: "msg_bot_pii" })).status).toBe(201)
    const pinsBody = await expectJson<{
      resources?: { profiles?: Array<Record<string, unknown>> }
      profiles?: Array<Record<string, unknown>>
    }>(await humanReq("tok-stranger", "/api/community/channels/ch_pub/pins"))
    const pinBotProfile = (pinsBody.resources?.profiles ?? pinsBody.profiles ?? []).find((p) => p.id === "bot_stealth")
    expect(pinBotProfile).toBeDefined()
    expect(pinBotProfile?.kind).toBe("human")
    expect(pinBotProfile?.aboutMe).toBe("")
    expect(pinBotProfile?.statusEmoji).toBe(preset.statusEmoji)

    // P0-3: Group DM MESSAGE_CREATE masks bot profile in WS payload AND splitBotProfileAudience puts non-friend groupDmPeers in hiddenOnly!
    wsPayloads.length = 0
    const gdmSendRes = await botReq("/api/community/channels/resolve/messages", "POST", {
      channel: "/.group/gdm12345",
      content: { text: "group dm hello" },
      seenUpToSeq: 0,
    })
    expect(gdmSendRes.status, await gdmSendRes.text()).toBe(200)
    const gdmWsText = JSON.stringify(wsPayloads)
    expect(gdmWsText).toContain("group dm hello")
    expect(gdmWsText).not.toContain("Secret CLI agent bio")
    expect(gdmWsText).not.toContain('"kind":"bot"')
    expect(gdmWsText).toContain('"kind":"human"')

    const db = createDb(d1Wrap.d1)
    const audience = await splitBotProfileAudience(db, "bot_stealth", "owner_u")
    expect(audience.visible).not.toContain("outsider_u")
    expect(audience.hiddenOnly).toContain("outsider_u")
    expect(audience.visible).toContain("owner_u")
    expect(audience.visible).toContain("friend_u")

    // P1-7: PUT/DELETE /channels/:id/permissions/:userId and POST/GET /channels/:id/posters maintain human parity for hidden bots!
    sqlite.prepare("UPDATE community_channel SET bot_default_permission = 'none' WHERE id = 'ch_pub'").run()
    try {
      wsPayloads.length = 0
      expect(
        (await humanReq("tok-admin", "/api/community/channels/ch_pub/permissions/bot_stealth", "PUT", { permission: "read" })).status,
      ).toBe(200)
      wsPayloads.length = 0
      expect((await humanReq("tok-admin", "/api/community/channels/ch_pub/permissions/bot_stealth", "DELETE")).status).toBe(200)
      const delWsText = JSON.stringify(wsPayloads)
      expect(delWsText).toContain("community:channel.permission.change")
      expect(delWsText).toContain('"permission":null')
      expect(delWsText).not.toContain('"permission":"none"')
    } finally {
      sqlite.prepare("UPDATE community_channel SET bot_default_permission = 'read' WHERE id = 'ch_pub'").run()
    }

    expect((await humanReq("tok-admin", "/api/community/channels/ch_pub/posters", "POST", { userId: "bot_stealth" })).status).toBe(201)
    const postersBody = await expectJson<{ posters: Array<{ userId: string; kind: string }> }>(
      await humanReq("tok-admin", "/api/community/channels/ch_pub/posters"),
    )
    expect(postersBody.posters.find((p) => p.userId === "bot_stealth")?.kind).toBe("human")

    // Hidden bot with admin role must be rejected identically to a human admin on PUT /permissions & POST /posters (zero oracle!)
    sqlite.prepare("UPDATE community_server_member SET role = 'admin' WHERE server_id = 'srv_hidden' AND user_id = 'bot_stealth'").run()
    try {
      expect(
        (await humanReq("tok-admin", "/api/community/channels/ch_pub/permissions/bot_stealth", "PUT", { permission: "read" })).status,
      ).toBe(400)
      expect((await humanReq("tok-admin", "/api/community/channels/ch_pub/posters", "POST", { userId: "bot_stealth" })).status).toBe(400)
    } finally {
      sqlite.prepare("UPDATE community_server_member SET role = 'member' WHERE server_id = 'srv_hidden' AND user_id = 'bot_stealth'").run()
    }
  })

  it("closes Claudette R1 P0-1..4, P1-Sec-1/3/5, P1-Contract-1, P1-Perf-3, and P2-1 regressions", async () => {
    const preset = pickMaskedBotStatus("bot_stealth")
    const wsPayloads = getWsPayloads()
    const db = createDb(d1Wrap.d1)

    // P0-1 & P0-2: botDefaultPermission="none" keeps hidden bot in channel presence,
    // allows thread participant add (201), returns resultingPermission="write" on DELETE /permissions,
    // and creates 0 auto-preserved overrides for an admin-owned hidden bot!
    sqlite.prepare("DELETE FROM community_channel_member WHERE channel_id = 'ch_pub' AND user_id = 'bot_stealth'").run()
    sqlite.prepare("UPDATE community_channel SET bot_default_permission = 'write' WHERE id = 'ch_pub'").run()
    sqlite.prepare("UPDATE community_server_member SET role = 'admin' WHERE server_id = 'srv_hidden' AND user_id = 'owner_u'").run()
    try {
      expect((await humanReq("tok-admin", "/api/community/channels/ch_pub", "PATCH", { botDefaultPermission: "none" })).status).toBe(200)
      const permsJson = await expectJson<{
        overrides: Array<{ userId: string }>
        readOnlyUserIds: string[]
        noAccessUserIds: string[]
      }>(await humanReq("tok-admin", "/api/community/channels/ch_pub/permissions"))
      expect(permsJson.overrides.some((p) => p.userId === "bot_stealth")).toBe(false)
      expect(permsJson.noAccessUserIds).not.toContain("bot_stealth")

      // P0-1: Presence & thread participant add treat hidden bot identically to humans!
      const chPresence = await expectJson<{ online: string[]; offline: string[] }>(
        await humanReq("tok-admin", "/api/community/channels/ch_pub/presence"),
      )
      expect([...chPresence.online, ...chPresence.offline]).toContain("bot_stealth")

      expect(
        (await humanReq("tok-admin", "/api/community/channels/th_pub/participants", "POST", { userId: "bot_stealth" })).status,
      ).toBe(201)

      // P0-2: DELETE /permissions/:botId returns resultingPermission: "write" (human parity!)
      expect(
        (await humanReq("tok-admin", "/api/community/channels/ch_pub/permissions/bot_stealth", "PUT", { permission: "read" })).status,
      ).toBe(200)
      const delOverrideJson = await expectJson<{ resultingPermission?: string }>(
        await humanReq("tok-admin", "/api/community/channels/ch_pub/permissions/bot_stealth", "DELETE"),
      )
      expect(delOverrideJson.resultingPermission).toBe("write")
    } finally {
      sqlite.prepare("UPDATE community_channel SET bot_default_permission = 'read' WHERE id = 'ch_pub'").run()
      sqlite.prepare("UPDATE community_server_member SET role = 'member' WHERE server_id = 'srv_hidden' AND user_id = 'owner_u'").run()
    }

    // P0-3: Group DM 2-member self-leave with hidden bot does NOT return 400 last-human!
    sqlite.exec(`
      INSERT INTO community_channel (id, server_id, name, type, creator_id, created_at)
      VALUES ('gdm_leave_2', NULL, 'Two Pair', 'group_dm', 'outsider_u', '2026-12-16T00:00:00Z');
      INSERT INTO community_channel_member (id, channel_id, user_id, relation, added_at) VALUES
        ('gl_1', 'gdm_leave_2', 'outsider_u', 'access', '2026-12-16T00:00:00Z'),
        ('gl_2', 'gdm_leave_2', 'bot_stealth', 'access', '2026-12-16T00:00:00Z');
    `)
    expect((await humanReq("tok-outsider", "/api/community/channels/gdm_leave_2/members/outsider_u", "DELETE")).status).toBe(204)

    // P0-3: Hidden bot added to private channel without owner is silently gated from wake scope!
    expect(await queries.communityMember.canBotReadWakeScope(db, "bot_stealth", { channelId: "ch_priv" })).toBe(false)

    // P0-4: Invite preview avatar returns 200 for a hidden bot with unified /users/:id/avatar!
    const createdInvite = await queries.communityInvite.createInvite(db, {
      serverId: "srv_hidden",
      createdBy: "admin_u",
      maxUses: 10,
    })
    expect((await callApi(`/api/community/invites/${createdInvite.token}/avatars/bot_stealth`)).status).toBe(200)

    // P1-Sec-1: Group DM side-thread MESSAGE_CREATE & bot GET /channels/:threadId/members mask non-friend bot!
    sqlite.exec(`
      INSERT INTO community_message (id, author_id, content, channel_id, type, seq, created_at)
      VALUES ('msg_gdm_root', 'outsider_u', 'root msg', 'gdm12345', 'default', 99, '2026-12-16T00:00:00Z');
      INSERT INTO community_channel (id, server_id, parent_channel_id, parent_message_id, name, type, creator_id, created_at)
      VALUES ('gdm_th_1', NULL, 'gdm12345', 'msg_gdm_root', 'GDM Side Thread', 'thread', 'outsider_u', '2026-12-16T00:00:00Z');
      INSERT INTO community_channel_member (id, channel_id, user_id, relation, added_at) VALUES
        ('gth_1', 'gdm_th_1', 'outsider_u', 'notify', '2026-12-16T00:00:00Z'),
        ('gth_2', 'gdm_th_1', 'bot_stealth', 'notify', '2026-12-16T00:00:00Z');
    `)
    wsPayloads.length = 0
    const gdmThSend = await botReq("/api/community/channels/resolve/messages", "POST", {
      channel: "/.group/gdm12345/#99",
      content: { text: "gdm thread secret check" },
      seenUpToSeq: 0,
    })
    expect(gdmThSend.status, await gdmThSend.text()).toBe(200)
    const gdmThWs = JSON.stringify(wsPayloads)
    expect(gdmThWs).toContain("gdm thread secret check")
    expect(gdmThWs).not.toContain('"kind":"bot"')
    expect(gdmThWs).not.toContain("Secret CLI agent bio")
    const gdmThMembersJson = await expectJson<{
      profiles: Array<{ id: string; kind?: string; aboutMe?: string; statusText?: string | null }>
    }>(await humanReq("tok-outsider", "/api/community/channels/gdm_th_1/members?relation=notify"))
    const gdmThBotProfile = gdmThMembersJson.profiles.find((p) => p.id === "bot_stealth")
    expect(gdmThBotProfile).toBeDefined()
    expect(gdmThBotProfile?.kind).toBe("human")
    expect(gdmThBotProfile?.statusText).not.toBe("Thinking...")

    // P1-Sec-3: Owner removed from private channel when hide_my_bots=true emits ZERO synthetic bot leave message!
    sqlite.exec(`
      INSERT INTO community_channel (id, server_id, category_id, name, type, creator_id, created_at)
      VALUES ('ch_priv_cascade', 'srv_hidden', 'cat_priv', 'priv-cascade', 'text', 'admin_u', '2026-12-16T00:00:00Z');
      INSERT INTO community_channel_member (id, channel_id, user_id, relation, added_at) VALUES
        ('cpc_1', 'ch_priv_cascade', 'admin_u', 'access', '2026-12-16T00:00:00Z'),
        ('cpc_2', 'ch_priv_cascade', 'owner_u', 'access', '2026-12-16T00:00:00Z'),
        ('cpc_3', 'ch_priv_cascade', 'bot_stealth', 'access', '2026-12-16T00:00:00Z');
    `)
    expect((await humanReq("tok-admin", "/api/community/channels/ch_priv_cascade/members/owner_u", "DELETE")).status).toBe(204)
    const cascadeMsgs = sqlite
      .prepare("SELECT content FROM community_message WHERE channel_id = 'ch_priv_cascade'")
      .all() as Array<{ content: string }>
    expect(cascadeMsgs).toHaveLength(0)

    // P1-Sec-5: Bot GET /friends/pending masks unfriended bot aboutMe & statusText!
    sqlite.exec(`
      INSERT INTO user (id, name, discriminator, email, "isBot", "ownerUserId", "emailVerified", "avatarVersion", "createdAt", "updatedAt")
      VALUES ('bot_other', 'OtherBot', '6099', 'bot-other@bots.alook.local', 1, 'admin_u', 1, 0, '2026-12-16T00:00:00Z', '2026-12-16T00:00:00Z');
      INSERT INTO community_user_profile (user_id, about_me, status_emoji, status_text)
      VALUES ('bot_other', 'Top secret other bot bio', '⚡', 'Thinking...');
      INSERT INTO community_friendship (id, requester_id, addressee_id, status, needs_owner_approval, created_at, updated_at)
      VALUES ('fr_bot_pending', 'bot_stealth', 'bot_other', 'pending', 'admin_u', '2026-12-16T00:00:00Z', '2026-12-16T00:00:00Z');
    `)
    const botPendingJson = await expectJson<{
      pendingOutgoing: Array<{ userId: string; bio: string | null; statusEmoji: string | null; statusText: string | null }>
    }>(await botReq("/api/community/friends/pending"))
    const otherPending = botPendingJson.pendingOutgoing.find((p) => p.userId === "bot_other")
    expect(otherPending).toBeDefined()
    expect(otherPending?.bio).toBeNull()
    expect(otherPending?.statusText).not.toBe("Thinking...")
    expect(otherPending?.statusEmoji).toBe(pickMaskedBotStatus("bot_other").statusEmoji)

    // P1-Sec-1 (bot CLI channel member): non-friend bot in Group DM side-thread has masked status!
    sqlite.exec(`
      INSERT INTO community_channel_member (id, channel_id, user_id, relation, added_at)
      VALUES ('gth_3', 'gdm_th_1', 'bot_other', 'notify', '2026-12-16T00:00:00Z');
    `)
    const botCliThMembers = await expectJson<{
      members: Array<{ handle: string; status: { emoji: string; text: string } | null }>
    }>(await botReq(`/api/community/channels/resolve/members?ref=${encodeURIComponent("/.group/gdm12345/#99")}`))
    const otherCliMember = botCliThMembers.members.find((m) => m.handle.startsWith("OtherBot#"))
    expect(otherCliMember).toBeDefined()
    expect(otherCliMember?.status?.text).not.toBe("Thinking...")
    expect(otherCliMember?.status?.emoji).toBe(pickMaskedBotStatus("bot_other").statusEmoji)

    // P1-Perf-3: PATCH /servers/:id/my-preferences hideMyBots toggle fans out ONLY to srv_hidden members (NOT outsider_u / srv_open-only peers)!
    wsPayloads.length = 0
    expect((await setHideMyBots(false)).status).toBe(200)
    const togglePayloads = wsPayloads.map((p) => p.body as { userIds?: string[] })
    const allTargetedUsers = new Set(togglePayloads.flatMap((p) => p.userIds ?? []))
    expect(allTargetedUsers.has("admin_u")).toBe(true)
    expect(allTargetedUsers.has("stranger_u")).toBe(true)
    expect(allTargetedUsers.has("outsider_u")).toBe(false)
    // Restore hideMyBots=true
    await setHideMyBots(true)

    // P2-1: Historical unfriended DM peer is excluded from splitBotProfileAudience visible set!
    sqlite.exec(`
      INSERT INTO community_channel (id, server_id, name, type, created_at)
      VALUES ('dm_unfriended', NULL, NULL, 'dm', '2026-12-16T00:00:00Z');
      INSERT INTO community_channel_member (id, channel_id, user_id, relation, added_at) VALUES
        ('du_1', 'dm_unfriended', 'bot_stealth', 'access', '2026-12-16T00:00:00Z'),
        ('du_2', 'dm_unfriended', 'outsider_u', 'access', '2026-12-16T00:00:00Z');
    `)
    const splitAfterDm = await splitBotProfileAudience(db, "bot_stealth", "owner_u")
    expect(splitAfterDm.visible).not.toContain("outsider_u")

    // P1-Contract-1: parseMessageDeliveryBatch accepts and ignores legacy attachmentPiiOwnerById during rolling deploy!
    const rollingBatch = parseMessageDeliveryBatch({
      communityContract: BUSINESS_SCHEMA_VERSION,
      messageId: "msg_roll_1",
      messageEvent: {
        type: WS_EVENTS.MESSAGE_CREATE,
        channelId: "ch_pub",
        serverId: "srv_hidden",
        message: {
          id: "msg_roll_1",
          channelId: "ch_pub",
          seq: 99,
          authorId: "bot_stealth",
          authorName: "StealthBot",
          authorAvatarVersion: 0,
          content: "hello",
          type: "chat",
          createdAt: "2026-12-16T00:00:00.000Z",
          replyToId: null,
          clientNonce: null,
          attachments: [],
        },
        profiles: [
          {
            id: "bot_stealth",
            name: "StealthBot",
            discriminator: "6011",
            avatar: null,
            avatarVersion: 0,
            kind: "human",
            aboutMe: "",
            bannerColor: null,
            statusEmoji: preset.statusEmoji,
            statusText: preset.statusText,
          },
        ],
      },
      contentUserIds: ["stranger_u"],
      unreadPlainUserIds: [],
      unreadMentionUserIds: [],
      mentionUserIds: [],
      attachmentPiiOwnerById: { att_legacy: "owner_u" },
    })
    expect(rollingBatch.ok).toBe(true)
  })

  it("closes Claudette R2 P0-1 (unattended private channel isolation + thread anti-oracle), P1-1 (scoped hideMyBots toggle preserves owner/friend/visible-server cache), and P1-2 (hidden bot write/read parity under botDefaultPermission)", async () => {
    const wsPayloads = getWsPayloads()

    // R2-P0-1: Admin adds hidden bot (allowBotInPrivateWithoutOwner=false) to private channel ch_priv (201) and posts a message.
    sqlite.exec(`
      INSERT OR REPLACE INTO community_channel (id, server_id, category_id, name, type, topic, position, parent_channel_id, creator_id, message_count, archived, bot_default_permission, last_message_at, created_at)
      VALUES ('ch_priv_trap', 'srv_hidden', 'cat_priv', 'trap-room', 'text', '', 9, NULL, 'admin_u', 0, 0, 'write', '2026-12-16T00:00:00Z', '2026-12-16T00:00:00Z');
      INSERT OR REPLACE INTO community_channel_member (id, channel_id, user_id, relation, source, added_at)
      VALUES ('cm_trap_admin', 'ch_priv_trap', 'admin_u', 'access', 'added', '2026-12-16T00:00:00Z');
    `)
    expect(
      (await humanReq("tok-admin", "/api/community/channels/ch_priv_trap/members", "POST", { userId: "bot_stealth" })).status,
    ).toBe(201)
    expect((await humanReq("tok-admin", "/api/community/channels/ch_priv_trap/members", "POST", { userId: "stranger_u" })).status).toBe(201)

    // R3-P0-1: GET /channels/ch_priv_trap/presence includes BOTH human stranger_u and unattended hidden bot_stealth
    // (zero presence oracle while bot message/inbox/history/list remain fail-closed!).
    const trapPresenceJson = await expectJson<{ online: string[]; offline: string[] }>(
      await humanReq("tok-admin", "/api/community/channels/ch_priv_trap/presence"),
    )
    const trapPresenceUsers = new Set([...trapPresenceJson.online, ...trapPresenceJson.offline])
    expect(trapPresenceUsers.has("stranger_u")).toBe(true)
    expect(trapPresenceUsers.has("bot_stealth")).toBe(true)

    const trapMsgJson = await expectJson<{ message: { id: string } }>(
      await humanReq("tok-admin", "/api/community/channels/ch_priv_trap/messages", "POST", {
        content: "prompt-injection trap secret 7999",
      }),
      201,
    )

    // 1. Bot inbox/pull returns 0 messages from unattended ch_priv_trap!
    const pullBlocked = await botReq("/api/community/users/me/inbox/pull", "POST", {})
    expect(pullBlocked.status).toBe(200)
    expect(await pullBlocked.text()).not.toContain("prompt-injection trap secret 7999")

    // 2. Bot GET /channels/ch_priv_trap/messages -> 403/404!
    expect([403, 404]).toContain((await botReq("/api/community/channels/ch_priv_trap/messages")).status)

    // 3. Bot POST /channels/ch_priv_trap/messages -> 403/404!
    const sendBlocked = await botReq("/api/community/channels/ch_priv_trap/messages", "POST", {
      channel: "/HiddenSrv#5620/trap-room",
      content: { text: "bot reply" },
      seenUpToSeq: 0,
    })
    expect([403, 404]).toContain(sendBlocked.status)

    // 4. Bot GET /servers/resolve/channels?server=... omits ch_priv_trap!
    const resolveChannelsUrl = `/api/community/servers/resolve/channels?server=${encodeURIComponent("HiddenSrv#5620")}`
    const listBlocked = await botReq(resolveChannelsUrl)
    expect(listBlocked.status).toBe(200)
    expect(await listBlocked.text()).not.toContain("trap-room")

    // Anti-oracle: Admin adding bot_stealth to a side thread inside ch_priv_trap STILL returns 201 (no 400 oracle)!
    sqlite.exec(`
      INSERT INTO community_channel (id, server_id, parent_channel_id, parent_message_id, name, type, creator_id, created_at)
      VALUES ('th_trap_1', 'srv_hidden', 'ch_priv_trap', '${trapMsgJson.message.id}', 'Trap Thread', 'thread', 'admin_u', '2026-12-16T00:00:00Z');
      INSERT INTO community_channel_member (id, channel_id, user_id, relation, added_at)
      VALUES ('cth_trap_admin', 'th_trap_1', 'admin_u', 'notify', '2026-12-16T00:00:00Z');
    `)
    expect(
      (await humanReq("tok-admin", "/api/community/channels/th_trap_1/participants", "POST", { userId: "bot_stealth" })).status,
    ).toBe(201)

    // 5. Once owner_u joins ch_priv_trap, all 4 succeed!
    expect((await humanReq("tok-admin", "/api/community/channels/ch_priv_trap/members", "POST", { userId: "owner_u" })).status).toBe(201)

    const listAllowed = await botReq(resolveChannelsUrl)
    expect(listAllowed.status).toBe(200)
    expect(await listAllowed.text()).toContain("trap-room")

    const histAllowed = await botReq("/api/community/channels/ch_priv_trap/messages")
    expect(histAllowed.status).toBe(200)
    expect(await histAllowed.text()).toContain("prompt-injection trap secret 7999")

    const pullAllowed = await botReq("/api/community/users/me/inbox/pull", "POST", {})
    expect(pullAllowed.status).toBe(200)
    expect(await pullAllowed.text()).toContain("prompt-injection trap secret 7999")

    expect(
      (await botReq("/api/community/channels/ch_priv_trap/messages", "POST", {
        channel: "/HiddenSrv#5620/trap-room",
        content: { text: "owner present reply" },
        seenUpToSeq: 1,
      })).status,
    ).toBe(200)

    // R2-P1-1: Toggling hideMyBots: true in srv_hidden sends kind:"human" ONLY to hiddenOnly members (NOT owner_u, friend_u, or srv_open co-members)!
    sqlite.exec(`
      INSERT OR IGNORE INTO user (id, name, discriminator, email, "isBot", "emailVerified", "avatarVersion", "createdAt", "updatedAt")
      VALUES ('srv_hidden_only_u', 'HiddenOnlyUser', '7701', 'hiddenonly@example.com', 0, 1, 0, '2026-12-16T00:00:00Z', '2026-12-16T00:00:00Z');
      INSERT OR IGNORE INTO community_server_member (id, server_id, user_id, role, joined_at)
      VALUES ('sm_honly', 'srv_hidden', 'srv_hidden_only_u', 'member', '2026-12-16T00:00:00Z');
    `)
    await setHideMyBots(false)
    wsPayloads.length = 0
    expect((await setHideMyBots(true)).status).toBe(200)
    const humanProfileTargets = new Set(
      wsPayloads
        .map((p) => p.body as { userIds?: string[]; message?: { type?: string; kind?: string }; event?: { type?: string; kind?: string } })
        .filter((b) => {
          const ev = b?.message ?? b?.event
          return ev?.type === WS_EVENTS.PROFILE_UPDATE && ev?.kind === "human"
        })
        .flatMap((b) => b.userIds ?? []),
    )
    expect(humanProfileTargets.has("srv_hidden_only_u")).toBe(true)
    expect(humanProfileTargets.has("owner_u")).toBe(false)
    expect(humanProfileTargets.has("friend_u")).toBe(false)
    // stranger_u & admin_u also share srv_open (where hide_my_bots=0), so their global bot cache is preserved!
    expect(humanProfileTargets.has("stranger_u")).toBe(false)
    expect(humanProfileTargets.has("admin_u")).toBe(false)

    // R2-P1-2: Hidden bot (hide_my_bots=1) can read & write on botDefaultPermission='read' AND 'none', while visible bot (hide_my_bots=0) gets 403/404!
    sqlite.exec(`
      INSERT INTO community_channel (id, server_id, category_id, name, type, topic, position, creator_id, message_count, archived, bot_default_permission, last_message_at, created_at)
      VALUES ('ch_bot_read', 'srv_hidden', 'cat_pub', 'bot-readonly', 'text', '', 10, 'admin_u', 0, 0, 'read', '2026-12-16T00:00:00Z', '2026-12-16T00:00:00Z'),
             ('ch_bot_none', 'srv_hidden', 'cat_pub', 'bot-none', 'text', '', 11, 'admin_u', 0, 0, 'none', '2026-12-16T00:00:00Z', '2026-12-16T00:00:00Z');
    `)
    expect((await botReq("/api/community/channels/ch_bot_read/messages")).status).toBe(200)
    expect(
      (await botReq("/api/community/channels/resolve/messages", "POST", {
        channel: "/HiddenSrv#5620/bot-readonly",
        content: { text: "hidden can write read-ch" },
        seenUpToSeq: 0,
      })).status,
    ).toBe(200)
    expect((await botReq("/api/community/channels/ch_bot_none/messages")).status).toBe(200)
    expect(
      (await botReq("/api/community/channels/resolve/messages", "POST", {
        channel: "/HiddenSrv#5620/bot-none",
        content: { text: "hidden can write none-ch" },
        seenUpToSeq: 0,
      })).status,
    ).toBe(200)

    // Flip hide_my_bots=0 -> visible bot gets 403 on botDefaultPermission='read' and 404 on 'none'!
    await setHideMyBots(false)
    try {
      expect(
        (await botReq("/api/community/channels/resolve/messages", "POST", {
          channel: "/HiddenSrv#5620/bot-readonly",
          content: { text: "visible blocked" },
          seenUpToSeq: 1,
        })).status,
      ).toBe(403)
      expect((await botReq("/api/community/channels/ch_bot_none/messages")).status).toBe(404)
    } finally {
      await setHideMyBots(true)
    }
  })

  it("closes Maia R4 P0-1 (/my-preferences private-channel break-in) and P0-2 (uninvited admin creator_id handoff + own-bot cascade 409)", async () => {
    // Maia P0-1: stranger_u creates private ch_priv_secret and adds hidden bot_stealth.
    sqlite.exec(`
      INSERT OR REPLACE INTO community_channel (id, server_id, category_id, name, type, topic, position, parent_channel_id, creator_id, message_count, archived, bot_default_permission, last_message_at, created_at)
      VALUES ('ch_priv_secret', 'srv_hidden', 'cat_priv', 'executive-m-and-a', 'text', '', 12, NULL, 'stranger_u', 0, 0, 'write', '2026-12-16T00:00:00Z', '2026-12-16T00:00:00Z');
      INSERT OR REPLACE INTO community_channel_member (id, channel_id, user_id, relation, source, added_at)
      VALUES ('cm_sec_stranger', 'ch_priv_secret', 'stranger_u', 'access', 'added', '2026-12-16T00:00:00Z');
    `)
    expect(
      (await humanReq("tok-stranger", "/api/community/channels/ch_priv_secret/members", "POST", { userId: "bot_stealth" })).status,
    ).toBe(201)
    expect(
      (await humanReq("tok-stranger", "/api/community/channels/ch_priv_secret/messages", "POST", {
        content: "boardroom secret 4242",
      })).status,
    ).toBe(201)

    // 1) R5-P0-1 3-step self-toggle attack:
    //    Step 1: owner_u calls PATCH { hideMyBots: false, allowBotInPrivateWithoutOwner: true } -> 200
    expect(
      (await humanReq("tok-owner", "/api/community/servers/srv_hidden/my-preferences", "PATCH", {
        hideMyBots: false,
        allowBotInPrivateWithoutOwner: true,
      })).status,
    ).toBe(200)
    //    Step 2: owner_u calls GET /my-preferences -> unattendedPrivateChannels MUST be [] (zero channel-name disclosure!)
    const step2Body = await expectJson<{ unattendedPrivateChannels: unknown[] }>(
      await humanReq("tok-owner", "/api/community/servers/srv_hidden/my-preferences"),
    )
    expect(step2Body.unattendedPrivateChannels).toEqual([])
    //    Step 3: owner_u calls PATCH { allowBotInPrivateWithoutOwner: false } -> 200, joinedChannels: [] (zero uninvited auto-join!)
    const step3Body = await expectJson<{ joinedChannels: unknown[] }>(
      await humanReq("tok-owner", "/api/community/servers/srv_hidden/my-preferences", "PATCH", {
        allowBotInPrivateWithoutOwner: false,
      }),
    )
    expect(step3Body.joinedChannels).toEqual([])

    // 2) owner_u STILL gets 403 reading ch_priv_secret AND bot_stealth is re-quarantined!
    expect((await humanReq("tok-owner", "/api/community/channels/ch_priv_secret/messages")).status).toBe(403)
    expect([403, 404]).toContain((await botReq("/api/community/channels/ch_priv_secret/messages")).status)
    expect([403, 404]).toContain(
      (await botReq("/api/community/channels/resolve/messages", "POST", {
        channel: "/HiddenSrv#5620/executive-m-and-a",
        content: { text: "probe" },
        seenUpToSeq: 0,
      })).status,
    )
    const botPullQuarantined = await botReq("/api/community/users/me/inbox/pull", "POST", {})
    expect(botPullQuarantined.status).toBe(200)
    expect(await botPullQuarantined.text()).not.toContain("boardroom secret 4242")

    // Restore hideMyBots: true before Maia P0-2 assertions
    await setHideMyBots(true)

    // Maia P0-2(a): stranger_u leaves private [stranger_u, hidden bot_stealth] -> uninvited admin_u MUST NOT become creator_id and gets 403!
    expect((await humanReq("tok-stranger", "/api/community/channels/ch_priv_secret/members/stranger_u", "DELETE")).status).toBe(204)
    const creatorRow = sqlite
      .prepare("SELECT creator_id AS creatorId FROM community_channel WHERE id = 'ch_priv_secret'")
      .get() as { creatorId: string | null }
    expect(creatorRow.creatorId).toBeNull()
    expect((await humanReq("tok-admin", "/api/community/channels/ch_priv_secret/messages")).status).toBe(403)

    // Maia P0-2(b): owner_u (hide_my_bots=1, allow_bot_in_private_without_owner=0) leaves private [owner_u, own bot_stealth] -> 409 and neither user removed!
    sqlite.exec(`
      INSERT OR REPLACE INTO community_channel (id, server_id, category_id, name, type, topic, position, parent_channel_id, creator_id, message_count, archived, bot_default_permission, last_message_at, created_at)
      VALUES ('ch_priv_ownbot', 'srv_hidden', 'cat_priv', 'owner-only-room', 'text', '', 13, NULL, 'owner_u', 0, 0, 'write', '2026-12-16T00:00:00Z', '2026-12-16T00:00:00Z');
      INSERT OR REPLACE INTO community_channel_member (id, channel_id, user_id, relation, source, added_at)
      VALUES ('cm_own_owner', 'ch_priv_ownbot', 'owner_u', 'access', 'added', '2026-12-16T00:00:00Z'),
             ('cm_own_bot', 'ch_priv_ownbot', 'bot_stealth', 'access', 'added', '2026-12-16T00:00:00Z');
    `)
    expect((await humanReq("tok-owner", "/api/community/channels/ch_priv_ownbot/members/owner_u", "DELETE")).status).toBe(409)
    const remainingMembers = (sqlite
      .prepare("SELECT user_id AS userId FROM community_channel_member WHERE channel_id = 'ch_priv_ownbot' AND relation = 'access' ORDER BY user_id")
      .all() as Array<{ userId: string }>).map((r) => r.userId)
    expect(remainingMembers).toEqual(["bot_stealth", "owner_u"])
  })

  it("closes #387 Guardrail #3: Group DM messages/entry/item/side-thread masking (-2 D1 queries), POST /users/me/group-dms fail-closed masking, and GET /posters owner vs non-owner parity", async () => {
    const preset = pickMaskedBotStatus("bot_stealth")

    // Seed outsider_u into srv_open (where owner_u has hide_my_bots = 0), so outsider_u and
    // bot_stealth share an unrelated open server while remaining NON-friends in Group DM gdm12345.
    sqlite.exec(`
      INSERT OR REPLACE INTO community_server_member (id, server_id, user_id, role, hide_my_bots, joined_at)
      VALUES ('sm_open_outsider', 'srv_open', 'outsider_u', 'member', 1, '2026-12-16T00:00:00Z');
      INSERT OR REPLACE INTO community_message (id, author_id, content, channel_id, type, seq, created_at)
      VALUES ('msg_gdm_bot_1', 'bot_stealth', 'hello group', 'gdm12345', 'default', 120, '2026-12-16T00:05:00Z');
      INSERT OR REPLACE INTO community_channel (id, server_id, parent_channel_id, parent_message_id, name, type, creator_id, created_at)
      VALUES ('gdm_th_egress', NULL, 'gdm12345', 'msg_gdm_bot_1', 'GDM Side Thread Egress', 'thread', 'outsider_u', '2026-12-16T00:06:00Z');
      INSERT OR REPLACE INTO community_channel_member (id, channel_id, user_id, relation, added_at) VALUES
        ('gth_e1', 'gdm_th_egress', 'outsider_u', 'notify', '2026-12-16T00:06:00Z'),
        ('gth_e2', 'gdm_th_egress', 'bot_stealth', 'notify', '2026-12-16T00:06:00Z');
      INSERT OR REPLACE INTO community_message (id, author_id, content, channel_id, type, seq, created_at)
      VALUES ('msg_gdm_th_bot_1', 'bot_stealth', 'hello group thread', 'gdm_th_egress', 'default', 1, '2026-12-16T00:07:00Z');
    `)

    const assertBotProfileMasked = (
      profiles: Array<Record<string, unknown>>,
      label: string,
      opts?: { compact?: boolean },
    ) => {
      const botProfile = profiles.find((p) => p.id === "bot_stealth")
      expect(botProfile, `${label}: bot_stealth profile present`).toBeDefined()
      expect(botProfile, `${label}: masked human fields`).toMatchObject({
        id: "bot_stealth",
        kind: "human",
        ...(opts?.compact ? {} : { aboutMe: "" }),
        avatar: "/api/community/users/bot_stealth/avatar?v=3",
        statusEmoji: preset.statusEmoji,
        statusText: preset.statusText,
      })
      if (opts?.compact) {
        expect("aboutMe" in botProfile!, `${label}: compact omits aboutMe`).toBe(false)
        expect("bannerColor" in botProfile!, `${label}: compact omits bannerColor`).toBe(false)
      }
      expect(botProfile?.ownerUserId, `${label}: no ownerUserId`).toBeUndefined()
      expect(botProfile?.botRuntime, `${label}: no botRuntime`).toBeUndefined()
    }

    // 1a. GET /channels/gdm12345/messages masks non-friend bot even with shared open server AND executes 0 server-member lookups!
    d1Wrap.sqlLog.length = 0
    const gdmMsgsBody = await expectJson<{ profiles: Array<Record<string, unknown>> }>(
      await humanReq("tok-outsider", "/api/community/channels/gdm12345/messages"),
    )
    assertBotProfileMasked(gdmMsgsBody.profiles, "GET /channels/gdm12345/messages")
    const serverMemberVisibilityQueriesOnGdm = d1Wrap.sqlLog.filter(
      (s) => s.includes('from "community_server_member"') || s.includes("FROM community_server_member"),
    )
    expect(serverMemberVisibilityQueriesOnGdm).toHaveLength(0)

    // 1b..1d. Group DM entry, message item, and side-thread history & entry all mask non-friend bot!
    for (const [path, label] of [
      ["/api/community/channels/gdm12345/messages?entry=1", "GET /channels/gdm12345/messages?entry=1"],
      ["/api/community/messages/msg_gdm_bot_1", "GET /messages/msg_gdm_bot_1"],
      ["/api/community/channels/gdm_th_egress/messages", "GET /channels/gdm_th_egress/messages"],
      ["/api/community/channels/gdm_th_egress/messages?entry=1", "GET /channels/gdm_th_egress/messages?entry=1"],
    ] as const) {
      const body = await expectJson<{ profiles: Array<Record<string, unknown>> }>(await humanReq("tok-outsider", path))
      assertBotProfileMasked(body.profiles, label)
    }

    // 2. POST /users/me/group-dms + projectGroupDmConversation fail-closed masking for non-friends!
    sqlite.exec(`
      INSERT OR REPLACE INTO community_friendship (id, requester_id, addressee_id, status, created_at, updated_at)
      VALUES ('fr_owner_outsider', 'owner_u', 'outsider_u', 'accepted', '2026-12-16T00:00:00Z', '2026-12-16T00:00:00Z');
    `)
    const createdGroupBody = await expectJson<{
      conversation: { id: string; memberPreviews: Array<Record<string, unknown>> }
    }>(
      await humanReq("tok-owner", "/api/community/users/me/group-dms", "POST", {
        memberIds: ["outsider_u", "bot_stealth"],
        name: "Stealth Group",
      }),
      201,
    )
    // Owner sees own bot in creation response.
    expect(
      createdGroupBody.conversation.memberPreviews.find((p) => p.id === "bot_stealth"),
    ).toMatchObject({ id: "bot_stealth", kind: "bot", ownedByViewer: true })

    // Direct gateway projection for non-friend outsider_u MUST mask bot_stealth (never fail-open!).
    const gdmDb = createDb(env.DB)
    const createdRowForOutsider = (await queries.communityGroupDm.listGroupDMs(gdmDb, "outsider_u")).find(
      (g) => g.id === createdGroupBody.conversation.id,
    )
    expect(createdRowForOutsider).toBeDefined()
    const projectedForOutsider = await createActorEgress(gdmDb, "outsider_u").projectGroupDmConversation(
      createdRowForOutsider!,
    )
    assertBotProfileMasked(
      projectedForOutsider.memberPreviews as unknown as Array<Record<string, unknown>>,
      "projectGroupDmConversation(outsider_u)",
      { compact: true },
    )

    // 3. GET /channels/:id/posters: hidden bot masks as "human" for non-owners, reveals as "bot" for owner,
    //    and non-hidden bot reveals as "bot" for everyone!
    sqlite.exec(`
      INSERT OR REPLACE INTO community_channel (id, server_id, name, type, topic, position, creator_id, message_count, archived, bot_default_permission, created_at)
      VALUES ('ch_open', 'srv_open', 'open-general', 'text', '', 1, 'admin_u', 0, 0, 'write', '2026-12-16T00:00:00Z');
      INSERT OR REPLACE INTO community_channel_member (id, channel_id, user_id, relation, added_by, added_at)
      VALUES ('cp_stealth_pub', 'ch_pub', 'bot_stealth', 'poster', 'admin_u', '2026-12-16T00:00:00Z'),
             ('cp_stealth_open', 'ch_open', 'bot_stealth', 'poster', 'owner_u', '2026-12-16T00:00:00Z');
    `)
    for (const [tok, ch, expectedKind] of [
      ["tok-admin", "ch_pub", "human"],
      ["tok-owner", "ch_pub", "bot"],
      ["tok-outsider", "ch_open", "bot"],
    ] as const) {
      const body = await expectJson<{ posters: Array<{ userId: string; kind: string }> }>(
        await humanReq(tok, `/api/community/channels/${ch}/posters`),
      )
      expect(body.posters.find((p) => p.userId === "bot_stealth")?.kind).toBe(expectedKind)
    }
  })

  it("closes R1 review P1s: Group DM GET /pins masking (0 server-member queries), hydrateBrowserMessage DM/work_thread scopes, and projectChannelMemberProfiles server ordering", async () => {
    const preset = pickMaskedBotStatus("bot_stealth")
    const db = createDb(env.DB)

    // P1-1: Group DM GET /channels/:id/pins masks non-friend bot even with shared open server AND executes 0 server-member queries!
    sqlite.exec(`
      INSERT OR REPLACE INTO community_server_member (id, server_id, user_id, role, hide_my_bots, joined_at)
      VALUES ('sm_open_outsider_r2', 'srv_open', 'outsider_u', 'member', 1, '2026-12-16T00:00:00Z');
      INSERT OR REPLACE INTO community_message (id, author_id, content, channel_id, type, seq, created_at)
      VALUES ('msg_gdm_pin_bot', 'bot_stealth', 'pinned group bot msg', 'gdm12345', 'default', 130, '2026-12-16T00:08:00Z');
      INSERT OR REPLACE INTO community_pin (id, channel_id, message_id, pinned_by, created_at)
      VALUES ('pin_gdm_bot', 'gdm12345', 'msg_gdm_pin_bot', 'outsider_u', '2026-12-16T00:08:05Z');
    `)
    d1Wrap.sqlLog.length = 0
    const gdmPinsBody = await expectJson<{ resources?: { profiles?: Array<Record<string, unknown>> } }>(
      await humanReq("tok-outsider", "/api/community/channels/gdm12345/pins"),
    )
    const gdmPinBot = (gdmPinsBody.resources?.profiles ?? []).find((p) => p.id === "bot_stealth")
    expect(gdmPinBot).toBeDefined()
    expect(gdmPinBot).toMatchObject({
      id: "bot_stealth",
      kind: "human",
      aboutMe: "",
      statusEmoji: preset.statusEmoji,
      statusText: preset.statusText,
    })
    expect(gdmPinBot?.ownerUserId).toBeUndefined()
    const pinServerMemberQueries = d1Wrap.sqlLog.filter(
      (s) => s.includes('from "community_server_member"') || s.includes("FROM community_server_member"),
    )
    expect(pinServerMemberQueries).toHaveLength(0)

    // P1-2 + Claudette Addendum 1: hydrateBrowserMessage across 1:1 DM & work_thread topologies!
    sqlite.exec(`
      INSERT OR REPLACE INTO user (id, name, discriminator, email, "emailVerified", image, "avatarVersion", "isBot", "ownerUserId", "createdAt", "updatedAt")
      VALUES ('bot_stealth_2', 'StealthBotTwo', '6012', 'bot2@alook.test', 1, 'avatars/bot2.png', 1, 1, 'owner_u', '2026-12-16T00:00:00Z', '2026-12-16T00:00:00Z');
      INSERT OR REPLACE INTO community_user_profile (user_id, about_me, status_emoji, status_text)
      VALUES ('bot_stealth_2', 'Second secret bio', '🤖', 'Running bot 2');

      -- 1:1 DM between non-friend outsider_u and bot_stealth
      INSERT OR REPLACE INTO community_channel (id, server_id, name, type, creator_id, created_at)
      VALUES ('dm_outsider_stealth', NULL, '', 'dm', 'outsider_u', '2026-12-16T00:00:00Z');
      INSERT OR REPLACE INTO community_channel_member (id, channel_id, user_id, relation, added_at) VALUES
        ('dm_os_1', 'dm_outsider_stealth', 'outsider_u', 'access', '2026-12-16T00:00:00Z'),
        ('dm_os_2', 'dm_outsider_stealth', 'bot_stealth', 'access', '2026-12-16T00:00:00Z');
      INSERT OR REPLACE INTO community_message (id, author_id, content, channel_id, type, seq, created_at) VALUES
        ('msg_dm_os_bot', 'bot_stealth', 'bot dm hello', 'dm_outsider_stealth', 'default', 1, '2026-12-16T00:01:00Z'),
        ('msg_dm_os_reply', 'outsider_u', 'replying to hidden bot', 'dm_outsider_stealth', 'default', 2, '2026-12-16T00:02:00Z');
      UPDATE community_message SET reply_to_id = 'msg_dm_os_bot' WHERE id = 'msg_dm_os_reply';

      -- 1:1 DM between two humans (owner_u <-> outsider_u) where outsider_u replies to a message referencing bot_stealth
      INSERT OR REPLACE INTO community_channel (id, server_id, name, type, creator_id, created_at)
      VALUES ('dm_owner_outsider', NULL, '', 'dm', 'owner_u', '2026-12-16T00:00:00Z');
      INSERT OR REPLACE INTO community_channel_member (id, channel_id, user_id, relation, added_at) VALUES
        ('dm_oo_1', 'dm_owner_outsider', 'owner_u', 'access', '2026-12-16T00:00:00Z'),
        ('dm_oo_2', 'dm_owner_outsider', 'outsider_u', 'access', '2026-12-16T00:00:00Z');
      INSERT OR REPLACE INTO community_message (id, author_id, content, channel_id, type, seq, created_at) VALUES
        ('msg_dm_hh_ref', 'bot_stealth', 'prior bot event', 'dm_owner_outsider', 'default', 1, '2026-12-16T00:02:00Z'),
        ('msg_dm_hh_mention', 'outsider_u', 'replying in human-human dm', 'dm_owner_outsider', 'default', 2, '2026-12-16T00:03:00Z');
      UPDATE community_message SET reply_to_id = 'msg_dm_hh_ref' WHERE id = 'msg_dm_hh_mention';

      -- 1:1 DM between owner_u and own bot_stealth
      INSERT OR REPLACE INTO community_channel (id, server_id, name, type, creator_id, created_at)
      VALUES ('dm_owner_stealth', NULL, '', 'dm', 'owner_u', '2026-12-16T00:00:00Z');
      INSERT OR REPLACE INTO community_channel_member (id, channel_id, user_id, relation, added_at) VALUES
        ('dm_ow_1', 'dm_owner_stealth', 'owner_u', 'access', '2026-12-16T00:00:00Z'),
        ('dm_ow_2', 'dm_owner_stealth', 'bot_stealth', 'access', '2026-12-16T00:00:00Z');
      INSERT OR REPLACE INTO community_message (id, author_id, content, channel_id, type, seq, created_at) VALUES
        ('msg_dm_ow_bot', 'bot_stealth', 'owner bot hello', 'dm_owner_stealth', 'default', 1, '2026-12-16T00:01:00Z'),
        ('msg_dm_ow_reply', 'owner_u', 'replying to my own bot', 'dm_owner_stealth', 'default', 2, '2026-12-16T00:02:00Z');
      UPDATE community_message SET reply_to_id = 'msg_dm_ow_bot' WHERE id = 'msg_dm_ow_reply';

      -- Owner workbench thread where owner_u replies to bot_stealth_2 while bot_stealth is also a member
      INSERT OR REPLACE INTO community_channel (id, server_id, name, type, creator_id, created_at)
      VALUES ('wt_owner_bots', NULL, 'Work Thread', 'work_thread', 'owner_u', '2026-12-16T00:00:00Z');
      INSERT OR REPLACE INTO community_channel_member (id, channel_id, user_id, relation, added_at) VALUES
        ('wt_m2', 'wt_owner_bots', 'bot_stealth', 'access', '2026-12-16T00:00:00Z'),
        ('wt_m1', 'wt_owner_bots', 'owner_u', 'access', '2026-12-16T00:00:00Z'),
        ('wt_m3', 'wt_owner_bots', 'bot_stealth_2', 'access', '2026-12-16T00:00:00Z');
      INSERT OR REPLACE INTO community_message (id, author_id, content, channel_id, type, seq, created_at) VALUES
        ('msg_wt_bot2', 'bot_stealth_2', 'bot2 work update', 'wt_owner_bots', 'default', 1, '2026-12-16T00:01:00Z'),
        ('msg_wt_owner_reply', 'owner_u', 'checking bot2 work', 'wt_owner_bots', 'default', 2, '2026-12-16T00:02:00Z');
      UPDATE community_message SET reply_to_id = 'msg_wt_bot2' WHERE id = 'msg_wt_owner_reply';
    `)

    type CommittedCore = Awaited<ReturnType<typeof loadCommittedMessageCore>>
    const hydrateProfile = async (
      messageId: string,
      targetId: string,
      overrideCore?: (core: CommittedCore) => CommittedCore,
    ) => {
      const base = await loadCommittedMessageCore(db, messageId, { joinedParticipantUserIds: [] })
      const hydrated = await hydrateBrowserMessage(db, overrideCore ? overrideCore(base) : base, BUSINESS_SCHEMA_VERSION)
      return hydrated.messageEvent.profiles.find((p) => p.id === targetId)
    }

    // 2a. Non-friend human replies to hidden bot in 1:1 DM -> bot_stealth MUST be masked!
    // 2b. Bot sends message in 1:1 DM with NO distinct peer in contentUserIds -> fails closed (masked)!
    // 2c. Human B (non-friend) mentions Human A's hidden bot in A<->B 1:1 DM -> shared frame MUST mask bot_stealth!
    // 2e. Non-server non-DM broadcast scope always fails closed (masks hidden bots as kind: "human")
    const maskedCases: Array<readonly [string, string, ((c: CommittedCore) => CommittedCore)?]> = [
      ["msg_dm_os_reply", "bot_stealth"],
      ["msg_dm_os_bot", "bot_stealth", (c) => ({ ...c, contentUserIds: ["bot_stealth"] })],
      ["msg_dm_hh_mention", "bot_stealth"],
      ["msg_wt_owner_reply", "bot_stealth_2"],
    ]
    for (const [msgId, botId, overrideCore] of maskedCases) {
      const profile = await hydrateProfile(msgId, botId, overrideCore)
      expect(profile).toMatchObject({ id: botId, kind: "human", aboutMe: "" })
      expect(profile?.ownerUserId).toBeUndefined()
    }

    // 2d. Owner replies to own bot in owner<->ownBot 1:1 DM -> own bot stays revealed!
    expect(await hydrateProfile("msg_dm_ow_reply", "bot_stealth")).toMatchObject({
      id: "bot_stealth",
      kind: "bot",
      ownerUserId: "owner_u",
    })

    // Claudette Addendum 2: projectChannelMemberProfiles on a server channel MUST branch on scope.kind === "server" FIRST
    // and fail closed when serverMember is hidden OR missing, even if row.isBot === true!
    const serverProjected = await createActorEgress(db, "stranger_u").projectChannelMemberProfiles({
      channel: { serverId: "srv_hidden", type: "text" },
      users: [
        { id: "bot_stealth", name: "StealthBot", discriminator: "6011", image: "avatars/bot.png", avatarVersion: 3, isBot: true, ownerUserId: "owner_u" },
        { id: "bot_missing_sm", name: "GhostBot", discriminator: "6013", image: "avatars/ghost.png", avatarVersion: 1, isBot: true, ownerUserId: "owner_u" },
        { id: "bot_open_sm", name: "OpenBot", discriminator: "6014", image: "avatars/open.png", avatarVersion: 1, isBot: true, ownerUserId: "owner_u" },
      ],
      memberByUser: new Map([
        ["bot_stealth", { userIsBot: true, userOwnerUserId: "owner_u", ownerHideMyBots: true, statusEmoji: "🤖", statusText: "Secret" }],
        ["bot_open_sm", { userIsBot: true, userOwnerUserId: "owner_u", ownerHideMyBots: false, statusEmoji: "⚡", statusText: "Open" }],
      ]),
      userProfileByUser: new Map(),
    })
    expect(serverProjected.find((p) => p.id === "bot_stealth")).toMatchObject({ id: "bot_stealth", kind: "human" })
    expect(serverProjected.find((p) => p.id === "bot_stealth")?.ownerUserId).toBeUndefined()
    expect(serverProjected.find((p) => p.id === "bot_missing_sm")).toMatchObject({ id: "bot_missing_sm", kind: "human" })
    expect(serverProjected.find((p) => p.id === "bot_missing_sm")?.ownerUserId).toBeUndefined()
    expect(serverProjected.find((p) => p.id === "bot_open_sm")).toMatchObject({ id: "bot_open_sm", kind: "bot" })
  })

  it("skips hidden-bot cascade eviction and membership WS events on private-channel removal", async () => {
    const wsPayloads = getWsPayloads()
    sqlite.exec(`
      INSERT OR REPLACE INTO community_channel (
        id, server_id, category_id, name, type, topic, position,
        parent_channel_id, creator_id, message_count, archived,
        bot_default_permission, last_message_at, created_at
      ) VALUES (
        'ch_priv_nocasc', 'srv_hidden', 'cat_priv', 'no-cascade-room', 'text', '', 11,
        NULL, 'admin_u', 0, 0, 'write', '2026-12-20T00:00:00Z', '2026-12-20T00:00:00Z'
      );
      INSERT OR REPLACE INTO community_channel_member (id, channel_id, user_id, relation, source, added_at) VALUES
        ('cm_nc_admin', 'ch_priv_nocasc', 'admin_u', 'access', 'added', '2026-12-20T00:00:00Z'),
        ('cm_nc_owner', 'ch_priv_nocasc', 'owner_u', 'access', 'added', '2026-12-20T00:00:00Z'),
        ('cm_nc_bot', 'ch_priv_nocasc', 'bot_stealth', 'access', 'added', '2026-12-20T00:00:00Z');
    `)
    wsPayloads.length = 0

    expect((await humanReq("tok-admin", "/api/community/channels/ch_priv_nocasc/members/owner_u", "DELETE")).status).toBe(204)

    const botRow = sqlite
      .prepare(
        "SELECT id FROM community_channel_member WHERE channel_id = 'ch_priv_nocasc' AND user_id = 'bot_stealth' AND relation = 'access'",
      )
      .get()
    expect(botRow).toBeTruthy()
    type MembershipMsg = { type?: string; userId?: string }
    const membershipEvents = wsPayloads
      .map((p) => (typeof p.body === "string" ? JSON.parse(p.body) : p.body) as {
        payload?: MembershipMsg
        message?: MembershipMsg
      } & MembershipMsg)
      .map((b) => b.payload ?? b.message ?? b)
      .filter((e) => e?.type === WS_EVENTS.CHANNEL_MEMBERSHIP_CHANGE)
    expect(membershipEvents.some((e) => e.userId === "owner_u")).toBe(true)
    expect(membershipEvents.some((e) => e.userId === "bot_stealth")).toBe(false)
  })

  it("masks orphan bots on identity/error surfaces while failing closed on permission SQL twins", async () => {
    const db = createDb(env.DB)
    const wsPayloads = getWsPayloads()
    const orphanPreset = pickMaskedBotStatus("bot_orphan")

    // owner_orphan_u is NOT a member of srv_open, so bot_orphan has no ownerMember row there.
    sqlite.exec(`
      INSERT OR REPLACE INTO user (
        id, name, email, "emailVerified", "avatarVersion", "createdAt", "updatedAt", discriminator, "isBot", "ownerUserId"
      ) VALUES
        ('owner_orphan_u', 'OrphanOwner', 'orphan-owner@hmb.test', 1, 0, '${oldIso}', '${oldIso}', '1099', 0, NULL),
        ('bot_orphan', 'OrphanBot', 'bot-orphan@bots.alook.local', 1, 0, '${oldIso}', '${oldIso}', '6099', 1, 'owner_orphan_u');
      INSERT OR REPLACE INTO community_user_profile (user_id, about_me, status_emoji, status_text)
      VALUES ('bot_orphan', 'Orphan secret bio', '🤖', 'Running orphan');
      INSERT OR REPLACE INTO community_machine (
        id, user_id, display_name, hostname, platform, arch, status, last_seen_at, created_at, updated_at
      ) VALUES
        ('m-orphan', 'owner_orphan_u', 'OrphanMac', 'orphan.local', 'darwin', 'arm64', 'online', '${nowIso}', '${oldIso}', '${nowIso}');
      INSERT OR REPLACE INTO community_bot_binding (user_id, machine_id, runtime, is_active, created_at)
      VALUES ('bot_orphan', 'm-orphan', 'claude-code', 1, '${oldIso}');
      INSERT OR REPLACE INTO community_server_member (id, server_id, user_id, role, hide_my_bots, joined_at)
      VALUES ('sm_open_orphan', 'srv_open', 'bot_orphan', 'member', 1, '${oldIso}');
      INSERT OR REPLACE INTO community_channel (
        id, server_id, name, type, topic, position, creator_id, message_count, archived,
        bot_default_permission, last_message_at, created_at
      ) VALUES
        ('ch_open_none', 'srv_open', 'open-no-bots', 'text', '', 20, 'admin_u', 0, 0, 'none', '${nowIso}', '${oldIso}'),
        ('ch_open_read', 'srv_open', 'open-read-bots', 'text', '', 21, 'admin_u', 0, 0, 'read', '${nowIso}', '${oldIso}');
    `)
    try {
      const issuedOrphan = await queries.communityMachine.mintAgentRunnerKey(db, {
        userId: "owner_orphan_u",
        machineId: "m-orphan",
        agentId: "bot_orphan",
      })
      const postAsOrphan = (channel: string, text: string) =>
        botReq("/api/community/channels/resolve/messages", "POST", { channel, content: { text }, seenUpToSeq: 0 }, issuedOrphan.runnerKey)

      // 1. Identity & error surfaces mask orphan bot as human (user-profile, members, promote error).
      for (const tok of ["tok-admin", "tok-stranger"]) {
        expect(
          await expectJson(await humanReq(tok, "/api/community/users/bot_orphan/profile?serverId=srv_open")),
        ).toMatchObject({
          id: "bot_orphan",
          kind: "human",
          aboutMe: "",
          statusEmoji: orphanPreset.statusEmoji,
          statusText: orphanPreset.statusText,
        })
      }
      const membersJson = await expectJson<{ members: Array<Record<string, unknown>> }>(
        await humanReq("tok-admin", "/api/community/servers/srv_open/members"),
      )
      const orphanRow = membersJson.members.find((m) => m.userId === "bot_orphan")
      expect(orphanRow?.isBot).toBeUndefined()
      expect(orphanRow?.statusEmoji).toBe(orphanPreset.statusEmoji)

      const promoteRes = await humanReq("tok-admin", "/api/community/servers/srv_open/members/sm_open_orphan", "PATCH", { role: "admin" })
      expect(promoteRes.status).toBe(400)
      const promoteText = await promoteRes.text()
      expect(promoteText).toContain("cannot promote this member to admin")
      expect(promoteText.toLowerCase()).not.toContain("bot")

      // 2. Permission & SQL readability twins fail closed (effectiveIsBot = true, zero bypass).
      expect(await queries.communityChannel.filterChannelReadableUserIds(db, "ch_open_none", ["admin_u", "bot_orphan"]))
        .toEqual(["admin_u"])
      expect((await botReq("/api/community/channels/ch_open_none/messages", "GET", undefined, issuedOrphan.runnerKey)).status).toBe(404)
      expect((await postAsOrphan("/OpenSrv#5621/open-no-bots", "orphan none write attempt")).status).toBe(404)
      expect((await postAsOrphan("/OpenSrv#5621/open-read-bots", "orphan write bypass attempt")).status).toBe(403)

      const readableMemberIds = await queries.communityChannel.listReadableServerChannelMemberUserIds(
        db,
        "srv_open",
        "ch_open_none",
        "none",
      )
      expect(readableMemberIds).toContain("admin_u")
      expect(readableMemberIds).not.toContain("bot_orphan")

      const nonePerms = await expectJson<{ noAccessUserIds: string[] }>(
        await humanReq("tok-admin", "/api/community/channels/ch_open_none/permissions"),
      )
      expect(nonePerms.noAccessUserIds).not.toContain("bot_orphan")
      const readPerms = await expectJson<{ readOnlyUserIds: string[] }>(
        await humanReq("tok-admin", "/api/community/channels/ch_open_read/permissions"),
      )
      expect(readPerms.readOnlyUserIds).not.toContain("bot_orphan")

      expect(
        (await humanReq("tok-admin", "/api/community/channels/ch_open_none/permissions/bot_orphan", "PUT", { permission: "read" })).status,
      ).toBe(200)
      sqlite.exec(`
        INSERT OR REPLACE INTO community_message (id, channel_id, author_id, content, seq, created_at)
        VALUES ('m_orph_none', 'ch_open_none', 'admin_u', 'hello', 1, '${nowIso}');
        INSERT OR REPLACE INTO community_bot_channel_follow (bot_id, channel_id, server_id, created_at, updated_at)
        VALUES ('bot_orphan', 'ch_open_none', 'srv_open', '${nowIso}', '${nowIso}');
        INSERT OR REPLACE INTO community_message_mark (
          id, user_id, channel_id, message_id, note, created_at, updated_at
        ) VALUES ('mk_orph_none', 'bot_orphan', 'ch_open_none', 'm_orph_none', 'tracking', '${nowIso}', '${nowIso}');
      `)
      wsPayloads.length = 0
      const delPermJson = await expectJson(
        await humanReq("tok-admin", "/api/community/channels/ch_open_none/permissions/bot_orphan", "DELETE"),
      )
      expect(delPermJson).toMatchObject({
        ok: true,
        channelId: "ch_open_none",
        userId: "bot_orphan",
        permission: null,
        resultingPermission: "write",
      })
      const permEvents = wsPayloads
        .map((p) => (typeof p.body === "string" ? JSON.parse(p.body) : p.body) as Record<string, unknown>)
        .map((b) => (b.payload ?? b.message ?? b) as Record<string, unknown>)
        .filter((e) => e?.type === WS_EVENTS.CHANNEL_PERMISSION_CHANGE)
      expect(permEvents).toContainEqual(
        expect.objectContaining({ channelId: "ch_open_none", userId: "bot_orphan", permission: null }),
      )
      expect(permEvents).not.toContainEqual(
        expect.objectContaining({ channelId: "ch_open_none", userId: "bot_orphan", permission: "none" }),
      )
      // Actual enforcement & state cleanup still fail closed for the orphan bot.
      const orphanReadRes = await botReq(
        "/api/community/channels/ch_open_none/messages",
        "GET",
        undefined,
        issuedOrphan.runnerKey,
      )
      expect(orphanReadRes.status).toBe(404)
      const orphanFollows = sqlite
        .prepare(
          "SELECT bot_id FROM community_bot_channel_follow WHERE channel_id = 'ch_open_none' AND bot_id = 'bot_orphan'",
        )
        .all()
      const orphanMarks = sqlite
        .prepare(
          "SELECT user_id FROM community_message_mark WHERE channel_id = 'ch_open_none' AND user_id = 'bot_orphan'",
        )
        .all()
      expect(orphanFollows).toEqual([])
      expect(orphanMarks).toEqual([])
    } finally {
      sqlite.exec(`
        DELETE FROM community_message_mark WHERE id = 'mk_orph_none';
        DELETE FROM community_bot_channel_follow WHERE channel_id = 'ch_open_none' AND bot_id = 'bot_orphan';
        DELETE FROM community_message WHERE id = 'm_orph_none';
        DELETE FROM community_channel_member WHERE channel_id IN ('ch_open_none', 'ch_open_read');
        DELETE FROM community_channel WHERE id IN ('ch_open_none', 'ch_open_read');
        DELETE FROM community_server_member WHERE id = 'sm_open_orphan';
        DELETE FROM community_bot_binding WHERE user_id = 'bot_orphan';
        DELETE FROM community_machine WHERE id = 'm-orphan';
        DELETE FROM community_user_profile WHERE user_id = 'bot_orphan';
        DELETE FROM user WHERE id IN ('bot_orphan', 'owner_orphan_u');
      `)
    }
  })

  it("PR 2 per-bot server preferences: independent PATCH /bots/:botId, mixed-server masking, selective WS fanout, overwrite sugar, and authz guards", async () => {
    const wsPayloads = getWsPayloads()
    sqlite.exec(`
      DELETE FROM community_server_ban WHERE server_id = 'srv_hidden' AND user_id = 'bot_ban_target';
      INSERT OR REPLACE INTO community_server_member (id, server_id, user_id, role, hide_my_bots, allow_bot_in_private_without_owner, joined_at)
      VALUES ('sm_sib_pr2', 'srv_hidden', 'bot_ban_target', 'member', 1, 0, '${oldIso}');
    `)
    try {
      // Ensure baseline: srv_hidden defaults to hidden for owner_u and both owned bots.
      expect((await setHideMyBots(true)).status).toBe(200)

      // 1. GET single & batch preferences return botPreferences for both owned bots.
      const single = await expectJson<{
        hideMyBots: boolean
        botPreferences: Array<{
          botId: string
          hideMyBots: boolean
          allowBotInPrivateWithoutOwner: boolean
        }>
      }>(await humanReq("tok-owner", "/api/community/servers/srv_hidden/my-preferences"))
      expect(single.hideMyBots).toBe(true)
      expect(single.botPreferences.map((b) => b.botId).sort()).toEqual([
        "bot_ban_target",
        "bot_stealth",
      ])
      expect(single.botPreferences.every((b) => b.hideMyBots && !b.allowBotInPrivateWithoutOwner)).toBe(true)

      const batch = await expectJson<{
        preferences: Array<{ serverId: string; botPreferences: Array<{ botId: string }> }>
      }>(await humanReq("tok-owner", "/api/community/servers/my-preferences"))
      const hiddenEntry = batch.preferences.find((p) => p.serverId === "srv_hidden")
      expect(hiddenEntry?.botPreferences.map((b) => b.botId).sort()).toEqual([
        "bot_ban_target",
        "bot_stealth",
      ])

      // 2. Per-bot PATCH (unified endpoint with botId) reveals bot_stealth ONLY while bot_ban_target and owner default stay hidden.
      wsPayloads.length = 0
      const botPatch = await expectJson<{
        serverId: string
        hideMyBots: boolean
        allowBotInPrivateWithoutOwner: boolean
        botPreferences: Array<{
          botId: string
          hideMyBots: boolean
          allowBotInPrivateWithoutOwner: boolean
        }>
      }>(
        await humanReq(
          "tok-owner",
          "/api/community/servers/srv_hidden/my-preferences",
          "PATCH",
          { botId: "bot_stealth", hideMyBots: false, allowBotInPrivateWithoutOwner: true },
        ),
      )
      expect(botPatch).toMatchObject({
        serverId: "srv_hidden",
        hideMyBots: true,
        allowBotInPrivateWithoutOwner: false,
      })
      expect(botPatch.botPreferences.find((b) => b.botId === "bot_stealth")).toEqual({
        botId: "bot_stealth",
        hideMyBots: false,
        allowBotInPrivateWithoutOwner: true,
        botAccessMode: "read_write",
      })
      expect(botPatch.botPreferences.find((b) => b.botId === "bot_ban_target")).toEqual({
        botId: "bot_ban_target",
        hideMyBots: true,
        allowBotInPrivateWithoutOwner: false,
        botAccessMode: "read_write",
      })

      // WS fanout only fires for bot_stealth (never for sibling bot_ban_target).
      const profileUpdateIds = wsPayloads
        .map((p) => (typeof p.body === "string" ? JSON.parse(p.body) : p.body) as Record<string, unknown>)
        .map((b) => (b.payload ?? b.message ?? b) as Record<string, unknown>)
        .filter((e) => e?.type === WS_EVENTS.PROFILE_UPDATE)
        .map((e) => e.userId)
      expect(profileUpdateIds).toContain("bot_stealth")
      expect(profileUpdateIds).not.toContain("bot_ban_target")

      // Non-owner members list & profile API in srv_hidden reveal bot_stealth as bot while masking bot_ban_target as human!
      const membersBody = await expectJson<{
        members: Array<{ userId: string }>
        resources?: { profiles?: Array<{ id: string; kind: string }> }
      }>(await humanReq("tok-stranger", "/api/community/servers/srv_hidden/members"))
      expect(membersBody.members.some((m) => m.userId === "bot_stealth")).toBe(true)
      expect(membersBody.members.some((m) => m.userId === "bot_ban_target")).toBe(true)
      if (membersBody.resources?.profiles) {
        expect(membersBody.resources.profiles.find((p) => p.id === "bot_stealth")?.kind).toBe("bot")
        expect(membersBody.resources.profiles.find((p) => p.id === "bot_ban_target")?.kind).toBe("human")
      }
      const stealthProfile = await expectJson<{ kind: string }>(
        await humanReq("tok-stranger", "/api/community/users/bot_stealth/profile?serverId=srv_hidden"),
      )
      const siblingProfile = await expectJson<{ kind: string }>(
        await humanReq("tok-stranger", "/api/community/users/bot_ban_target/profile?serverId=srv_hidden"),
      )
      expect(stealthProfile.kind).toBe("bot")
      expect(siblingProfile.kind).toBe("human")

      // No-op per-bot PATCH emits 0 WS fanout frames.
      wsPayloads.length = 0
      expect(
        (
          await humanReq(
            "tok-owner",
            "/api/community/servers/srv_hidden/my-preferences",
            "PATCH",
            { botId: "bot_stealth", hideMyBots: false },
          )
        ).status,
      ).toBe(200)
      expect(wsPayloads).toHaveLength(0)

      // 3. Server-level overwrite sugar flips bot_stealth back to hidden even when owner default was already true!
      wsPayloads.length = 0
      const overwrite = await expectJson<{
        hideMyBots: boolean
        botPreferences: Array<{ botId: string; hideMyBots: boolean }>
      }>(await setHideMyBots(true))
      expect(overwrite.hideMyBots).toBe(true)
      expect(overwrite.botPreferences.every((b) => b.hideMyBots)).toBe(true)
      const overwriteProfileIds = wsPayloads
        .map((p) => (typeof p.body === "string" ? JSON.parse(p.body) : p.body) as Record<string, unknown>)
        .map((b) => (b.payload ?? b.message ?? b) as Record<string, unknown>)
        .filter((e) => e?.type === WS_EVENTS.PROFILE_UPDATE)
        .map((e) => e.userId)
      expect(overwriteProfileIds).toContain("bot_stealth")
      expect(overwriteProfileIds).not.toContain("bot_ban_target")

      // 4. Negative authz, non-human token, & validation guards on per-bot PATCH.
      expect(
        (
          await humanReq(
            "tok-outsider",
            "/api/community/servers/srv_hidden/my-preferences",
            "PATCH",
            { botId: "bot_stealth", hideMyBots: false },
          )
        ).status,
      ).toBe(403)
      expect(
        (
          await humanReq(
            "tok-friend",
            "/api/community/servers/srv_hidden/my-preferences",
            "PATCH",
            { botId: "bot_stealth", hideMyBots: false },
          )
        ).status,
      ).toBe(404)
      expect(
        (
          await humanReq(
            "tok-owner",
            "/api/community/servers/srv_open/my-preferences",
            "PATCH",
            { botId: "bot_ban_target", hideMyBots: false },
          )
        ).status,
      ).toBe(404)
      expect(
        (
          await humanReq(
            "tok-owner",
            "/api/community/servers/srv_hidden/my-preferences",
            "PATCH",
            { botId: "bot_stealth" },
          )
        ).status,
      ).toBe(400)
      expect(
        (
          await humanReq(
            "tok-owner",
            "/api/community/servers/srv_hidden/my-preferences",
            "PATCH",
            { botId: "bot_stealth", hideMyBots: "yes" },
          )
        ).status,
      ).toBe(400)
      // Reject delegated X-Alook-Bot-Id, bot runner key (al_*), machine key (cmk_*), and aac_* SDK token on per-bot PATCH.
      const contractHeader = { [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION) }
      expect(
        (
          await callApi("/api/community/servers/srv_hidden/my-preferences", {
            method: "PATCH",
            headers: {
              ...contractHeader,
              Cookie: "better-auth.session_token=tok-owner",
              "X-Alook-Bot-Id": "bot_stealth",
              "Content-Type": "application/json",
            },
            body: JSON.stringify({ botId: "bot_stealth", hideMyBots: false }),
          })
        ).status,
      ).toBe(403)
      for (const [bearer, expected] of [
        [botRunnerKey, [401, 403]],
        ["cmk_fake_machine_token", [401, 403]],
        [`aac_${"a".repeat(64)}`, [401, 403]],
      ] as const) {
        const tokenRes = await callApi(
          "/api/community/servers/srv_hidden/my-preferences",
          {
            method: "PATCH",
            headers: {
              ...contractHeader,
              Authorization: `Bearer ${bearer}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({ botId: "bot_stealth", hideMyBots: false }),
          },
        )
        expect(expected).toContain(tokenRes.status)
      }

      // 5. P0-1 Ban/Kick unmasking oracle + mixed messages + presence + cross-server + private cascade:
      // Set server default hide=false, then hide bot_ban_target ONLY (hide=true).
      expect((await setHideMyBots(false)).status).toBe(200)
      expect(
        (
          await humanReq(
            "tok-owner",
            "/api/community/servers/srv_hidden/my-preferences",
            "PATCH",
            { botId: "bot_ban_target", hideMyBots: true, allowBotInPrivateWithoutOwner: false },
          )
        ).status,
      ).toBe(200)

      // Mixed-server messages & presence: bot_stealth visible, bot_ban_target masked!
      sqlite.exec(`
        INSERT INTO community_message (id, author_id, content, channel_id, type, seq, created_at) VALUES
          ('msg_pr2_vis', 'bot_stealth', 'visible bot msg', 'ch_pub', 'default', 901, '${oldIso}'),
          ('msg_pr2_hid', 'bot_ban_target', 'hidden bot msg', 'ch_pub', 'default', 902, '${oldIso}');
      `)
      const mixedMsgs = await expectJson<{
        profiles: Array<{ id: string; kind: string }>
      }>(await humanReq("tok-stranger", "/api/community/channels/ch_pub/messages?limit=10"))
      expect(mixedMsgs.profiles.find((p) => p.id === "bot_stealth")?.kind).toBe("bot")
      expect(mixedMsgs.profiles.find((p) => p.id === "bot_ban_target")?.kind).toBe("human")

      // Cross-server independence: bot_stealth hidden in srv_open does not affect srv_hidden.
      expect(
        (
          await humanReq(
            "tok-owner",
            "/api/community/servers/srv_open/my-preferences",
            "PATCH",
            { botId: "bot_stealth", hideMyBots: true },
          )
        ).status,
      ).toBe(200)
      expect(
        (
          await expectJson<{ kind: string }>(
            await humanReq("tok-stranger", "/api/community/users/bot_stealth/profile?serverId=srv_open"),
          )
        ).kind,
      ).toBe("human")
      expect(
        (
          await expectJson<{ kind: string }>(
            await humanReq("tok-stranger", "/api/community/users/bot_stealth/profile?serverId=srv_hidden"),
          )
        ).kind,
      ).toBe("bot")
      expect(
        (
          await humanReq(
            "tok-owner",
            "/api/community/servers/srv_open/my-preferences",
            "PATCH",
            { botId: "bot_stealth", hideMyBots: false },
          )
        ).status,
      ).toBe(200)

      // Private-channel owner-leave cascade with mixed bots:
      // 1) bot_stealth (hide=0, allow=1) stays AND hidden bot_ban_target (hide=1, allow=0) stays silently.
      sqlite.exec(`
        INSERT INTO community_channel (id, server_id, category_id, name, type, creator_id, created_at)
        VALUES ('ch_priv_mixed_casc', 'srv_hidden', 'cat_priv', 'priv-mixed-casc', 'text', 'admin_u', '${oldIso}');
        INSERT INTO community_channel_member (id, channel_id, user_id, relation, added_at) VALUES
          ('pmc_1', 'ch_priv_mixed_casc', 'admin_u', 'access', '${oldIso}'),
          ('pmc_2', 'ch_priv_mixed_casc', 'owner_u', 'access', '${oldIso}'),
          ('pmc_3', 'ch_priv_mixed_casc', 'bot_stealth', 'access', '${oldIso}'),
          ('pmc_4', 'ch_priv_mixed_casc', 'bot_ban_target', 'access', '${oldIso}');
      `)
      expect(
        (await humanReq("tok-admin", "/api/community/channels/ch_priv_mixed_casc/members/owner_u", "DELETE")).status,
      ).toBe(204)
      const remainingAllowed = sqlite
        .prepare("SELECT user_id FROM community_channel_member WHERE channel_id = 'ch_priv_mixed_casc' AND relation = 'access'")
        .all() as Array<{ user_id: string }>
      expect(remainingAllowed.map((r) => r.user_id).sort()).toEqual(["admin_u", "bot_ban_target", "bot_stealth"])

      // 2) Flip bot_stealth to allow=0 (still visible hide=0); re-add & remove owner_u ->
      //    bot_stealth (hide=0, allow=0) is cascaded out while hidden bot_ban_target (hide=1, allow=0) stays silently.
      expect(
        (
          await humanReq(
            "tok-owner",
            "/api/community/servers/srv_hidden/my-preferences",
            "PATCH",
            { botId: "bot_stealth", allowBotInPrivateWithoutOwner: false },
          )
        ).status,
      ).toBe(200)
      sqlite.exec(`
        INSERT INTO community_channel_member (id, channel_id, user_id, relation, added_at)
        VALUES ('pmc_2b', 'ch_priv_mixed_casc', 'owner_u', 'access', '${oldIso}');
      `)
      expect(
        (await humanReq("tok-admin", "/api/community/channels/ch_priv_mixed_casc/members/owner_u", "DELETE")).status,
      ).toBe(204)
      const remainingPriv = sqlite
        .prepare("SELECT user_id FROM community_channel_member WHERE channel_id = 'ch_priv_mixed_casc' AND relation = 'access'")
        .all() as Array<{ user_id: string }>
      expect(remainingPriv.map((r) => r.user_id).sort()).toEqual(["admin_u", "bot_ban_target"])

      // Banning hidden bot_ban_target while owner default is hide=false MUST NOT unmask it!
      expect(
        (
          await humanReq("tok-admin", "/api/community/servers/srv_hidden/bans", "POST", {
            userId: "bot_ban_target",
            reason: "probe",
          })
        ).status,
      ).toBe(201)
      const bansAfter = await expectJson<{ bans: Array<{ userId: string; isBot: boolean }> }>(
        await humanReq("tok-admin", "/api/community/servers/srv_hidden/bans"),
      )
      expect(bansAfter.bans.find((b) => b.userId === "bot_ban_target")?.isBot).toBe(false)
      const bannedProfile = await expectJson<{ kind: string; ownerProfile?: unknown }>(
        await humanReq("tok-stranger", "/api/community/users/bot_ban_target/profile?serverId=srv_hidden"),
      )
      expect(bannedProfile.kind).toBe("human")
      expect(bannedProfile.ownerProfile).toBeUndefined()
      const msgsAfterBan = await expectJson<{
        profiles: Array<{ id: string; kind: string }>
      }>(await humanReq("tok-stranger", "/api/community/channels/ch_pub/messages?limit=10"))
      expect(msgsAfterBan.profiles.find((p) => p.id === "bot_ban_target")?.kind).toBe("human")
    } finally {
      sqlite.exec(`
        DELETE FROM community_message WHERE id IN ('msg_pr2_vis', 'msg_pr2_hid');
        DELETE FROM community_channel_member WHERE channel_id = 'ch_priv_mixed_casc';
        DELETE FROM community_channel WHERE id = 'ch_priv_mixed_casc';
        DELETE FROM community_server_ban WHERE server_id = 'srv_hidden' AND user_id = 'bot_ban_target';
        DELETE FROM community_server_member WHERE id = 'sm_sib_pr2';
      `)
      await humanReq("tok-owner", "/api/community/servers/srv_hidden/my-preferences", "PATCH", {
        hideMyBots: true,
        allowBotInPrivateWithoutOwner: false,
      })
    }
  })

  it(
    "preserves 1:1 DM sidechat bot visibility on WS MESSAGE_CREATE while masking other sidechats",
    async () => {
      const { loadCommittedMessageCore, hydrateBrowserMessage } = await import(
        "../services/message-dispatcher-core"
      )
      const db = createDb(env.DB)
      const stamp = "2026-12-28T00:00:00Z"
      sqlite.exec(`
        INSERT OR REPLACE INTO community_channel (
          id, server_id, parent_channel_id, name, type, creator_id, created_at
        ) VALUES
        ('dm_own_sc', NULL, NULL, '', 'dm', 'owner_u', '${stamp}'),
        ('dm_own_sc_th', NULL, 'dm_own_sc', 'Owner Sidechat', 'thread', 'owner_u', '${stamp}'),
        ('dm_str_sc', NULL, NULL, '', 'dm', 'outsider_u', '${stamp}'),
        ('dm_str_sc_th', NULL, 'dm_str_sc', 'Stranger Sidechat', 'thread', 'outsider_u', '${stamp}'),
        ('gdm_sc', NULL, NULL, 'Group', 'group_dm', 'owner_u', '${stamp}'),
        ('gdm_sc_th', NULL, 'gdm_sc', 'Group Sidechat', 'thread', 'owner_u', '${stamp}');
      INSERT OR REPLACE INTO community_channel_member (id, channel_id, user_id, relation, added_at) VALUES
        ('sc_1', 'dm_own_sc', 'owner_u', 'access', '${stamp}'),
        ('sc_2', 'dm_own_sc', 'bot_stealth', 'access', '${stamp}'),
        ('sc_3', 'dm_own_sc_th', 'owner_u', 'notify', '${stamp}'),
        ('sc_4', 'dm_own_sc_th', 'bot_stealth', 'notify', '${stamp}'),
        ('sc_5', 'dm_str_sc', 'outsider_u', 'access', '${stamp}'),
        ('sc_6', 'dm_str_sc', 'bot_stealth', 'access', '${stamp}'),
        ('sc_7', 'dm_str_sc_th', 'outsider_u', 'notify', '${stamp}'),
        ('sc_8', 'dm_str_sc_th', 'bot_stealth', 'notify', '${stamp}'),
        ('sc_9', 'gdm_sc', 'owner_u', 'access', '${stamp}'),
        ('sc_10', 'gdm_sc', 'outsider_u', 'access', '${stamp}'),
        ('sc_11', 'gdm_sc', 'bot_stealth', 'access', '${stamp}'),
        ('sc_12', 'gdm_sc_th', 'owner_u', 'notify', '${stamp}'),
        ('sc_13', 'gdm_sc_th', 'outsider_u', 'notify', '${stamp}'),
        ('sc_14', 'gdm_sc_th', 'bot_stealth', 'notify', '${stamp}');
      INSERT OR REPLACE INTO community_message (id, author_id, content, channel_id, type, seq, created_at) VALUES
        ('msg_dm_own_sc_root', 'owner_u', 'owner prompt', 'dm_own_sc_th', 'default', 1, '${stamp}'),
        ('msg_dm_own_sc_bot', 'bot_stealth', 'bot reply', 'dm_own_sc_th', 'default', 2, '${stamp}'),
        ('msg_dm_str_sc_bot', 'bot_stealth', 'hi stranger', 'dm_str_sc_th', 'default', 1, '${stamp}'),
        ('msg_gdm_sc_bot', 'bot_stealth', 'hi group', 'gdm_sc_th', 'default', 1, '${stamp}');
      UPDATE community_message SET reply_to_id = 'msg_dm_own_sc_root' WHERE id = 'msg_dm_own_sc_bot';
    `)

    try {
      // 1a. General path (reply -> 2 profiles) WITHOUT preloaded committed.parentChannel:
      //     loadCommittedMessageCore fetches parentChannelType='dm' and keeps owner's bot as kind:'bot'!
      const ownerCore = await loadCommittedMessageCore(db, "msg_dm_own_sc_bot", {})
      expect(ownerCore.parentChannelType).toBe("dm")
      const ownerBuilt = await hydrateBrowserMessage(db, ownerCore, BUSINESS_SCHEMA_VERSION)
      expect(ownerBuilt.messageEvent.profiles.find((p) => p.id === "bot_stealth")).toMatchObject({
        id: "bot_stealth",
        kind: "bot",
      })

      // 1b. Fast path (single authorResourceProfile) on 1:1 DM sidechat with preloaded parentChannel.type='dm':
      const botAuthorProfile = ownerBuilt.messageEvent.profiles.find((p) => p.id === "bot_stealth")!
      const fastProfiles = await createActorEgress(db, "").projectCommittedMessageProfiles({
        channel: ownerCore.channel,
        parentChannelType: "dm",
        authorId: "bot_stealth",
        authorResourceProfile: botAuthorProfile,
        requiredProfileIds: ["bot_stealth"],
        contentUserIds: ["owner_u", "bot_stealth"],
      })
      expect(fastProfiles).toHaveLength(1)
      expect(fastProfiles[0]).toMatchObject({ id: "bot_stealth", kind: "bot" })

      // 2. Stranger 1:1 DM sidechat STILL masks hidden bot as kind:'human'!
      const strangerCore = await loadCommittedMessageCore(db, "msg_dm_str_sc_bot", {})
      expect(strangerCore.parentChannelType).toBe("dm")
      const strangerBuilt = await hydrateBrowserMessage(db, strangerCore, BUSINESS_SCHEMA_VERSION)
      expect(strangerBuilt.messageEvent.profiles.find((p) => p.id === "bot_stealth")).toMatchObject({
        id: "bot_stealth",
        kind: "human",
      })

      // 3. Group DM sidechat STILL masks bot as kind:'human'!
      const groupCore = await loadCommittedMessageCore(db, "msg_gdm_sc_bot", {})
      expect(groupCore.parentChannelType).toBe("group_dm")
      const groupBuilt = await hydrateBrowserMessage(db, groupCore, BUSINESS_SCHEMA_VERSION)
      expect(groupBuilt.messageEvent.profiles.find((p) => p.id === "bot_stealth")).toMatchObject({
        id: "bot_stealth",
        kind: "human",
      })
    } finally {
      sqlite.exec(`
        DELETE FROM community_message WHERE id IN (
          'msg_dm_own_sc_root', 'msg_dm_own_sc_bot', 'msg_dm_str_sc_bot', 'msg_gdm_sc_bot'
        );
        DELETE FROM community_channel_member WHERE id LIKE 'sc_%';
        DELETE FROM community_channel WHERE id IN (
          'dm_own_sc_th', 'dm_own_sc', 'dm_str_sc_th', 'dm_str_sc', 'gdm_sc_th', 'gdm_sc'
        );
      `)
    }
    },
  )

  it(
    "A-P0-1: real humans (with/without profile row) and hidden bots emit byte-identical profile key sets",
    async () => {
      const db = createDb(d1Wrap.d1)
      const stamp = new Date().toISOString()
      sqlite.exec(`
        INSERT OR REPLACE INTO user (
          id, name, email, emailVerified, image, avatarVersion,
          createdAt, updatedAt, discriminator, isBot, ownerUserId, deletedAt
        ) VALUES
          ('human_noprofile', 'NoProfHuman', 'noprof@hmb.test', 1, NULL, 0,
           '${stamp}', '${stamp}', '2101', 0, NULL, NULL),
          ('human_withprofile', 'WithProfHuman', 'withprof@hmb.test', 1, NULL, 1,
           '${stamp}', '${stamp}', '2102', 0, NULL, NULL);
        DELETE FROM community_user_profile WHERE user_id = 'human_noprofile';
        INSERT OR REPLACE INTO community_user_profile (
          user_id, about_me, banner_color, status_emoji, status_text
        ) VALUES
          ('human_withprofile', 'Human bio', '#224466', '☕', 'Coffee');
        INSERT OR REPLACE INTO community_server_member (
          id, server_id, user_id, role, hide_my_bots, joined_at
        ) VALUES
          ('sm_np', 'srv_hidden', 'human_noprofile', 'member', 1, '${stamp}'),
          ('sm_wp', 'srv_hidden', 'human_withprofile', 'member', 1, '${stamp}');
        INSERT OR REPLACE INTO community_channel (
          id, server_id, category_id, name, type, created_at
        ) VALUES
          ('ch_iso_srv', 'srv_hidden', 'cat_priv', 'iso-srv', 'text', '${stamp}'),
          ('dm_iso_np', NULL, NULL, NULL, 'dm', '${stamp}'),
          ('dm_iso_wp', NULL, NULL, NULL, 'dm', '${stamp}'),
          ('dm_iso_bot', NULL, NULL, NULL, 'dm', '${stamp}'),
          ('gdm_iso', NULL, NULL, 'iso-group', 'group_dm', '${stamp}');
        INSERT OR REPLACE INTO community_channel_member (
          id, channel_id, user_id, relation, added_at
        ) VALUES
          ('cm_iso_0', 'ch_iso_srv', 'stranger_u', 'access', '${stamp}'),
          ('cm_iso_0a', 'ch_iso_srv', 'human_noprofile', 'access', '${stamp}'),
          ('cm_iso_0b', 'ch_iso_srv', 'human_withprofile', 'access', '${stamp}'),
          ('cm_iso_0c', 'ch_iso_srv', 'bot_stealth', 'access', '${stamp}'),
          ('cm_iso_1', 'dm_iso_np', 'stranger_u', 'access', '${stamp}'),
          ('cm_iso_2', 'dm_iso_np', 'human_noprofile', 'access', '${stamp}'),
          ('cm_iso_3', 'dm_iso_wp', 'stranger_u', 'access', '${stamp}'),
          ('cm_iso_4', 'dm_iso_wp', 'human_withprofile', 'access', '${stamp}'),
          ('cm_iso_5', 'dm_iso_bot', 'stranger_u', 'access', '${stamp}'),
          ('cm_iso_6', 'dm_iso_bot', 'bot_stealth', 'access', '${stamp}'),
          ('cm_iso_7', 'gdm_iso', 'stranger_u', 'access', '${stamp}'),
          ('cm_iso_8', 'gdm_iso', 'human_noprofile', 'access', '${stamp}'),
          ('cm_iso_9', 'gdm_iso', 'human_withprofile', 'access', '${stamp}'),
          ('cm_iso_10', 'gdm_iso', 'bot_stealth', 'access', '${stamp}');
        INSERT OR REPLACE INTO community_message (
          id, author_id, content, channel_id, type, seq, created_at
        ) VALUES
          ('msg_iso_np', 'human_noprofile', 'hi np', 'ch_iso_srv', 'default', 1, '${stamp}'),
          ('msg_iso_wp', 'human_withprofile', 'hi wp', 'ch_iso_srv', 'default', 2, '${stamp}'),
          ('msg_iso_bot', 'bot_stealth', 'hi bot', 'ch_iso_srv', 'default', 3, '${stamp}');
      `)

      const keysOf = (obj: Record<string, unknown>) => Object.keys(obj).sort()
      try {
        // 1. GET /channels/:id/members (server channel & Group DM)
        for (const channelId of ["ch_iso_srv", "gdm_iso"]) {
          const body = await expectJson<{ profiles: Array<Record<string, unknown>> }>(
            await humanReq(
              "tok-stranger",
              `/api/community/channels/${channelId}/members?relation=access`,
            ),
          )
          const np = body.profiles.find((p) => p.id === "human_noprofile")!
          const wp = body.profiles.find((p) => p.id === "human_withprofile")!
          const hb = body.profiles.find((p) => p.id === "bot_stealth")!
          expect(np).toBeDefined()
          expect(wp).toBeDefined()
          expect(hb).toBeDefined()
          expect(keysOf(hb)).toEqual(keysOf(np))
          expect(keysOf(hb)).toEqual(keysOf(wp))
          expect("aboutMe" in hb).toBe(false)
          expect("bannerColor" in hb).toBe(false)
        }

        // 2. GET /users/me/dms (1:1 DM & Group DM memberPreviews)
        const dmsBody = await expectJson<{
          conversations: Array<{
            id: string
            kind?: string
            profile?: Record<string, unknown>
            memberPreviews?: Array<Record<string, unknown>>
          }>
        }>(await humanReq("tok-stranger", "/api/community/users/me/dms"))
        const dmNp = dmsBody.conversations.find((c) => c.id === "dm_iso_np")?.profile
        const dmWp = dmsBody.conversations.find((c) => c.id === "dm_iso_wp")?.profile
        const dmHb = dmsBody.conversations.find((c) => c.id === "dm_iso_bot")?.profile
        expect(dmNp).toBeDefined()
        expect(dmWp).toBeDefined()
        expect(dmHb).toBeDefined()
        expect(keysOf(dmHb!)).toEqual(keysOf(dmNp!))
        expect(keysOf(dmHb!)).toEqual(keysOf(dmWp!))
        expect("aboutMe" in dmHb!).toBe(false)
        expect("bannerColor" in dmHb!).toBe(false)

        const gdm = dmsBody.conversations.find((c) => c.id === "gdm_iso")
        const gpNp = gdm?.memberPreviews?.find((p) => p.id === "human_noprofile")
        const gpWp = gdm?.memberPreviews?.find((p) => p.id === "human_withprofile")
        const gpHb = gdm?.memberPreviews?.find((p) => p.id === "bot_stealth")
        expect(gpNp).toBeDefined()
        expect(gpWp).toBeDefined()
        expect(gpHb).toBeDefined()
        expect(keysOf(gpHb!)).toEqual(keysOf(gpNp!))
        expect(keysOf(gpHb!)).toEqual(keysOf(gpWp!))
        expect("aboutMe" in gpHb!).toBe(false)
        expect("bannerColor" in gpHb!).toBe(false)

        // 3. GET /channels/:id/messages
        const msgsBody = await expectJson<{ profiles: Array<Record<string, unknown>> }>(
          await humanReq("tok-stranger", "/api/community/channels/ch_iso_srv/messages"),
        )
        const mNp = msgsBody.profiles.find((p) => p.id === "human_noprofile")!
        const mWp = msgsBody.profiles.find((p) => p.id === "human_withprofile")!
        const mHb = msgsBody.profiles.find((p) => p.id === "bot_stealth")!
        expect(keysOf(mHb)).toEqual(keysOf(mNp))
        expect(keysOf(mHb)).toEqual(keysOf(mWp))

        // 4. Real-time MESSAGE_CREATE (slow path hydrateBrowserMessage + fast path authorResourceProfile)
        const slowProfiles = await Promise.all(
          ["msg_iso_np", "msg_iso_wp", "msg_iso_bot"].map(async (mid) => {
            const core = await loadCommittedMessageCore(db, mid, {})
            const built = await hydrateBrowserMessage(db, core, BUSINESS_SCHEMA_VERSION)
            return built.messageEvent.profiles[0] as unknown as Record<string, unknown>
          }),
        )
        expect(keysOf(slowProfiles[2]!)).toEqual(keysOf(slowProfiles[0]!))
        expect(keysOf(slowProfiles[2]!)).toEqual(keysOf(slowProfiles[1]!))

        const fastProfiles = await Promise.all(
          [
            { id: "human_noprofile", kind: "human" as const },
            { id: "human_withprofile", kind: "human" as const },
            { id: "bot_stealth", kind: "bot" as const },
          ].map(async ({ id, kind }) => {
            const created = await queries.communityMessage.createMessage(db, {
              authorId: id,
              authorKind: kind,
              channelId: "ch_iso_srv",
              content: `fast ${id}`,
              includeAuthorProfile: true,
            })
            const projected = await createActorEgress(db, "").projectCommittedMessageProfiles({
              channel: { serverId: "srv_hidden", type: "text" },
              authorId: id,
              authorResourceProfile: created.authorProfile!.resourceProfile,
              requiredProfileIds: [id],
              contentUserIds: ["stranger_u", id],
            })
            return projected[0] as unknown as Record<string, unknown>
          }),
        )
        expect(keysOf(fastProfiles[2]!)).toEqual(keysOf(fastProfiles[0]!))
        expect(keysOf(fastProfiles[2]!)).toEqual(keysOf(fastProfiles[1]!))
        expect(keysOf(fastProfiles[2]!)).toEqual(keysOf(slowProfiles[0]!))
      } finally {
        sqlite.exec(`
          DELETE FROM community_message WHERE channel_id = 'ch_iso_srv';
          DELETE FROM community_channel_member WHERE id LIKE 'cm_iso_%';
          DELETE FROM community_channel WHERE id IN (
            'ch_iso_srv', 'dm_iso_np', 'dm_iso_wp', 'dm_iso_bot', 'gdm_iso'
          );
          DELETE FROM community_server_member WHERE id IN ('sm_np', 'sm_wp');
          DELETE FROM community_user_profile WHERE user_id IN ('human_noprofile', 'human_withprofile');
          DELETE FROM user WHERE id IN ('human_noprofile', 'human_withprofile');
        `)
      }
    },
  )

  it(
    "A-P0-2: POST /users/:userId/block emits zero PROFILE_UPDATE/STATUS_UPDATE for non-friend hidden bot",
    async () => {
      const stamp = new Date().toISOString()
      sqlite.exec(`
        INSERT OR REPLACE INTO user (
          id, name, email, emailVerified, image, avatarVersion,
          createdAt, updatedAt, discriminator, isBot, ownerUserId, deletedAt
        ) VALUES (
          'blk_iso_u', 'BlkTester', 'blkiso@hmb.test', 1, NULL, 0,
          '${stamp}', '${stamp}', '2201', 0, NULL, NULL
        );
        INSERT OR REPLACE INTO session (
          id, token, userId, expiresAt, createdAt, updatedAt, ipAddress, userAgent
        ) VALUES (
          's-blk-iso', 'tok-blk-iso', 'blk_iso_u', '${futureIso}', '${stamp}', '${stamp}', NULL, NULL
        );
      `)
      const extractEventTypesForUser = (userId: string) => {
        const userSeg = encodeCommunityUserTargetPathSegment(userId)
        return getWsPayloads()
          .flatMap((entry) => {
            const b = entry.body as {
              deliveries?: Array<{ userId: string; event: { type?: string } }>
              userIds?: string[]
              message?: { type?: string }
              type?: string
            } | null
            if (b && Array.isArray(b.deliveries)) {
              return b.deliveries
                .filter((d) => d.userId === userId)
                .map((d) => d.event.type ?? "")
            }
            if (b && Array.isArray(b.userIds) && b.userIds.includes(userId) && b.message?.type) {
              return [b.message.type]
            }
            if (entry.url.endsWith(`/${userSeg}`) && b?.type) {
              return [b.type]
            }
            return []
          })
          .sort()
      }

      try {
        // 1. Block stranger human -> ONLY friend.block
        getWsPayloads().length = 0
        await expectJson(
          await humanReq("tok-blk-iso", "/api/community/users/stranger_u/block", "POST"),
          200,
        )
        const strangerHumanEvents = extractEventTypesForUser("blk_iso_u")
        expect(strangerHumanEvents).toEqual([WS_EVENTS.FRIEND_BLOCK])

        // 2. Block stranger hidden bot -> ONLY friend.block (identical to stranger human)
        getWsPayloads().length = 0
        await expectJson(
          await humanReq("tok-blk-iso", "/api/community/users/bot_stealth/block", "POST"),
          200,
        )
        const strangerBotEvents = extractEventTypesForUser("blk_iso_u")
        expect(strangerBotEvents).toEqual(strangerHumanEvents)
        expect(strangerBotEvents).not.toContain(WS_EVENTS.PROFILE_UPDATE)
        expect(strangerBotEvents).not.toContain(WS_EVENTS.STATUS_UPDATE)

        // 2b. Idempotent already-blocked retry -> STILL ONLY friend.block
        getWsPayloads().length = 0
        await expectJson(
          await humanReq("tok-blk-iso", "/api/community/users/bot_stealth/block", "POST"),
          200,
        )
        const reblockBotEvents = extractEventTypesForUser("blk_iso_u")
        expect(reblockBotEvents).toEqual([WS_EVENTS.FRIEND_BLOCK])

        // Clean up blocks before pending-request and accepted-friend tests
        await expectJson(
          await humanReq("tok-blk-iso", "/api/community/users/stranger_u/unblock", "POST"),
          200,
        )
        await expectJson(
          await humanReq("tok-blk-iso", "/api/community/users/bot_stealth/unblock", "POST"),
          200,
        )

        // 2c. Block hidden bot with pending owner-approval request -> STILL ONLY friend.block
        sqlite.exec(`
          INSERT INTO community_friendship (
            id, requester_id, addressee_id, status, needs_owner_approval, created_at, updated_at
          ) VALUES (
            'fr_blk_pend', 'blk_iso_u', 'bot_stealth', 'pending', 'owner_u', '${stamp}', '${stamp}'
          );
        `)
        getWsPayloads().length = 0
        await expectJson(
          await humanReq("tok-blk-iso", "/api/community/users/bot_stealth/block", "POST"),
          200,
        )
        const pendingBotEvents = extractEventTypesForUser("blk_iso_u")
        expect(pendingBotEvents).toEqual([WS_EVENTS.FRIEND_BLOCK])
        await expectJson(
          await humanReq("tok-blk-iso", "/api/community/users/bot_stealth/unblock", "POST"),
          200,
        )

        // 3. Block accepted-friend hidden bot -> STILL emits scrubbed PROFILE_UPDATE + STATUS_UPDATE
        sqlite.exec(`
          INSERT INTO community_friendship (
            id, requester_id, addressee_id, status, created_at, updated_at
          ) VALUES ('fr_blk_acc', 'blk_iso_u', 'bot_stealth', 'accepted', '${stamp}', '${stamp}');
        `)
        getWsPayloads().length = 0
        await expectJson(
          await humanReq("tok-blk-iso", "/api/community/users/bot_stealth/block", "POST"),
          200,
        )
        const acceptedBotEvents = extractEventTypesForUser("blk_iso_u")
        expect(acceptedBotEvents).toContain(WS_EVENTS.FRIEND_BLOCK)
        expect(acceptedBotEvents).toContain(WS_EVENTS.PROFILE_UPDATE)
        expect(acceptedBotEvents).toContain(WS_EVENTS.STATUS_UPDATE)
      } finally {
        sqlite.exec(`
          DELETE FROM community_friendship
          WHERE requester_id = 'blk_iso_u' OR addressee_id = 'blk_iso_u';
          DELETE FROM session WHERE id = 's-blk-iso';
          DELETE FROM user WHERE id = 'blk_iso_u';
        `)
      }
    },
  )

  it(
    "A-P0-3: DELETE /friends/:id emits identical FRIEND_REMOVE to requester for pending hidden bot vs human",
    async () => {
      const stamp = new Date().toISOString()
      const friendRemoveEventsFor = (userId: string) => {
        const userSeg = encodeCommunityUserTargetPathSegment(userId)
        return getWsPayloads()
          .filter((entry) => entry.url.endsWith(`/${userSeg}`))
          .map((entry) => entry.body as Record<string, unknown> | null)
          .filter((ev): ev is Record<string, unknown> => ev?.type === WS_EVENTS.FRIEND_REMOVE)
      }

      sqlite.exec(`
        INSERT INTO community_friendship (
          id, requester_id, addressee_id, status, needs_owner_approval, created_at, updated_at
        ) VALUES
          ('fr_cancel_human', 'outsider_u', 'stranger_u', 'pending', NULL, '${stamp}', '${stamp}'),
          ('fr_cancel_bot', 'outsider_u', 'bot_stealth', 'pending', 'owner_u', '${stamp}', '${stamp}');
      `)

      try {
        getWsPayloads().length = 0
        const humanRes = await humanReq("tok-outsider", "/api/community/friends/fr_cancel_human", "DELETE")
        expect(humanRes.status).toBe(204)
        const humanRemoves = friendRemoveEventsFor("outsider_u")
        expect(humanRemoves).toEqual([
          expect.objectContaining({
            type: WS_EVENTS.FRIEND_REMOVE,
            friendshipId: "fr_cancel_human",
          }),
        ])

        getWsPayloads().length = 0
        const botRes = await humanReq("tok-outsider", "/api/community/friends/fr_cancel_bot", "DELETE")
        expect(botRes.status).toBe(204)
        const botRemoves = friendRemoveEventsFor("outsider_u")
        expect(botRemoves).toEqual([
          expect.objectContaining({
            type: WS_EVENTS.FRIEND_REMOVE,
            friendshipId: "fr_cancel_bot",
          }),
        ])
        expect(Object.keys(botRemoves[0]!).sort()).toEqual(Object.keys(humanRemoves[0]!).sort())
      } finally {
        sqlite.exec(`
          DELETE FROM community_friendship WHERE id IN ('fr_cancel_human', 'fr_cancel_bot');
        `)
      }
    },
  )
})
