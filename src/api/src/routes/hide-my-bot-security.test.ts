import type { DatabaseSync } from "node:sqlite"
import {
  BUSINESS_SCHEMA_VERSION,
  COMMUNITY_CONTRACT_HEADER,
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
              ('sm_ob', 'srv_open', 'bot_stealth', 'member', 1, ?)`,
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
    const prefRes = await callApi("/api/community/servers/srv_hidden/my-preferences", {
      headers: headersFor("tok-owner"),
    })
    expect(prefRes.status).toBe(200)
    expect(await prefRes.json()).toMatchObject({
      allowBotInPrivateWithoutOwner: false,
      hideMyBots: true,
    })

    // Server admin CANNOT inspect or bypass hideMyBots in GET /servers/:id/members!
    d1Wrap.sqlLog.length = 0
    const membersRes = await callApi("/api/community/servers/srv_hidden/members", {
      headers: headersFor("tok-admin"),
    })
    expect(membersRes.status).toBe(200)
    const membersBody = (await membersRes.json()) as {
      members: Array<Record<string, unknown>>
    }
    const stealth = membersBody.members.find((m) => m.userId === "bot_stealth")
    const preset = pickMaskedBotStatus("bot_stealth")
    expect(HUMAN_STATUS_PRESETS).toContainEqual({
      emoji: preset.statusEmoji,
      text: preset.statusText,
    })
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
      const res = await callApi("/api/community/servers/srv_hidden/members", { headers: headersFor(tok) })
      const body = (await res.json()) as { members: Array<Record<string, unknown>> }
      const row = body.members.find((m) => m.userId === "bot_stealth")
      expect(row?.isBot).toBeUndefined()
      expect(row?.statusEmoji).toBe(preset.statusEmoji)
    }
  })

  it("masks Profile API in hidden server for admin & friend, reveals ONLY to owner, and masks non-friends globally", async () => {
    const preset = pickMaskedBotStatus("bot_stealth")

    // Hidden server: admin, friend, and stranger ALL get human profile with aboutMe="" & masked status.
    for (const tok of ["tok-admin", "tok-friend", "tok-stranger"]) {
      const res = await callApi("/api/community/users/bot_stealth/profile?serverId=srv_hidden", {
        headers: headersFor(tok),
      })
      expect(res.status).toBe(200)
      const body = (await res.json()) as Record<string, unknown>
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
    const ownerRes = await callApi("/api/community/users/bot_stealth/profile?serverId=srv_hidden", {
      headers: headersFor("tok-owner", { "x-alook-profile-runtime": "1" }),
    })
    expect(ownerRes.status).toBe(200)
    expect(await ownerRes.json()).toMatchObject({
      id: "bot_stealth",
      kind: "bot",
      runtime: "claude-code",
      aboutMe: "Top-secret agent bio",
      ownedByViewer: true,
      statusEmoji: "⚡",
      statusText: "Working on it",
    })

    // Direct bypass attempt without ?serverId= by outsider (no friendship, no open shared server) -> MASKED!
    const outsiderRes = await callApi("/api/community/users/bot_stealth/profile", {
      headers: headersFor("tok-outsider", { "x-alook-profile-runtime": "1" }),
    })
    expect(outsiderRes.status).toBe(200)
    expect(await outsiderRes.json()).toMatchObject({
      kind: "human",
      aboutMe: "",
      statusEmoji: preset.statusEmoji,
      statusText: preset.statusText,
    })

    // Accepted friend viewing globally (outside hidden server) -> REVEALED!
    const friendGlobalRes = await callApi("/api/community/users/bot_stealth/profile", {
      headers: headersFor("tok-friend", { "x-alook-profile-runtime": "1" }),
    })
    expect(friendGlobalRes.status).toBe(200)
    expect(await friendGlobalRes.json()).toMatchObject({
      kind: "bot",
      runtime: "claude-code",
      aboutMe: "Top-secret agent bio",
    })
  })

  it("unifies avatar URLs (/users/:id/avatar serves bot 200) and blocks /bots/:id/avatar oracle (404 when hidden)", async () => {
    const unifiedRes = await callApi("/api/community/users/bot_stealth/avatar?v=3", {
      headers: headersFor("tok-outsider"),
    })
    expect(unifiedRes.status).toBe(200)

    const botOracleRes = await callApi("/api/community/bots/bot_stealth/avatar?v=3", {
      headers: headersFor("tok-outsider"),
    })
    expect(botOracleRes.status).toBe(404)

    // Owner and accepted friend can still fetch /bots/:id/avatar if legacy link hits it.
    const ownerBotAvatar = await callApi("/api/community/bots/bot_stealth/avatar?v=3", {
      headers: headersFor("tok-owner"),
    })
    expect(ownerBotAvatar.status).toBe(200)
  })

  it("masks ALL non-friend bots in Friend Search, outgoing friend requests, pending list, and H5 requester cancel", async () => {
    const preset = pickMaskedBotStatus("bot_stealth")

    // Even stranger_u (who shares srv_open where hide_my_bots=0!) MUST see human-indistinguishable search & request!
    const searchRes = await callApi("/api/community/users/search?q=StealthBot", {
      headers: headersFor("tok-stranger"),
    })
    expect(searchRes.status).toBe(200)
    const searchBody = (await searchRes.json()) as { users: Array<Record<string, unknown>> }
    const hit = searchBody.users.find((u) => u.id === "bot_stealth")
    expect(hit).toMatchObject({
      id: "bot_stealth",
      image: "/api/community/users/bot_stealth/avatar?v=3",
    })
    expect("isBot" in (hit ?? {})).toBe(false)
    expect("ownerUserId" in (hit ?? {})).toBe(false)

    // Outgoing friend request redacts needsOwnerApproval -> null
    const reqRes = await callApi("/api/community/friends/request", {
      method: "POST",
      headers: headersFor("tok-stranger"),
      body: JSON.stringify({ userId: "bot_stealth" }),
    })
    expect(reqRes.status).toBe(201)
    const reqBody = (await reqRes.json()) as { id?: string; friendshipId?: string; needsOwnerApproval?: unknown }
    expect(reqBody.needsOwnerApproval).toBeNull()

    // Pending list masks outgoing bot profile + needsOwnerApproval=null
    const pendingRes = await callApi("/api/community/friends/pending", {
      headers: headersFor("tok-stranger"),
    })
    expect(pendingRes.status).toBe(200)
    const pendingBody = (await pendingRes.json()) as {
      pending: Array<{ id: string; userId: string; kind: string; needsOwnerApproval?: unknown }>
      resources: { profiles: Array<Record<string, unknown>> }
    }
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
    const cancelRes = await callApi(`/api/community/friends/${outgoingRow!.id}/reject`, {
      method: "POST",
      headers: headersFor("tok-stranger"),
    })
    expect(cancelRes.status).toBe(200)
    expect(await cancelRes.json()).toEqual({ ok: true })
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
    const batchMsgRes = await callApi("/api/community/messages/batch", {
      method: "POST",
      headers: headersFor("tok-stranger"),
      body: JSON.stringify({ channelId: "ch_pub", ids: ["msg_bot_pii"] }),
    })
    expect(batchMsgRes.status).toBe(200)
    const batchMsgBody = (await batchMsgRes.json()) as { messages: Array<Record<string, unknown>> }
    expect(batchMsgBody.messages[0]?.authorEmail).toBeUndefined()
    expect(batchMsgBody.messages[0]?.authorIsBot).toBeUndefined()
    expect(batchMsgBody.messages[0]?.authorOwnerUserId).toBeUndefined()
    expect(batchMsgBody.messages[0]?.clientNonce).toBeNull()
    expect(batchMsgBody.messages[0]?.authorImage).toBe("/api/community/users/bot_stealth/avatar?v=3")

    const batchArchivedMsgRes = await callApi("/api/community/messages/batch", {
      method: "POST",
      headers: headersFor("tok-stranger"),
      body: JSON.stringify({ channelId: "ch_pub", firstInChannelIds: ["th_archived_sec"] }),
    })
    expect(batchArchivedMsgRes.status).toBe(404)

    // H3: POST /channels/participants/batch strips userIsBot/userOwnerUserId, canonicalizes userImage,
    // and rejects archived non-forum threads (404)
    const batchPartRes = await callApi("/api/community/channels/participants/batch", {
      method: "POST",
      headers: headersFor("tok-stranger"),
      body: JSON.stringify({ parentChannelId: "ch_pub", channelIds: ["th_pub"] }),
    })
    expect(batchPartRes.status).toBe(200)
    const batchPartBody = (await batchPartRes.json()) as { participants: Array<Record<string, unknown>> }
    expect(batchPartBody.participants[0]?.userImage).toBe("/api/community/users/bot_stealth/avatar?v=3")
    expect(batchPartBody.participants[0]?.userIsBot).toBeUndefined()
    expect(batchPartBody.participants[0]?.userOwnerUserId).toBeUndefined()

    const batchArchivedPartRes = await callApi("/api/community/channels/participants/batch", {
      method: "POST",
      headers: headersFor("tok-stranger"),
      body: JSON.stringify({ parentChannelId: "ch_pub", channelIds: ["th_archived_sec"] }),
    })
    expect(batchArchivedPartRes.status).toBe(404)

    // H4: POST /channels DM with non-friend bot returns identical 403 payload to non-friend human (zero oracle!)
    const dmBotRes = await callApi("/api/community/channels", {
      method: "POST",
      headers: headersFor("tok-outsider"),
      body: JSON.stringify({ type: "dm", userId: "bot_stealth" }),
    })
    const dmHumanRes = await callApi("/api/community/channels", {
      method: "POST",
      headers: headersFor("tok-outsider"),
      body: JSON.stringify({ type: "dm", userId: "friend_u" }),
    })
    expect(dmBotRes.status).toBe(403)
    expect(dmHumanRes.status).toBe(403)
    expect(await dmBotRes.json()).toEqual(await dmHumanRes.json())

    // H6: POST/GET /servers/:id/bans masks isBot: false for hidden bot
    const banRes = await callApi("/api/community/servers/srv_hidden/bans", {
      method: "POST",
      headers: headersFor("tok-admin"),
      body: JSON.stringify({ userId: "bot_ban_target", reason: "test" }),
    })
    expect(banRes.status).toBe(201)
    const bansGetRes = await callApi("/api/community/servers/srv_hidden/bans", {
      headers: headersFor("tok-admin"),
    })
    expect(bansGetRes.status).toBe(200)
    const bansBody = (await bansGetRes.json()) as { bans: Array<{ userId: string; isBot: boolean }> }
    expect(bansBody.bans.find((b) => b.userId === "bot_ban_target")?.isBot).toBe(false)

    // H8 & H12: GET /channels/:id/messages masks bot profile AND strips legacy pii_redactions embed & piiFiltered
    const msgsRes = await callApi("/api/community/channels/ch_pub/messages", {
      headers: headersFor("tok-stranger"),
    })
    expect(msgsRes.status).toBe(200)
    const msgsBody = (await msgsRes.json()) as {
      messages: Array<{ id: string; embeds?: unknown[]; attachments: Array<Record<string, unknown>> }>
      profiles: Array<Record<string, unknown>>
    }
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
    const presenceRes = await callApi("/api/community/servers/srv_hidden/presence", {
      headers: headersFor("tok-stranger"),
    })
    expect(presenceRes.status).toBe(200)
    const presenceBody = (await presenceRes.json()) as { online: string[]; offline: string[] }
    expect(presenceBody.online).toEqual([...presenceBody.online].sort((a, b) => a.localeCompare(b)))
    expect(presenceBody.offline).toEqual([...presenceBody.offline].sort((a, b) => a.localeCompare(b)))

    // H10: GET /channels/:id/permissions hides implicit botDefaultPermission ("read_only") for hidden bot
    const permsRes = await callApi("/api/community/channels/ch_pub/permissions", {
      headers: headersFor("tok-admin"),
    })
    expect(permsRes.status).toBe(200)
    const permsBody = (await permsRes.json()) as { readOnlyUserIds: string[]; noAccessUserIds: string[] }
    expect(permsBody.readOnlyUserIds).not.toContain("bot_stealth")

    // H11: GET /users/me/dms masks non-friend Group DM bot profile
    const dmsRes = await callApi("/api/community/users/me/dms", {
      headers: headersFor("tok-outsider"),
    })
    expect(dmsRes.status).toBe(200)
    const dmsBody = (await dmsRes.json()) as {
      conversations: Array<{ id: string; memberPreviews?: Array<Record<string, unknown>> }>
    }
    const gdmConv = dmsBody.conversations.find((conv) => conv.id === "gdm12345")
    const gdmBotProfile = gdmConv?.memberPreviews?.find((p) => p.id === "bot_stealth")
    expect(gdmBotProfile).toBeDefined()
    expect(gdmBotProfile?.kind).toBe("human")
    expect(gdmBotProfile?.statusEmoji).toBe(preset.statusEmoji)

    // P0-3: Private channel add succeeds identically to humans (zero 403 / addRestrictedReason oracle!)
    // and transfer ownership error stays neutral.
    const exclRes = await callApi("/api/community/servers/srv_hidden/members?excludeChannelId=ch_priv", {
      headers: headersFor("tok-admin"),
    })
    expect(exclRes.status).toBe(200)
    const exclBody = (await exclRes.json()) as {
      members: Array<{ userId: string; addRestrictedReason?: string }>
    }
    const exclBot = exclBody.members.find((m) => m.userId === "bot_stealth")
    expect(exclBot).toBeDefined()
    expect(exclBot?.addRestrictedReason).toBeUndefined()

    const addPrivRes = await callApi("/api/community/channels/ch_priv/members", {
      method: "POST",
      headers: headersFor("tok-admin"),
      body: JSON.stringify({ userId: "bot_stealth" }),
    })
    expect(addPrivRes.status).toBe(201)

    const transferRes = await callApi("/api/community/servers/srv_hidden/transfer-ownership", {
      method: "POST",
      headers: headersFor("tok-admin"),
      body: JSON.stringify({ targetUserId: "bot_stealth" }),
    })
    expect(transferRes.status).toBe(400)
    const transferText = (await transferRes.text()).toLowerCase()
    expect(transferText).not.toContain("bot")

    // P0-3: Leaving a 2-member private channel with a hidden bot succeeds (NO 409 last-human oracle!)
    const leaveRes = await callApi("/api/community/channels/ch_priv_leave/members/admin_u", {
      method: "DELETE",
      headers: headersFor("tok-admin"),
    })
    expect(leaveRes.status).toBe(204)

    // Pin auth-before-surface-type: non-member probing a non-pinnable thread/DM gets 403/404, never 400 surface oracle!
    const pinProbePost = await callApi("/api/community/channels/th_pub/pins", {
      method: "POST",
      headers: headersFor("tok-outsider"),
      body: JSON.stringify({ messageId: "msg_bot_pii" }),
    })
    expect(pinProbePost.status).toBe(403)
    const pinProbeDel = await callApi("/api/community/channels/th_pub/pins/msg_bot_pii", {
      method: "DELETE",
      headers: headersFor("tok-outsider"),
    })
    expect(pinProbeDel.status).toBe(403)

    // M4: Bot-authenticated server members list masks hidden bot status too
    const botMembersRes = await callApi("/api/community/servers/resolve/members?server=HiddenSrv%235620", {
      headers: { authorization: `Bearer ${botRunnerKey}` },
    })
    expect(botMembersRes.status).toBe(200)
    const botMembersBody = (await botMembersRes.json()) as {
      members: Array<{ handle: string; status: { emoji: string | null; text: string } }>
    }
    const botSelfRow = botMembersBody.members.find((m) => m.handle === "StealthBot#6011")
    expect(botSelfRow?.status).toEqual({ emoji: preset.statusEmoji, text: preset.statusText })

    // Owner-only following-bots: owner sees own bot; admin/stranger see ZERO other users' bots
    const ownerFollowRes = await callApi("/api/community/servers/srv_hidden/following-bots", {
      headers: headersFor("tok-owner"),
    })
    expect(ownerFollowRes.status).toBe(200)
    const ownerFollowBody = (await ownerFollowRes.json()) as { channels: Record<string, Array<{ id: string }>> }
    expect(ownerFollowBody.channels.ch_pub?.map((b) => b.id)).toEqual(["bot_stealth"])

    const adminFollowRes = await callApi("/api/community/servers/srv_hidden/following-bots", {
      headers: headersFor("tok-admin"),
    })
    expect(adminFollowRes.status).toBe(200)
    expect(await adminFollowRes.json()).toEqual({ channels: {} })

    // Removed dead channel-level following-bots endpoint returns 404.
    const removedChannelFollow = await callApi("/api/community/channels/ch_pub/following-bots", {
      headers: headersFor("tok-owner"),
    })
    expect(removedChannelFollow.status).toBe(404)
  })

  it("closes Evan audit P0-1 (?serverId membership), P0-3 (Group DM WS), P1-6 (pins), and P1-7 (permissions/posters parity)", async () => {
    const preset = pickMaskedBotStatus("bot_stealth")
    const wsPayloads = (env as unknown as { __wsPayloads: Array<{ url: string; body: unknown }> }).__wsPayloads
    wsPayloads.length = 0

    // P0-1: Non-member of srv_open supplying ?serverId=srv_open MUST fail closed (masked human)!
    const spoofedRes = await callApi("/api/community/users/bot_stealth/profile?serverId=srv_open", {
      headers: headersFor("tok-outsider", { "x-alook-profile-runtime": "1" }),
    })
    expect(spoofedRes.status).toBe(200)
    const spoofedBody = (await spoofedRes.json()) as Record<string, unknown>
    expect(spoofedBody).toMatchObject({
      kind: "human",
      aboutMe: "",
      statusEmoji: preset.statusEmoji,
      statusText: preset.statusText,
    })
    expect(spoofedBody.runtime).toBeUndefined()
    expect(spoofedBody.ownerProfile).toBeUndefined()

    // P1-6: GET /channels/:id/pins in hidden server masks bot author profile!
    const pinAddRes = await callApi("/api/community/channels/ch_pub/pins", {
      method: "POST",
      headers: headersFor("tok-admin"),
      body: JSON.stringify({ messageId: "msg_bot_pii" }),
    })
    expect(pinAddRes.status).toBe(201)
    const pinsRes = await callApi("/api/community/channels/ch_pub/pins", {
      headers: headersFor("tok-stranger"),
    })
    expect(pinsRes.status).toBe(200)
    const pinsBody = (await pinsRes.json()) as {
      resources?: { profiles?: Array<Record<string, unknown>> }
      profiles?: Array<Record<string, unknown>>
    }
    const pinProfiles = pinsBody.resources?.profiles ?? pinsBody.profiles ?? []
    const pinBotProfile = pinProfiles.find((p) => p.id === "bot_stealth")
    expect(pinBotProfile).toBeDefined()
    expect(pinBotProfile?.kind).toBe("human")
    expect(pinBotProfile?.aboutMe).toBe("")
    expect(pinBotProfile?.statusEmoji).toBe(preset.statusEmoji)

    // P0-3: Group DM MESSAGE_CREATE masks bot profile in WS payload AND splitBotProfileAudience puts non-friend groupDmPeers in hiddenOnly!
    wsPayloads.length = 0
    const gdmSendRes = await callApi("/api/community/channels/resolve/messages", {
      method: "POST",
      headers: {
        authorization: `Bearer ${botRunnerKey}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ channel: "/.group/gdm12345", content: { text: "group dm hello" }, seenUpToSeq: 0 }),
    })
    const gdmSendBody = await gdmSendRes.text()
    expect(gdmSendRes.status, gdmSendBody).toBe(200)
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
      const putPermRes = await callApi("/api/community/channels/ch_pub/permissions/bot_stealth", {
        method: "PUT",
        headers: headersFor("tok-admin"),
        body: JSON.stringify({ permission: "read" }),
      })
      expect(putPermRes.status).toBe(200)
      wsPayloads.length = 0
      const delPermRes = await callApi("/api/community/channels/ch_pub/permissions/bot_stealth", {
        method: "DELETE",
        headers: headersFor("tok-admin"),
      })
      expect(delPermRes.status).toBe(200)
      const delWsText = JSON.stringify(wsPayloads)
      expect(delWsText).toContain("community:channel.permission.change")
      expect(delWsText).toContain('"permission":null')
      expect(delWsText).not.toContain('"permission":"none"')
    } finally {
      sqlite.prepare("UPDATE community_channel SET bot_default_permission = 'read' WHERE id = 'ch_pub'").run()
    }

    const addPosterRes = await callApi("/api/community/channels/ch_pub/posters", {
      method: "POST",
      headers: headersFor("tok-admin"),
      body: JSON.stringify({ userId: "bot_stealth" }),
    })
    expect(addPosterRes.status).toBe(201)
    const listPostersRes = await callApi("/api/community/channels/ch_pub/posters", {
      headers: headersFor("tok-admin"),
    })
    expect(listPostersRes.status).toBe(200)
    const postersBody = (await listPostersRes.json()) as {
      posters: Array<{ userId: string; kind: string }>
    }
    expect(postersBody.posters.find((p) => p.userId === "bot_stealth")?.kind).toBe("human")

    // Hidden bot with admin role must be rejected identically to a human admin on PUT /permissions & POST /posters (zero oracle!)
    sqlite.prepare("UPDATE community_server_member SET role = 'admin' WHERE server_id = 'srv_hidden' AND user_id = 'bot_stealth'").run()
    try {
      const adminBotPut = await callApi("/api/community/channels/ch_pub/permissions/bot_stealth", {
        method: "PUT",
        headers: headersFor("tok-admin"),
        body: JSON.stringify({ permission: "read" }),
      })
      expect(adminBotPut.status).toBe(400)
      const adminBotPoster = await callApi("/api/community/channels/ch_pub/posters", {
        method: "POST",
        headers: headersFor("tok-admin"),
        body: JSON.stringify({ userId: "bot_stealth" }),
      })
      expect(adminBotPoster.status).toBe(400)
    } finally {
      sqlite.prepare("UPDATE community_server_member SET role = 'member' WHERE server_id = 'srv_hidden' AND user_id = 'bot_stealth'").run()
    }
  })

  it("closes Claudette R1 P0-1..4, P1-Sec-1/3/5, P1-Contract-1, P1-Perf-3, and P2-1 regressions", async () => {
    const preset = pickMaskedBotStatus("bot_stealth")
    const wsPayloads = (env as unknown as { __wsPayloads: Array<{ url: string; body: unknown }> }).__wsPayloads
    const db = createDb(d1Wrap.d1)

    // P0-1 & P0-2: botDefaultPermission="none" keeps hidden bot in channel presence,
    // allows thread participant add (201), returns resultingPermission="write" on DELETE /permissions,
    // and creates 0 auto-preserved overrides for an admin-owned hidden bot!
    sqlite.prepare("DELETE FROM community_channel_member WHERE channel_id = 'ch_pub' AND user_id = 'bot_stealth'").run()
    sqlite.prepare("UPDATE community_channel SET bot_default_permission = 'write' WHERE id = 'ch_pub'").run()
    sqlite.prepare("UPDATE community_server_member SET role = 'admin' WHERE server_id = 'srv_hidden' AND user_id = 'owner_u'").run()
    try {
      const tightenRes = await callApi("/api/community/channels/ch_pub", {
        method: "PATCH",
        headers: headersFor("tok-admin"),
        body: JSON.stringify({ botDefaultPermission: "none" }),
      })
      expect(tightenRes.status).toBe(200)
      const permsAfterTighten = await callApi("/api/community/channels/ch_pub/permissions", {
        headers: headersFor("tok-admin"),
      })
      expect(permsAfterTighten.status).toBe(200)
      const permsJson = (await permsAfterTighten.json()) as {
        overrides: Array<{ userId: string }>
        readOnlyUserIds: string[]
        noAccessUserIds: string[]
      }
      expect(permsJson.overrides.some((p) => p.userId === "bot_stealth")).toBe(false)
      expect(permsJson.noAccessUserIds).not.toContain("bot_stealth")

      // P0-1: Presence & thread participant add treat hidden bot identically to humans!
      const chPresenceRes = await callApi("/api/community/channels/ch_pub/presence", {
        headers: headersFor("tok-admin"),
      })
      expect(chPresenceRes.status).toBe(200)
      const chPresence = (await chPresenceRes.json()) as { online: string[]; offline: string[] }
      expect([...chPresence.online, ...chPresence.offline]).toContain("bot_stealth")

      const addParticipantRes = await callApi("/api/community/channels/th_pub/participants", {
        method: "POST",
        headers: headersFor("tok-admin"),
        body: JSON.stringify({ userId: "bot_stealth" }),
      })
      expect(addParticipantRes.status).toBe(201)

      // P0-2: DELETE /permissions/:botId returns resultingPermission: "write" (human parity!)
      const setOverrideRes = await callApi("/api/community/channels/ch_pub/permissions/bot_stealth", {
        method: "PUT",
        headers: headersFor("tok-admin"),
        body: JSON.stringify({ permission: "read" }),
      })
      expect(setOverrideRes.status).toBe(200)
      const delOverrideRes = await callApi("/api/community/channels/ch_pub/permissions/bot_stealth", {
        method: "DELETE",
        headers: headersFor("tok-admin"),
      })
      expect(delOverrideRes.status).toBe(200)
      const delOverrideJson = (await delOverrideRes.json()) as { resultingPermission?: string }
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
    const gdmLeaveRes = await callApi("/api/community/channels/gdm_leave_2/members/outsider_u", {
      method: "DELETE",
      headers: headersFor("tok-outsider"),
    })
    expect(gdmLeaveRes.status).toBe(204)

    // P0-3: Hidden bot added to private channel without owner is silently gated from wake scope!
    const canWakeUnattended = await queries.communityMember.canBotReadWakeScope(db, "bot_stealth", {
      channelId: "ch_priv",
    })
    expect(canWakeUnattended).toBe(false)

    // P0-4: Invite preview avatar returns 200 for a hidden bot with unified /users/:id/avatar!
    const createdInvite = await queries.communityInvite.createInvite(db, {
      serverId: "srv_hidden",
      createdBy: "admin_u",
      maxUses: 10,
    })
    const invAvatarRes = await callApi(`/api/community/invites/${createdInvite.token}/avatars/bot_stealth`)
    expect(invAvatarRes.status).toBe(200)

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
    const gdmThSend = await callApi("/api/community/channels/resolve/messages", {
      method: "POST",
      headers: {
        authorization: `Bearer ${botRunnerKey}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        channel: "/.group/gdm12345/#99",
        content: { text: "gdm thread secret check" },
        seenUpToSeq: 0,
      }),
    })
    const gdmThSendBody = await gdmThSend.text()
    expect(gdmThSend.status, gdmThSendBody).toBe(200)
    const gdmThWs = JSON.stringify(wsPayloads)
    expect(gdmThWs).toContain("gdm thread secret check")
    expect(gdmThWs).not.toContain('"kind":"bot"')
    expect(gdmThWs).not.toContain("Secret CLI agent bio")
    const gdmThMembersRes = await callApi("/api/community/channels/gdm_th_1/members?relation=notify", {
      headers: headersFor("tok-outsider"),
    })
    expect(gdmThMembersRes.status).toBe(200)
    const gdmThMembersJson = (await gdmThMembersRes.json()) as {
      profiles: Array<{ id: string; kind?: string; aboutMe?: string; statusText?: string | null }>
    }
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
    const cascadeRes = await callApi("/api/community/channels/ch_priv_cascade/members/owner_u", {
      method: "DELETE",
      headers: headersFor("tok-admin"),
    })
    expect(cascadeRes.status).toBe(204)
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
    const botPendingRes = await callApi("/api/community/friends/pending", {
      headers: { authorization: `Bearer ${botRunnerKey}` },
    })
    expect(botPendingRes.status).toBe(200)
    const botPendingJson = (await botPendingRes.json()) as {
      pendingOutgoing: Array<{ userId: string; bio: string | null; statusEmoji: string | null; statusText: string | null }>
    }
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
    const botCliThMembersRes = await callApi(
      `/api/community/channels/resolve/members?ref=${encodeURIComponent("/.group/gdm12345/#99")}`,
      { headers: { authorization: `Bearer ${botRunnerKey}` } },
    )
    expect(botCliThMembersRes.status).toBe(200)
    const botCliThMembers = (await botCliThMembersRes.json()) as {
      members: Array<{ handle: string; status: { emoji: string; text: string } | null }>
    }
    const otherCliMember = botCliThMembers.members.find((m) => m.handle.startsWith("OtherBot#"))
    expect(otherCliMember).toBeDefined()
    expect(otherCliMember?.status?.text).not.toBe("Thinking...")
    expect(otherCliMember?.status?.emoji).toBe(pickMaskedBotStatus("bot_other").statusEmoji)

    // P1-Perf-3: PATCH /servers/:id/my-preferences hideMyBots toggle fans out ONLY to srv_hidden members (NOT outsider_u / srv_open-only peers)!
    wsPayloads.length = 0
    const toggleRes = await callApi("/api/community/servers/srv_hidden/my-preferences", {
      method: "PATCH",
      headers: headersFor("tok-owner"),
      body: JSON.stringify({ hideMyBots: false }),
    })
    expect(toggleRes.status).toBe(200)
    const togglePayloads = wsPayloads.map((p) => p.body as { userIds?: string[] })
    const allTargetedUsers = new Set(togglePayloads.flatMap((p) => p.userIds ?? []))
    expect(allTargetedUsers.has("admin_u")).toBe(true)
    expect(allTargetedUsers.has("stranger_u")).toBe(true)
    expect(allTargetedUsers.has("outsider_u")).toBe(false)
    // Restore hideMyBots=true
    await callApi("/api/community/servers/srv_hidden/my-preferences", {
      method: "PATCH",
      headers: headersFor("tok-owner"),
      body: JSON.stringify({ hideMyBots: true }),
    })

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
    const wsPayloads = (env as unknown as { __wsPayloads: Array<{ url: string; body: unknown }> }).__wsPayloads

    // R2-P0-1: Admin adds hidden bot (allowBotInPrivateWithoutOwner=false) to private channel ch_priv (201) and posts a message.
    sqlite.exec(`
      INSERT OR REPLACE INTO community_channel (id, server_id, category_id, name, type, topic, position, parent_channel_id, creator_id, message_count, archived, bot_default_permission, last_message_at, created_at)
      VALUES ('ch_priv_trap', 'srv_hidden', 'cat_priv', 'trap-room', 'text', '', 9, NULL, 'admin_u', 0, 0, 'write', '2026-12-16T00:00:00Z', '2026-12-16T00:00:00Z');
      INSERT OR REPLACE INTO community_channel_member (id, channel_id, user_id, relation, source, added_at)
      VALUES ('cm_trap_admin', 'ch_priv_trap', 'admin_u', 'access', 'added', '2026-12-16T00:00:00Z');
    `)
    const addBotTrap = await callApi("/api/community/channels/ch_priv_trap/members", {
      method: "POST",
      headers: headersFor("tok-admin"),
      body: JSON.stringify({ userId: "bot_stealth" }),
    })
    expect(addBotTrap.status).toBe(201)
    const addStrangerTrap = await callApi("/api/community/channels/ch_priv_trap/members", {
      method: "POST",
      headers: headersFor("tok-admin"),
      body: JSON.stringify({ userId: "stranger_u" }),
    })
    expect(addStrangerTrap.status).toBe(201)

    // R3-P0-1: GET /channels/ch_priv_trap/presence includes BOTH human stranger_u and unattended hidden bot_stealth
    // (zero presence oracle while bot message/inbox/history/list remain fail-closed!).
    const trapPresenceRes = await callApi("/api/community/channels/ch_priv_trap/presence", {
      headers: headersFor("tok-admin"),
    })
    expect(trapPresenceRes.status).toBe(200)
    const trapPresenceJson = (await trapPresenceRes.json()) as { online: string[]; offline: string[] }
    const trapPresenceUsers = new Set([...trapPresenceJson.online, ...trapPresenceJson.offline])
    expect(trapPresenceUsers.has("stranger_u")).toBe(true)
    expect(trapPresenceUsers.has("bot_stealth")).toBe(true)

    const trapMsgRes = await callApi("/api/community/channels/ch_priv_trap/messages", {
      method: "POST",
      headers: headersFor("tok-admin"),
      body: JSON.stringify({ content: "prompt-injection trap secret 7999" }),
    })
    expect(trapMsgRes.status).toBe(201)
    const trapMsgJson = (await trapMsgRes.json()) as { message: { id: string } }

    // 1. Bot inbox/pull returns 0 messages from unattended ch_priv_trap!
    const pullBlocked = await callApi("/api/community/users/me/inbox/pull", {
      method: "POST",
      headers: { authorization: `Bearer ${botRunnerKey}`, "content-type": "application/json" },
      body: JSON.stringify({}),
    })
    expect(pullBlocked.status).toBe(200)
    expect(await pullBlocked.text()).not.toContain("prompt-injection trap secret 7999")

    // 2. Bot GET /channels/ch_priv_trap/messages -> 403/404!
    const histBlocked = await callApi("/api/community/channels/ch_priv_trap/messages", {
      headers: { authorization: `Bearer ${botRunnerKey}` },
    })
    expect([403, 404]).toContain(histBlocked.status)

    // 3. Bot POST /channels/ch_priv_trap/messages -> 403/404!
    const sendBlocked = await callApi("/api/community/channels/ch_priv_trap/messages", {
      method: "POST",
      headers: { authorization: `Bearer ${botRunnerKey}`, "content-type": "application/json" },
      body: JSON.stringify({ channel: "/HiddenSrv#5620/trap-room", content: { text: "bot reply" }, seenUpToSeq: 0 }),
    })
    expect([403, 404]).toContain(sendBlocked.status)

    // 4. Bot GET /servers/resolve/channels?server=... omits ch_priv_trap!
    const listBlocked = await callApi(`/api/community/servers/resolve/channels?server=${encodeURIComponent("HiddenSrv#5620")}`, {
      headers: { authorization: `Bearer ${botRunnerKey}` },
    })
    expect(listBlocked.status).toBe(200)
    expect(await listBlocked.text()).not.toContain("trap-room")

    // Anti-oracle: Admin adding bot_stealth to a side thread inside ch_priv_trap STILL returns 201 (no 400 oracle)!
    sqlite.exec(`
      INSERT INTO community_channel (id, server_id, parent_channel_id, parent_message_id, name, type, creator_id, created_at)
      VALUES ('th_trap_1', 'srv_hidden', 'ch_priv_trap', '${trapMsgJson.message.id}', 'Trap Thread', 'thread', 'admin_u', '2026-12-16T00:00:00Z');
      INSERT INTO community_channel_member (id, channel_id, user_id, relation, added_at)
      VALUES ('cth_trap_admin', 'th_trap_1', 'admin_u', 'notify', '2026-12-16T00:00:00Z');
    `)
    const addTrapThreadRes = await callApi("/api/community/channels/th_trap_1/participants", {
      method: "POST",
      headers: headersFor("tok-admin"),
      body: JSON.stringify({ userId: "bot_stealth" }),
    })
    expect(addTrapThreadRes.status).toBe(201)

    // 5. Once owner_u joins ch_priv_trap, all 4 succeed!
    const addOwnerTrap = await callApi("/api/community/channels/ch_priv_trap/members", {
      method: "POST",
      headers: headersFor("tok-admin"),
      body: JSON.stringify({ userId: "owner_u" }),
    })
    expect(addOwnerTrap.status).toBe(201)

    const listAllowed = await callApi(`/api/community/servers/resolve/channels?server=${encodeURIComponent("HiddenSrv#5620")}`, {
      headers: { authorization: `Bearer ${botRunnerKey}` },
    })
    expect(listAllowed.status).toBe(200)
    expect(await listAllowed.text()).toContain("trap-room")

    const histAllowed = await callApi("/api/community/channels/ch_priv_trap/messages", {
      headers: { authorization: `Bearer ${botRunnerKey}` },
    })
    expect(histAllowed.status).toBe(200)
    expect(await histAllowed.text()).toContain("prompt-injection trap secret 7999")

    const pullAllowed = await callApi("/api/community/users/me/inbox/pull", {
      method: "POST",
      headers: { authorization: `Bearer ${botRunnerKey}`, "content-type": "application/json" },
      body: JSON.stringify({}),
    })
    expect(pullAllowed.status).toBe(200)
    expect(await pullAllowed.text()).toContain("prompt-injection trap secret 7999")

    const sendAllowed = await callApi("/api/community/channels/ch_priv_trap/messages", {
      method: "POST",
      headers: { authorization: `Bearer ${botRunnerKey}`, "content-type": "application/json" },
      body: JSON.stringify({ channel: "/HiddenSrv#5620/trap-room", content: { text: "owner present reply" }, seenUpToSeq: 1 }),
    })
    expect(sendAllowed.status).toBe(200)

    // R2-P1-1: Toggling hideMyBots: true in srv_hidden sends kind:"human" ONLY to hiddenOnly members (NOT owner_u, friend_u, or srv_open co-members)!
    sqlite.exec(`
      INSERT OR IGNORE INTO user (id, name, discriminator, email, "isBot", "emailVerified", "avatarVersion", "createdAt", "updatedAt")
      VALUES ('srv_hidden_only_u', 'HiddenOnlyUser', '7701', 'hiddenonly@example.com', 0, 1, 0, '2026-12-16T00:00:00Z', '2026-12-16T00:00:00Z');
      INSERT OR IGNORE INTO community_server_member (id, server_id, user_id, role, joined_at)
      VALUES ('sm_honly', 'srv_hidden', 'srv_hidden_only_u', 'member', '2026-12-16T00:00:00Z');
    `)
    await callApi("/api/community/servers/srv_hidden/my-preferences", {
      method: "PATCH",
      headers: headersFor("tok-owner"),
      body: JSON.stringify({ hideMyBots: false }),
    })
    wsPayloads.length = 0
    const reHideRes = await callApi("/api/community/servers/srv_hidden/my-preferences", {
      method: "PATCH",
      headers: headersFor("tok-owner"),
      body: JSON.stringify({ hideMyBots: true }),
    })
    expect(reHideRes.status).toBe(200)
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
    const hiddenReadGet = await callApi("/api/community/channels/ch_bot_read/messages", {
      headers: { authorization: `Bearer ${botRunnerKey}` },
    })
    expect(hiddenReadGet.status).toBe(200)
    const hiddenReadPost = await callApi("/api/community/channels/resolve/messages", {
      method: "POST",
      headers: { authorization: `Bearer ${botRunnerKey}`, "content-type": "application/json" },
      body: JSON.stringify({ channel: "/HiddenSrv#5620/bot-readonly", content: { text: "hidden can write read-ch" }, seenUpToSeq: 0 }),
    })
    expect(hiddenReadPost.status).toBe(200)
    const hiddenNoneGet = await callApi("/api/community/channels/ch_bot_none/messages", {
      headers: { authorization: `Bearer ${botRunnerKey}` },
    })
    expect(hiddenNoneGet.status).toBe(200)
    const hiddenNonePost = await callApi("/api/community/channels/resolve/messages", {
      method: "POST",
      headers: { authorization: `Bearer ${botRunnerKey}`, "content-type": "application/json" },
      body: JSON.stringify({ channel: "/HiddenSrv#5620/bot-none", content: { text: "hidden can write none-ch" }, seenUpToSeq: 0 }),
    })
    expect(hiddenNonePost.status).toBe(200)

    // Flip hide_my_bots=0 -> visible bot gets 403 on botDefaultPermission='read' and 404 on 'none'!
    await callApi("/api/community/servers/srv_hidden/my-preferences", {
      method: "PATCH",
      headers: headersFor("tok-owner"),
      body: JSON.stringify({ hideMyBots: false }),
    })
    try {
      const visibleReadPost = await callApi("/api/community/channels/resolve/messages", {
        method: "POST",
        headers: { authorization: `Bearer ${botRunnerKey}`, "content-type": "application/json" },
        body: JSON.stringify({ channel: "/HiddenSrv#5620/bot-readonly", content: { text: "visible blocked" }, seenUpToSeq: 1 }),
      })
      expect(visibleReadPost.status).toBe(403)
      const visibleNoneGet = await callApi("/api/community/channels/ch_bot_none/messages", {
        headers: { authorization: `Bearer ${botRunnerKey}` },
      })
      expect(visibleNoneGet.status).toBe(404)
    } finally {
      await callApi("/api/community/servers/srv_hidden/my-preferences", {
        method: "PATCH",
        headers: headersFor("tok-owner"),
        body: JSON.stringify({ hideMyBots: true }),
      })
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
    const addBotSecret = await callApi("/api/community/channels/ch_priv_secret/members", {
      method: "POST",
      headers: headersFor("tok-stranger"),
      body: JSON.stringify({ userId: "bot_stealth" }),
    })
    expect(addBotSecret.status).toBe(201)
    const secretPost = await callApi("/api/community/channels/ch_priv_secret/messages", {
      method: "POST",
      headers: headersFor("tok-stranger"),
      body: JSON.stringify({ content: "boardroom secret 4242" }),
    })
    expect(secretPost.status).toBe(201)

    // 1) R5-P0-1 3-step self-toggle attack:
    //    Step 1: owner_u calls PATCH { hideMyBots: false, allowBotInPrivateWithoutOwner: true } -> 200
    const step1 = await callApi("/api/community/servers/srv_hidden/my-preferences", {
      method: "PATCH",
      headers: headersFor("tok-owner"),
      body: JSON.stringify({ hideMyBots: false, allowBotInPrivateWithoutOwner: true }),
    })
    expect(step1.status).toBe(200)
    //    Step 2: owner_u calls GET /my-preferences -> unattendedPrivateChannels MUST be [] (zero channel-name disclosure!)
    const step2 = await callApi("/api/community/servers/srv_hidden/my-preferences", {
      headers: headersFor("tok-owner"),
    })
    expect(step2.status).toBe(200)
    expect(((await step2.json()) as { unattendedPrivateChannels: unknown[] }).unattendedPrivateChannels).toEqual([])
    //    Step 3: owner_u calls PATCH { allowBotInPrivateWithoutOwner: false } -> 200, joinedChannels: [] (zero uninvited auto-join!)
    const step3 = await callApi("/api/community/servers/srv_hidden/my-preferences", {
      method: "PATCH",
      headers: headersFor("tok-owner"),
      body: JSON.stringify({ allowBotInPrivateWithoutOwner: false }),
    })
    expect(step3.status).toBe(200)
    expect(((await step3.json()) as { joinedChannels: unknown[] }).joinedChannels).toEqual([])

    // 2) owner_u STILL gets 403 reading ch_priv_secret AND bot_stealth is re-quarantined!
    const ownerReadSecret = await callApi("/api/community/channels/ch_priv_secret/messages", {
      headers: headersFor("tok-owner"),
    })
    expect(ownerReadSecret.status).toBe(403)
    const botHistQuarantined = await callApi("/api/community/channels/ch_priv_secret/messages", {
      headers: { authorization: `Bearer ${botRunnerKey}` },
    })
    expect([403, 404]).toContain(botHistQuarantined.status)
    const botSendQuarantined = await callApi("/api/community/channels/resolve/messages", {
      method: "POST",
      headers: { authorization: `Bearer ${botRunnerKey}`, "content-type": "application/json" },
      body: JSON.stringify({ channel: "/HiddenSrv#5620/executive-m-and-a", content: { text: "probe" }, seenUpToSeq: 0 }),
    })
    expect([403, 404]).toContain(botSendQuarantined.status)
    const botPullQuarantined = await callApi("/api/community/users/me/inbox/pull", {
      method: "POST",
      headers: { authorization: `Bearer ${botRunnerKey}`, "content-type": "application/json" },
      body: JSON.stringify({}),
    })
    expect(botPullQuarantined.status).toBe(200)
    expect(await botPullQuarantined.text()).not.toContain("boardroom secret 4242")

    // Restore hideMyBots: true before Maia P0-2 assertions
    await callApi("/api/community/servers/srv_hidden/my-preferences", {
      method: "PATCH",
      headers: headersFor("tok-owner"),
      body: JSON.stringify({ hideMyBots: true }),
    })

    // Maia P0-2(a): stranger_u leaves private [stranger_u, hidden bot_stealth] -> uninvited admin_u MUST NOT become creator_id and gets 403!
    const strangerLeave = await callApi("/api/community/channels/ch_priv_secret/members/stranger_u", {
      method: "DELETE",
      headers: headersFor("tok-stranger"),
    })
    expect(strangerLeave.status).toBe(204)
    const creatorRow = sqlite
      .prepare("SELECT creator_id AS creatorId FROM community_channel WHERE id = 'ch_priv_secret'")
      .get() as { creatorId: string | null }
    expect(creatorRow.creatorId).toBeNull()
    const adminReadSecret = await callApi("/api/community/channels/ch_priv_secret/messages", {
      headers: headersFor("tok-admin"),
    })
    expect(adminReadSecret.status).toBe(403)

    // Maia P0-2(b): owner_u (hide_my_bots=1, allow_bot_in_private_without_owner=0) leaves private [owner_u, own bot_stealth] -> 409 and neither user removed!
    sqlite.exec(`
      INSERT OR REPLACE INTO community_channel (id, server_id, category_id, name, type, topic, position, parent_channel_id, creator_id, message_count, archived, bot_default_permission, last_message_at, created_at)
      VALUES ('ch_priv_ownbot', 'srv_hidden', 'cat_priv', 'owner-only-room', 'text', '', 13, NULL, 'owner_u', 0, 0, 'write', '2026-12-16T00:00:00Z', '2026-12-16T00:00:00Z');
      INSERT OR REPLACE INTO community_channel_member (id, channel_id, user_id, relation, source, added_at)
      VALUES ('cm_own_owner', 'ch_priv_ownbot', 'owner_u', 'access', 'added', '2026-12-16T00:00:00Z'),
             ('cm_own_bot', 'ch_priv_ownbot', 'bot_stealth', 'access', 'added', '2026-12-16T00:00:00Z');
    `)
    const ownerLeaveOwnBot = await callApi("/api/community/channels/ch_priv_ownbot/members/owner_u", {
      method: "DELETE",
      headers: headersFor("tok-owner"),
    })
    expect(ownerLeaveOwnBot.status).toBe(409)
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

    const assertBotProfileMasked = (profiles: Array<Record<string, unknown>>, label: string) => {
      const botProfile = profiles.find((p) => p.id === "bot_stealth")
      expect(botProfile, `${label}: bot_stealth profile present`).toBeDefined()
      expect(botProfile, `${label}: masked human fields`).toMatchObject({
        id: "bot_stealth",
        kind: "human",
        aboutMe: "",
        avatar: "/api/community/users/bot_stealth/avatar?v=3",
        statusEmoji: preset.statusEmoji,
        statusText: preset.statusText,
      })
      expect(botProfile?.ownerUserId, `${label}: no ownerUserId`).toBeUndefined()
      expect(botProfile?.botRuntime, `${label}: no botRuntime`).toBeUndefined()
    }

    // 1a. GET /channels/gdm12345/messages masks non-friend bot even with shared open server AND executes 0 server-member lookups!
    d1Wrap.sqlLog.length = 0
    const gdmMsgsRes = await callApi("/api/community/channels/gdm12345/messages", {
      headers: headersFor("tok-outsider"),
    })
    expect(gdmMsgsRes.status).toBe(200)
    const gdmMsgsBody = (await gdmMsgsRes.json()) as { profiles: Array<Record<string, unknown>> }
    assertBotProfileMasked(gdmMsgsBody.profiles, "GET /channels/gdm12345/messages")
    const serverMemberVisibilityQueriesOnGdm = d1Wrap.sqlLog.filter(
      (s) => s.includes('from "community_server_member"') || s.includes("FROM community_server_member"),
    )
    expect(serverMemberVisibilityQueriesOnGdm).toHaveLength(0)

    // 1b. GET /channels/gdm12345/messages?entry=1 (conversation-entry) masks non-friend bot!
    const gdmEntryRes = await callApi("/api/community/channels/gdm12345/messages?entry=1", {
      headers: headersFor("tok-outsider"),
    })
    expect(gdmEntryRes.status).toBe(200)
    const gdmEntryBody = (await gdmEntryRes.json()) as {
      profiles: Array<Record<string, unknown>>
    }
    assertBotProfileMasked(gdmEntryBody.profiles, "GET /channels/gdm12345/messages?entry=1")

    // 1c. GET /messages/msg_gdm_bot_1 masks non-friend bot!
    const gdmItemRes = await callApi("/api/community/messages/msg_gdm_bot_1", {
      headers: headersFor("tok-outsider"),
    })
    expect(gdmItemRes.status).toBe(200)
    const gdmItemBody = (await gdmItemRes.json()) as { profiles: Array<Record<string, unknown>> }
    assertBotProfileMasked(gdmItemBody.profiles, "GET /messages/msg_gdm_bot_1")

    // 1d. Group DM side-thread (serverId: null, type: 'thread') masks non-friend bot on message history & entry!
    const gdmThRes = await callApi("/api/community/channels/gdm_th_egress/messages", {
      headers: headersFor("tok-outsider"),
    })
    expect(gdmThRes.status).toBe(200)
    const gdmThBody = (await gdmThRes.json()) as { profiles: Array<Record<string, unknown>> }
    assertBotProfileMasked(gdmThBody.profiles, "GET /channels/gdm_th_egress/messages")

    const gdmThEntryRes = await callApi("/api/community/channels/gdm_th_egress/messages?entry=1", {
      headers: headersFor("tok-outsider"),
    })
    expect(gdmThEntryRes.status).toBe(200)
    const gdmThEntryBody = (await gdmThEntryRes.json()) as {
      profiles: Array<Record<string, unknown>>
    }
    assertBotProfileMasked(gdmThEntryBody.profiles, "GET /channels/gdm_th_egress/messages?entry=1")

    // 2. POST /users/me/group-dms + projectGroupDmConversation fail-closed masking for non-friends!
    sqlite.exec(`
      INSERT OR REPLACE INTO community_friendship (id, requester_id, addressee_id, status, created_at, updated_at)
      VALUES ('fr_owner_outsider', 'owner_u', 'outsider_u', 'accepted', '2026-12-16T00:00:00Z', '2026-12-16T00:00:00Z');
    `)
    const createGroupRes = await callApi("/api/community/users/me/group-dms", {
      method: "POST",
      headers: headersFor("tok-owner"),
      body: JSON.stringify({ memberIds: ["outsider_u", "bot_stealth"], name: "Stealth Group" }),
    })
    expect(createGroupRes.status).toBe(201)
    const createdGroupBody = (await createGroupRes.json()) as {
      conversation: {
        id: string
        memberPreviews: Array<Record<string, unknown>>
      }
    }
    // Owner sees own bot in creation response.
    expect(
      createdGroupBody.conversation.memberPreviews.find((p) => p.id === "bot_stealth"),
    ).toMatchObject({ id: "bot_stealth", kind: "bot", ownedByViewer: true })

    // Direct gateway projection for non-friend outsider_u MUST mask bot_stealth (never fail-open!).
    const gdmDb = createDb(env.DB)
    const gdmRowsForOutsider = await queries.communityGroupDm.listGroupDMs(gdmDb, "outsider_u")
    const createdRowForOutsider = gdmRowsForOutsider.find(
      (g) => g.id === createdGroupBody.conversation.id,
    )
    expect(createdRowForOutsider).toBeDefined()
    const projectedForOutsider = await createActorEgress(gdmDb, "outsider_u").projectGroupDmConversation(
      createdRowForOutsider!,
    )
    assertBotProfileMasked(
      projectedForOutsider.memberPreviews as unknown as Array<Record<string, unknown>>,
      "projectGroupDmConversation(outsider_u)",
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
    const postersAdminRes = await callApi("/api/community/channels/ch_pub/posters", {
      headers: headersFor("tok-admin"),
    })
    expect(postersAdminRes.status).toBe(200)
    const postersAdmin = (await postersAdminRes.json()) as {
      posters: Array<{ userId: string; kind: string }>
    }
    expect(postersAdmin.posters.find((p) => p.userId === "bot_stealth")?.kind).toBe("human")

    const postersOwnerRes = await callApi("/api/community/channels/ch_pub/posters", {
      headers: headersFor("tok-owner"),
    })
    expect(postersOwnerRes.status).toBe(200)
    const postersOwner = (await postersOwnerRes.json()) as {
      posters: Array<{ userId: string; kind: string }>
    }
    expect(postersOwner.posters.find((p) => p.userId === "bot_stealth")?.kind).toBe("bot")

    const postersOpenRes = await callApi("/api/community/channels/ch_open/posters", {
      headers: headersFor("tok-outsider"),
    })
    expect(postersOpenRes.status).toBe(200)
    const postersOpen = (await postersOpenRes.json()) as {
      posters: Array<{ userId: string; kind: string }>
    }
    expect(postersOpen.posters.find((p) => p.userId === "bot_stealth")?.kind).toBe("bot")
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
    const gdmPinsRes = await callApi("/api/community/channels/gdm12345/pins", {
      headers: headersFor("tok-outsider"),
    })
    expect(gdmPinsRes.status).toBe(200)
    const gdmPinsBody = (await gdmPinsRes.json()) as {
      resources?: { profiles?: Array<Record<string, unknown>> }
    }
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

    // 2a. Non-friend human replies to hidden bot in 1:1 DM -> bot_stealth MUST be masked!
    const dmNonFriendReplyCore = await loadCommittedMessageCore(db, "msg_dm_os_reply", { joinedParticipantUserIds: [] })
    const dmNonFriendReplyHydrated = await hydrateBrowserMessage(db, dmNonFriendReplyCore, BUSINESS_SCHEMA_VERSION)
    const dmNonFriendBot = dmNonFriendReplyHydrated.messageEvent.profiles.find((p) => p.id === "bot_stealth")
    expect(dmNonFriendBot).toMatchObject({ id: "bot_stealth", kind: "human", aboutMe: "" })
    expect(dmNonFriendBot?.ownerUserId).toBeUndefined()

    // 2b. Bot sends message in 1:1 DM with NO distinct peer in contentUserIds -> fails closed (masked)!
    const dmOrphanBotCore = await loadCommittedMessageCore(db, "msg_dm_os_bot", { joinedParticipantUserIds: [] })
    const dmOrphanBotHydrated = await hydrateBrowserMessage(
      db,
      { ...dmOrphanBotCore, contentUserIds: ["bot_stealth"] },
      BUSINESS_SCHEMA_VERSION,
    )
    const dmOrphanBot = dmOrphanBotHydrated.messageEvent.profiles.find((p) => p.id === "bot_stealth")
    expect(dmOrphanBot).toMatchObject({ id: "bot_stealth", kind: "human", aboutMe: "" })
    expect(dmOrphanBot?.ownerUserId).toBeUndefined()

    // 2c. Human B (non-friend) mentions Human A's hidden bot in A<->B 1:1 DM -> shared frame MUST mask bot_stealth!
    const dmHhCore = await loadCommittedMessageCore(db, "msg_dm_hh_mention", { joinedParticipantUserIds: [] })
    const dmHhHydrated = await hydrateBrowserMessage(db, dmHhCore, BUSINESS_SCHEMA_VERSION)
    const dmHhBot = dmHhHydrated.messageEvent.profiles.find((p) => p.id === "bot_stealth")
    expect(dmHhBot).toMatchObject({ id: "bot_stealth", kind: "human", aboutMe: "" })
    expect(dmHhBot?.ownerUserId).toBeUndefined()

    // 2d. Owner replies to own bot in owner<->ownBot 1:1 DM -> own bot stays revealed!
    const dmOwnerCore = await loadCommittedMessageCore(db, "msg_dm_ow_reply", { joinedParticipantUserIds: [] })
    const dmOwnerHydrated = await hydrateBrowserMessage(db, dmOwnerCore, BUSINESS_SCHEMA_VERSION)
    expect(dmOwnerHydrated.messageEvent.profiles.find((p) => p.id === "bot_stealth")).toMatchObject({
      id: "bot_stealth",
      kind: "bot",
      ownerUserId: "owner_u",
    })

    // 2e. Non-server non-DM broadcast scope always fails closed (masks hidden bots as kind: "human")
    const wtCore = await loadCommittedMessageCore(db, "msg_wt_owner_reply", { joinedParticipantUserIds: [] })
    const wtHydrated = await hydrateBrowserMessage(db, wtCore, BUSINESS_SCHEMA_VERSION)
    const wtHiddenBot = wtHydrated.messageEvent.profiles.find((p) => p.id === "bot_stealth_2")
    expect(wtHiddenBot).toMatchObject({ id: "bot_stealth_2", kind: "human", aboutMe: "" })
    expect(wtHiddenBot?.ownerUserId).toBeUndefined()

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
    const wsPayloads = (env as unknown as {
      __wsPayloads: Array<{ url: string; body: unknown }>
    }).__wsPayloads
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

    const removeRes = await callApi("/api/community/channels/ch_priv_nocasc/members/owner_u", {
      method: "DELETE",
      headers: headersFor("tok-admin"),
    })
    expect(removeRes.status).toBe(204)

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
    const wsPayloads = (env as unknown as {
      __wsPayloads: Array<{ url: string; body: unknown }>
    }).__wsPayloads
    const orphanPreset = pickMaskedBotStatus("bot_orphan")

    // owner_orphan_u is NOT a member of srv_open, so bot_orphan has no ownerMember row there.
    sqlite.exec(`
      INSERT OR REPLACE INTO user (
        id, name, email, "emailVerified", image, "avatarVersion", "avatarObjectKey",
        "createdAt", "updatedAt", discriminator, "isBot", "ownerUserId", "deletedAt"
      ) VALUES
        (
          'owner_orphan_u', 'OrphanOwner', 'orphan-owner@hmb.test', 1, NULL, 0, NULL,
          '${oldIso}', '${oldIso}', '1099', 0, NULL, NULL
        ),
        (
          'bot_orphan', 'OrphanBot', 'bot-orphan@bots.alook.local', 1, NULL, 0, NULL,
          '${oldIso}', '${oldIso}', '6099', 1, 'owner_orphan_u', NULL
        );
      INSERT OR REPLACE INTO community_user_profile (user_id, about_me, status_emoji, status_text)
      VALUES ('bot_orphan', 'Orphan secret bio', '🤖', 'Running orphan');
      INSERT OR REPLACE INTO community_machine (
        id, user_id, display_name, hostname, platform, arch, status, last_seen_at, created_at, updated_at
      ) VALUES (
        'm-orphan', 'owner_orphan_u', 'OrphanMac', 'orphan.local', 'darwin', 'arm64',
        'online', '${nowIso}', '${oldIso}', '${nowIso}'
      );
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

    const issuedOrphan = await queries.communityMachine.mintAgentRunnerKey(db, {
      userId: "owner_orphan_u",
      machineId: "m-orphan",
      agentId: "bot_orphan",
    })

    // 1. Identity & error surfaces mask orphan bot as human (user-profile, members, promote error).
    for (const tok of ["tok-admin", "tok-stranger"]) {
      const profileRes = await callApi("/api/community/users/bot_orphan/profile?serverId=srv_open", {
        headers: headersFor(tok),
      })
      expect(profileRes.status).toBe(200)
      expect(await profileRes.json()).toMatchObject({
        id: "bot_orphan",
        kind: "human",
        aboutMe: "",
        statusEmoji: orphanPreset.statusEmoji,
        statusText: orphanPreset.statusText,
      })
    }

    const membersRes = await callApi("/api/community/servers/srv_open/members", {
      headers: headersFor("tok-admin"),
    })
    expect(membersRes.status).toBe(200)
    const membersBody = (await membersRes.json()) as { members: Array<Record<string, unknown>> }
    const orphanMemberRow = membersBody.members.find((m) => m.userId === "bot_orphan")
    expect(orphanMemberRow).toBeDefined()
    expect(orphanMemberRow?.isBot).toBeUndefined()
    expect(orphanMemberRow?.statusEmoji).toBe(orphanPreset.statusEmoji)

    const promoteRes = await callApi("/api/community/servers/srv_open/members/sm_open_orphan", {
      method: "PATCH",
      headers: headersFor("tok-admin"),
      body: JSON.stringify({ role: "admin" }),
    })
    expect(promoteRes.status).toBe(400)
    const promoteText = await promoteRes.text()
    expect(promoteText).toContain("cannot promote this member to admin")
    expect(promoteText.toLowerCase()).not.toContain("bot")

    // 2. Permission & SQL readability twins fail closed (effectiveIsBot = true, zero hidden-bot bypass).
    // 2a. channel-readable-sql + HTTP read/write gates deny orphan bot on bot_default_permission = 'none'/'read'.
    const readableBySql = await queries.communityChannel.filterChannelReadableUserIds(
      db,
      "ch_open_none",
      ["admin_u", "bot_orphan"],
    )
    expect(readableBySql).toEqual(["admin_u"])

    const orphanReadNoneRes = await callApi("/api/community/channels/ch_open_none/messages", {
      headers: { authorization: `Bearer ${issuedOrphan.runnerKey}` },
    })
    expect(orphanReadNoneRes.status).toBe(404)

    const orphanWriteNoneRes = await callApi("/api/community/channels/resolve/messages", {
      method: "POST",
      headers: {
        authorization: `Bearer ${issuedOrphan.runnerKey}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        channel: "/OpenSrv#5621/open-no-bots",
        content: { text: "orphan none write attempt" },
        seenUpToSeq: 0,
      }),
    })
    expect(orphanWriteNoneRes.status).toBe(404)

    const orphanWriteReadRes = await callApi("/api/community/channels/resolve/messages", {
      method: "POST",
      headers: {
        authorization: `Bearer ${issuedOrphan.runnerKey}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        channel: "/OpenSrv#5621/open-read-bots",
        content: { text: "orphan write bypass attempt" },
        seenUpToSeq: 0,
      }),
    })
    expect(orphanWriteReadRes.status).toBe(403)

    // 2b. channel-posters.ts SQL twin matches channel-readable-sql (excludes orphan bot when botDefault='none').
    const readableMemberIds = await queries.communityChannel.listReadableServerChannelMemberUserIds(
      db,
      "srv_open",
      "ch_open_none",
      "none",
    )
    expect(readableMemberIds).toContain("admin_u")
    expect(readableMemberIds).not.toContain("bot_orphan")

    // 2c. channel.ts listServerChannelPermissionStates + GET /permissions classify orphan bot as noAccess/readOnly.
    const nonePermsRes = await callApi("/api/community/channels/ch_open_none/permissions", {
      headers: headersFor("tok-admin"),
    })
    expect(nonePermsRes.status).toBe(200)
    const nonePerms = (await nonePermsRes.json()) as { noAccessUserIds: string[] }
    expect(nonePerms.noAccessUserIds).toContain("bot_orphan")

    const readPermsRes = await callApi("/api/community/channels/ch_open_read/permissions", {
      headers: headersFor("tok-admin"),
    })
    expect(readPermsRes.status).toBe(200)
    const readPerms = (await readPermsRes.json()) as { readOnlyUserIds: string[] }
    expect(readPerms.readOnlyUserIds).toContain("bot_orphan")

    // 2d. access-and-pins.ts clear override reverts orphan bot to resultingPermission="none" (fail-closed).
    const putOrphanPerm = await callApi("/api/community/channels/ch_open_none/permissions/bot_orphan", {
      method: "PUT",
      headers: headersFor("tok-admin"),
      body: JSON.stringify({ permission: "read" }),
    })
    expect(putOrphanPerm.status).toBe(200)
    wsPayloads.length = 0
    const delOrphanPerm = await callApi("/api/community/channels/ch_open_none/permissions/bot_orphan", {
      method: "DELETE",
      headers: headersFor("tok-admin"),
    })
    expect(delOrphanPerm.status).toBe(200)
    expect(await delOrphanPerm.json()).toMatchObject({
      ok: true,
      channelId: "ch_open_none",
      userId: "bot_orphan",
      permission: null,
      resultingPermission: "none",
    })
    expect(JSON.stringify(wsPayloads)).toContain('"permission":"none"')
  })
})
