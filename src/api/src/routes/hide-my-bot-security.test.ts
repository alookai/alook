import type { DatabaseSync, SQLInputValue } from "node:sqlite"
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
const RUNTIME_HDR = { "x-alook-profile-runtime": "1" }
const STEALTH_AVATAR = "/api/community/users/bot_stealth/avatar?v=3"
type Obj = Record<string, unknown>

describe("Hide My Bots end-to-end API security & red-team regression suite", () => {
  let sqlite: DatabaseSync
  let d1Wrap: { d1: D1Database; sqlLog: string[] }
  let env: ApiEnv
  let botRunnerKey: string

  const nowMs = Date.now()
  const nowIso = new Date(nowMs).toISOString()
  const oldIso = new Date(nowMs - 3_600_000).toISOString()
  const futureIso = new Date(nowMs + 30 * 86_400_000).toISOString()
  const T_DEC16 = "2026-12-16T00:00:00Z"

  const signCookie = (token: string) => signBetterAuthSessionCookie(token, TEST_SECRET)
  const headersFor = (token: string, extra?: Record<string, string>) => ({
    cookie: signCookie(token),
    origin: "http://localhost:3000",
    "content-type": "application/json",
    [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
    ...extra,
  })
  const communityPath = (path: string) => (path.startsWith("/api/") ? path : `/api/community${path}`)

  const callApi = async (path: string, init?: RequestInit) => {
    const bg: Promise<unknown>[] = []
    const ctx = {
      waitUntil: (p: Promise<unknown>) => {
        bg.push(p)
      },
      passThroughOnException: () => {},
    } as unknown as ExecutionContext
    const res = await app.fetch(new Request(`http://localhost:3000${communityPath(path)}`, init), env, ctx)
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

  const botSend = (channel: string, text: string, seenUpToSeq = 0, key = botRunnerKey) =>
    botReq("/channels/resolve/messages", "POST", { channel, content: { text }, seenUpToSeq }, key)

  const expectJson = async <T = Obj>(res: Response, status = 200): Promise<T> => {
    expect(res.status).toBe(status)
    return (await res.json()) as T
  }
  const humanJson = async <T = Obj>(
    token: string,
    path: string,
    method = "GET",
    body?: unknown,
    status = 200,
    extra?: Record<string, string>,
  ) => expectJson<T>(await humanReq(token, path, method, body, extra), status)
  const humanStatus = async (
    token: string,
    path: string,
    status: number,
    method = "GET",
    body?: unknown,
    extra?: Record<string, string>,
  ) => {
    const res = await humanReq(token, path, method, body, extra)
    expect(res.status).toBe(status)
    return res
  }
  const botJson = async <T = Obj>(path: string, method = "GET", body?: unknown, status = 200, key = botRunnerKey) =>
    expectJson<T>(await botReq(path, method, body, key), status)

  const getWsPayloads = () =>
    (env as unknown as { __wsPayloads: Array<{ url: string; body: unknown }> }).__wsPayloads
  const extractWsEvents = (type?: string) =>
    getWsPayloads()
      .map((p) => (typeof p.body === "string" ? JSON.parse(p.body) : p.body) as Obj)
      .map((b) => (b.payload ?? b.message ?? b) as Obj)
      .filter((e) => !type || e?.type === type)
  const countServerMemberQueries = () =>
    d1Wrap.sqlLog.filter(
      (s) => s.includes('from "community_server_member"') || s.includes("FROM community_server_member"),
    )

  const patchPrefs = (body: Obj, serverId = "srv_hidden", token = "tok-owner") =>
    humanReq(token, `/servers/${serverId}/my-preferences`, "PATCH", body)
  const setHideMyBots = (hideMyBots: boolean) => patchPrefs({ hideMyBots })
  const getProfile = (token: string, userId: string, serverId?: string, extra?: Record<string, string>) =>
    humanJson(
      token,
      `/users/${userId}/profile${serverId ? `?serverId=${serverId}` : ""}`,
      "GET",
      undefined,
      200,
      extra,
    )

  const sqlRun = (q: string, ...params: SQLInputValue[]) => sqlite.prepare(q).run(...params)
  const delWhere = (table: string, col: string, ...vals: SQLInputValue[]) =>
    sqlRun(`DELETE FROM ${table} WHERE ${col} IN (${vals.map(() => "?").join(", ")})`, ...vals)
  const seedUser = (
    id: string,
    name: string,
    disc: string,
    opts?: {
      email?: string
      image?: string | null
      avatarVersion?: number
      avatarObjectKey?: string | null
      isBot?: number
      ownerUserId?: string | null
      stamp?: string
    },
  ) => {
    const stamp = opts?.stamp ?? oldIso
    const isBot = opts?.isBot ?? 0
    const email = opts?.email ?? `${id}@${isBot ? "bots.alook.local" : "hmb.test"}`
    sqlRun(
      `INSERT OR REPLACE INTO user
        (id, name, email, emailVerified, image, avatarVersion, avatarObjectKey,
         createdAt, updatedAt, discriminator, isBot, ownerUserId, deletedAt)
       VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
      id, name, email, opts?.image ?? null, opts?.avatarVersion ?? 0,
      opts?.avatarObjectKey ?? null, stamp, stamp, disc, isBot, opts?.ownerUserId ?? null,
    )
  }
  const seedProfile = (
    userId: string,
    aboutMe: string,
    emoji: string,
    text: string,
    bannerColor: string | null = null,
  ) =>
    sqlRun(
      `INSERT OR REPLACE INTO community_user_profile
        (user_id, about_me, banner_color, status_emoji, status_text)
       VALUES (?, ?, ?, ?, ?)`,
      userId, aboutMe, bannerColor, emoji, text,
    )
  const seedSrvMember = (
    id: string,
    serverId: string,
    userId: string,
    opts?: { role?: string; hide?: number; allowPriv?: number; stamp?: string },
  ) =>
    sqlRun(
      `INSERT OR REPLACE INTO community_server_member
        (id, server_id, user_id, role, hide_my_bots, allow_bot_in_private_without_owner, joined_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      id, serverId, userId, opts?.role ?? "member", opts?.hide ?? 1, opts?.allowPriv ?? 0, opts?.stamp ?? oldIso,
    )
  const seedChan = (
    id: string,
    opts: {
      serverId?: string | null
      catId?: string | null
      name?: string | null
      type?: string
      pos?: number
      parentId?: string | null
      parentMsgId?: string | null
      creatorId?: string
      count?: number
      archived?: number
      botPerm?: string
      lastAt?: string | null
      stamp?: string
    } = {},
  ) =>
    sqlRun(
      `INSERT OR REPLACE INTO community_channel
        (id, server_id, category_id, name, type, topic, position, parent_channel_id, parent_message_id,
         creator_id, message_count, archived, bot_default_permission, last_message_at, created_at)
       VALUES (?, ?, ?, ?, ?, '', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      opts.serverId ?? null,
      opts.catId ?? null,
      opts.name === undefined ? "" : opts.name,
      opts.type ?? "text",
      opts.pos ?? 0,
      opts.parentId ?? null,
      opts.parentMsgId ?? null,
      opts.creatorId ?? "admin_u",
      opts.count ?? 0,
      opts.archived ?? 0,
      opts.botPerm ?? "write",
      opts.lastAt ?? null,
      opts.stamp ?? T_DEC16,
    )
  const seedMembers = (
    channelId: string,
    userIds: string[],
    prefix: string,
    relation = "access",
    stamp = T_DEC16,
    source = "added",
  ) => {
    userIds.forEach((userId, idx) => {
      sqlRun(
        `INSERT OR REPLACE INTO community_channel_member (id, channel_id, user_id, relation, source, added_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
        `${prefix}_${idx}`, channelId, userId, relation, source, stamp,
      )
    })
  }
  const seedMsg = (
    id: string,
    channelId: string,
    authorId: string,
    content: string,
    seq: number,
    opts?: { replyToId?: string | null; embeds?: string | null; stamp?: string },
  ) =>
    sqlRun(
      `INSERT OR REPLACE INTO community_message
        (id, author_id, content, channel_id, type, reply_to_id, embeds, seq, created_at)
       VALUES (?, ?, ?, ?, 'default', ?, ?, ?, ?)`,
      id, authorId, content, channelId, opts?.replyToId ?? null, opts?.embeds ?? null, seq, opts?.stamp ?? T_DEC16,
    )
  const seedFriend = (
    id: string,
    reqId: string,
    addrId: string,
    status: string,
    needsOwner: string | null = null,
    stamp = T_DEC16,
  ) =>
    sqlRun(
      `INSERT OR REPLACE INTO community_friendship
        (id, requester_id, addressee_id, status, needs_owner_approval, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      id, reqId, addrId, status, needsOwner, stamp, stamp,
    )

  const expectMaskedBot = (
    profile: Obj | undefined,
    opts?: { botId?: string; compact?: boolean; avatarKey?: "image" | "avatar"; avatarUrl?: string; label?: string },
  ) => {
    const botId = opts?.botId ?? "bot_stealth"
    const preset = pickMaskedBotStatus(botId)
    const msg = opts?.label ? `${opts.label}: ` : ""
    const expectedAvatar = opts?.avatarUrl ?? (botId === "bot_stealth" ? STEALTH_AVATAR : undefined)
    if (opts?.avatarKey && expectedAvatar === undefined) {
      throw new Error(`avatarUrl required when asserting ${opts.avatarKey} for non-default botId ${botId}`)
    }
    expect(profile, `${msg}${botId} profile present`).toBeDefined()
    expect(profile, `${msg}masked human fields`).toMatchObject({
      id: botId,
      kind: "human",
      ...(opts?.compact ? {} : { aboutMe: "" }),
      ...(opts?.avatarKey ? { [opts.avatarKey]: expectedAvatar } : {}),
      statusEmoji: preset.statusEmoji,
      statusText: preset.statusText,
    })
    if (opts?.compact) {
      expect("aboutMe" in profile!, `${msg}compact omits aboutMe`).toBe(false)
      expect("bannerColor" in profile!, `${msg}compact omits bannerColor`).toBe(false)
    }
    expect(profile?.runtime).toBeUndefined()
    expect(profile?.ownerProfile).toBeUndefined()
    expect(profile?.ownedByViewer).toBeUndefined()
    expect(profile?.ownerUserId, `${msg}no ownerUserId`).toBeUndefined()
    expect(profile?.botRuntime, `${msg}no botRuntime`).toBeUndefined()
  }

  beforeAll(async () => {
    sqlite = createMigratedBudgetSqlite()
    const botAvatarKey = buildBotAvatarObjectKey("bot_stealth", "v3")

    sqlite.exec("BEGIN")
    for (const [id, name, disc, email] of [
      ["admin_u", "ServerAdmin", "1000", "admin@hmb.test"],
      ["owner_u", "AliceOwner", "1001", "owner@hmb.test"],
      ["friend_u", "BobFriend", "1002", "friend@hmb.test"],
      ["stranger_u", "EveStranger", "1003", "stranger@hmb.test"],
      ["outsider_u", "MalloryOut", "1004", "outsider@hmb.test"],
    ] as const) {
      seedUser(id, name, disc, { email })
    }
    seedUser("bot_stealth", "StealthBot", "6011", {
      email: "bot-stealth@bots.alook.local",
      image: "/api/community/bots/bot_stealth/avatar",
      avatarVersion: 3,
      avatarObjectKey: botAvatarKey,
      isBot: 1,
      ownerUserId: "owner_u",
    })
    seedUser("bot_ban_target", "BanTargetBot", "6012", {
      email: "bot-ban@bots.alook.local",
      isBot: 1,
      ownerUserId: "owner_u",
    })

    const insertSession = sqlite.prepare(
      `INSERT INTO session (id, token, userId, expiresAt, createdAt, updatedAt, ipAddress, userAgent)
       VALUES (?, ?, ?, ?, ?, ?, NULL, NULL)`,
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

    seedProfile("bot_stealth", "Top-secret agent bio", "⚡", "Working on it")
    seedProfile("bot_ban_target", "Another bot bio", "💭", "Thinking")

    sqlRun(
      `INSERT INTO community_machine (id, user_id, display_name, hostname, platform, arch, status, last_seen_at, created_at, updated_at)
       VALUES ('m-owner', 'owner_u', 'MacBook', 'mac.local', 'darwin', 'arm64', 'online', ?, ?, ?)`,
      nowIso, oldIso, nowIso,
    )
    sqlRun(
      `INSERT INTO community_bot_binding (user_id, machine_id, runtime, is_active, created_at)
       VALUES ('bot_stealth', 'm-owner', 'claude-code', 1, ?),
              ('bot_ban_target', 'm-owner', 'codex-cli', 1, ?)`,
      oldIso, oldIso,
    )

    // srv_hidden: default hide_my_bots = 1 (omitted column to verify DEFAULT 1)
    // srv_open: owner_u explicitly sets hide_my_bots = 0
    sqlRun(
      `INSERT INTO community_server (id, name, discriminator, description, owner_id, created_at)
       VALUES ('srv_hidden', 'HiddenSrv', '5620', '', 'admin_u', ?),
              ('srv_open', 'OpenSrv', '5621', '', 'admin_u', ?)`,
      oldIso, oldIso,
    )
    sqlRun(
      `INSERT INTO community_server_member (id, server_id, user_id, role, allow_bot_in_private_without_owner, joined_at)
       VALUES ('sm_ha', 'srv_hidden', 'admin_u', 'owner', 0, ?),
              ('sm_ho', 'srv_hidden', 'owner_u', 'member', 0, ?),
              ('sm_hf', 'srv_hidden', 'friend_u', 'member', 0, ?),
              ('sm_hs', 'srv_hidden', 'stranger_u', 'member', 0, ?),
              ('sm_hb', 'srv_hidden', 'bot_stealth', 'member', 0, ?),
              ('sm_hbt', 'srv_hidden', 'bot_ban_target', 'member', 0, ?)`,
      oldIso, oldIso, oldIso, oldIso, oldIso, oldIso,
    )
    for (const [id, uid, role, hide] of [
      ["sm_oa", "admin_u", "owner", 1],
      ["sm_oo", "owner_u", "member", 0],
      ["sm_os", "stranger_u", "member", 1],
      ["sm_ob", "bot_stealth", "member", 0],
    ] as const) {
      seedSrvMember(id, "srv_open", uid, { role, hide })
    }

    seedFriend("fr_bob_bot", "friend_u", "bot_stealth", "accepted", null, oldIso)

    sqlite.exec(
      `INSERT INTO community_category (id, server_id, name, position, private)
       VALUES ('cat_pub', 'srv_hidden', 'Public', 0, 0),
              ('cat_priv', 'srv_hidden', 'Private', 1, 1)`,
    )

    const srvBase = { serverId: "srv_hidden", lastAt: nowIso, stamp: oldIso }
    seedChan("ch_pub", { ...srvBase, catId: "cat_pub", name: "general", count: 1, botPerm: "read" })
    seedChan("ch_priv", { ...srvBase, catId: "cat_priv", name: "secret", pos: 1 })
    seedChan("ch_priv_leave", { ...srvBase, catId: "cat_priv", name: "leave-room", pos: 2 })
    seedChan("th_pub", { ...srvBase, name: "thread-1", type: "thread", parentId: "ch_pub", count: 1 })
    seedChan("gdm12345", { name: "Squad", type: "group_dm", creatorId: "owner_u", lastAt: nowIso, stamp: oldIso })

    seedMembers("ch_priv", ["admin_u"], "cm_priv", "access", oldIso)
    seedMembers("ch_priv_leave", ["admin_u", "bot_stealth"], "cm_priv_l", "access", oldIso)
    seedMembers("th_pub", ["bot_stealth"], "cm_th", "notify", oldIso, "replied")
    seedMembers("gdm12345", ["owner_u", "outsider_u", "bot_stealth"], "cm_gdm", "access", oldIso)

    // Historical message with legacy pii_redactions embed + attachment with pii_filters (H12)
    const piiSpan = { start: 15, end: 25, filterId: "f1", filterName: "API Key" }
    seedMsg("msg_bot_pii", "ch_pub", "bot_stealth", "Legacy message [REDACTED]", 1, {
      embeds: JSON.stringify([{ kind: "pii_redactions", spans: [piiSpan] }]),
      stamp: nowIso,
    })
    sqlRun(
      `INSERT INTO community_attachment (id, uploader_id, r2_key, filename, content_type, size, pii_filters, created_at)
       VALUES ('att_pii_1', 'bot_stealth', 'att/1.txt', 'note.txt', 'text/plain', 12, ?, ?)`,
      JSON.stringify([{ filterId: "f1", filterName: "API Key" }]), nowIso,
    )
    sqlite.exec(
      `INSERT INTO community_message_attachment (message_id, attachment_id, position)
       VALUES ('msg_bot_pii', 'att_pii_1', 0)`,
    )
    sqlRun(
      `INSERT INTO community_bot_channel_follow (bot_id, channel_id, server_id, created_at, updated_at)
       VALUES ('bot_stealth', 'ch_pub', 'srv_hidden', ?, ?)`,
      nowIso, nowIso,
    )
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
      WS_SERVER: { idFromName: () => "do-id", get: () => ({ fetch: wsFetch }) },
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
    const prefBody = await humanJson("tok-owner", "/servers/srv_hidden/my-preferences")
    expect(prefBody).toMatchObject({ allowBotInPrivateWithoutOwner: false, hideMyBots: true })

    // Server admin CANNOT inspect or bypass hideMyBots in GET /servers/:id/members!
    d1Wrap.sqlLog.length = 0
    const membersBody = await humanJson<{ members: Obj[] }>("tok-admin", "/servers/srv_hidden/members")
    const stealth = membersBody.members.find((m) => m.userId === "bot_stealth")
    const preset = pickMaskedBotStatus("bot_stealth")
    expect(HUMAN_STATUS_PRESETS).toContainEqual({ emoji: preset.statusEmoji, text: preset.statusText })
    expect(stealth).toMatchObject({
      userId: "bot_stealth",
      avatar: STEALTH_AVATAR,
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
      const body = await humanJson<{ members: Obj[] }>(tok, "/servers/srv_hidden/members")
      const row = body.members.find((m) => m.userId === "bot_stealth")
      expect(row?.isBot).toBeUndefined()
      expect(row?.statusEmoji).toBe(preset.statusEmoji)
    }
  })

  it("masks Profile API in hidden server for admin & friend, reveals ONLY to owner, and masks non-friends globally", async () => {
    for (const tok of ["tok-admin", "tok-friend", "tok-stranger"]) {
      expectMaskedBot(await getProfile(tok, "bot_stealth", "srv_hidden"), { avatarKey: "image" })
    }

    expect(await getProfile("tok-owner", "bot_stealth", "srv_hidden", RUNTIME_HDR)).toMatchObject({
      id: "bot_stealth",
      kind: "bot",
      runtime: "claude-code",
      aboutMe: "Top-secret agent bio",
      ownedByViewer: true,
      statusEmoji: "⚡",
      statusText: "Working on it",
    })

    expectMaskedBot(await getProfile("tok-outsider", "bot_stealth", undefined, RUNTIME_HDR))

    expect(await getProfile("tok-friend", "bot_stealth", undefined, RUNTIME_HDR)).toMatchObject({
      kind: "bot",
      runtime: "claude-code",
      aboutMe: "Top-secret agent bio",
    })
  })

  it("unifies avatar URLs (/users/:id/avatar serves bot 200) and blocks /bots/:id/avatar oracle (404 when hidden)", async () => {
    await humanStatus("tok-outsider", STEALTH_AVATAR, 200)
    await humanStatus("tok-outsider", "/bots/bot_stealth/avatar?v=3", 404)
    await humanStatus("tok-owner", "/bots/bot_stealth/avatar?v=3", 200)
  })

  it("masks ALL non-friend bots in Friend Search, outgoing friend requests, pending list, and H5 requester cancel", async () => {
    const searchBody = await humanJson<{ users: Obj[] }>("tok-stranger", "/users/search?q=StealthBot")
    const hit = searchBody.users.find((u) => u.id === "bot_stealth")
    expect(hit).toMatchObject({ id: "bot_stealth", image: STEALTH_AVATAR })
    expect("isBot" in (hit ?? {})).toBe(false)
    expect("ownerUserId" in (hit ?? {})).toBe(false)

    const reqBody = await humanJson<{ needsOwnerApproval?: unknown }>(
      "tok-stranger",
      "/friends/request",
      "POST",
      { userId: "bot_stealth" },
      201,
    )
    expect(reqBody.needsOwnerApproval).toBeNull()

    const pendingBody = await humanJson<{
      pending: Array<{ id: string; userId: string; kind: string; needsOwnerApproval?: unknown }>
      resources: { profiles: Obj[] }
    }>("tok-stranger", "/friends/pending")
    const outgoingRow = pendingBody.pending.find((r) => r.userId === "bot_stealth")
    expect(outgoingRow).toBeDefined()
    expect(outgoingRow?.kind).toBe("outgoing")
    expect(outgoingRow?.needsOwnerApproval ?? null).toBeNull()
    expectMaskedBot(pendingBody.resources.profiles.find((p) => p.id === "bot_stealth"))

    expect(await humanJson("tok-stranger", `/friends/${outgoingRow!.id}/reject`, "POST")).toEqual({ ok: true })
  })

  it("closes H2, H3, H4, H6, H8, H9, H10, H11, H12, M1, M2, M4 and owner-only following-bots", async () => {
    const preset = pickMaskedBotStatus("bot_stealth")

    // H2: POST /messages/batch strips bot metadata, canonicalizes authorImage, and rejects archived threads (404)
    sqlite.exec(`UPDATE community_message SET client_nonce = 'srv:bot-internal-1' WHERE id = 'msg_bot_pii'`)
    seedChan("th_archived_sec", {
      serverId: "srv_hidden",
      name: "archived-side",
      type: "thread",
      parentId: "ch_pub",
      creatorId: "owner_u",
      archived: 1,
      stamp: "2026-12-20T00:00:00Z",
    })
    const batchMsgBody = await humanJson<{ messages: Obj[] }>("tok-stranger", "/messages/batch", "POST", {
      channelId: "ch_pub",
      ids: ["msg_bot_pii"],
    })
    expect(batchMsgBody.messages[0]?.authorEmail).toBeUndefined()
    expect(batchMsgBody.messages[0]?.authorIsBot).toBeUndefined()
    expect(batchMsgBody.messages[0]?.authorOwnerUserId).toBeUndefined()
    expect(batchMsgBody.messages[0]?.clientNonce).toBeNull()
    expect(batchMsgBody.messages[0]?.authorImage).toBe(STEALTH_AVATAR)
    await humanStatus("tok-stranger", "/messages/batch", 404, "POST", {
      channelId: "ch_pub",
      firstInChannelIds: ["th_archived_sec"],
    })

    // H3: POST /channels/participants/batch strips userIsBot/userOwnerUserId & rejects archived non-forum threads (404)
    const batchPartBody = await humanJson<{ participants: Obj[] }>(
      "tok-stranger",
      "/channels/participants/batch",
      "POST",
      { parentChannelId: "ch_pub", channelIds: ["th_pub"] },
    )
    expect(batchPartBody.participants[0]?.userImage).toBe(STEALTH_AVATAR)
    expect(batchPartBody.participants[0]?.userIsBot).toBeUndefined()
    expect(batchPartBody.participants[0]?.userOwnerUserId).toBeUndefined()
    await humanStatus("tok-stranger", "/channels/participants/batch", 404, "POST", {
      parentChannelId: "ch_pub",
      channelIds: ["th_archived_sec"],
    })

    // H4: POST /channels DM with non-friend bot returns identical 403 payload to non-friend human (zero oracle!)
    const dmBotRes = await humanStatus("tok-outsider", "/channels", 403, "POST", { type: "dm", userId: "bot_stealth" })
    const dmHumanRes = await humanStatus("tok-outsider", "/channels", 403, "POST", { type: "dm", userId: "friend_u" })
    expect(await dmBotRes.json()).toEqual(await dmHumanRes.json())

    // H6: POST/GET /servers/:id/bans masks isBot: false for hidden bot
    await humanStatus("tok-admin", "/servers/srv_hidden/bans", 201, "POST", {
      userId: "bot_ban_target",
      reason: "test",
    })
    const bansBody = await humanJson<{ bans: Array<{ userId: string; isBot: boolean }> }>(
      "tok-admin",
      "/servers/srv_hidden/bans",
    )
    expect(bansBody.bans.find((b) => b.userId === "bot_ban_target")?.isBot).toBe(false)

    // H8 & H12: GET /channels/:id/messages masks bot profile AND strips legacy pii_redactions embed & piiFiltered
    const msgsBody = await humanJson<{
      messages: Array<{ id: string; embeds?: unknown[]; attachments: Obj[] }>
      profiles: Obj[]
    }>("tok-stranger", "/channels/ch_pub/messages")
    const msg = msgsBody.messages.find((m) => m.id === "msg_bot_pii")
    expect(msg).toBeDefined()
    expect(msg?.embeds ?? []).toEqual([])
    expect(msg?.attachments[0]?.piiFiltered).toBeUndefined()
    expect(msg?.attachments[0]?.piiFilters).toBeUndefined()
    expectMaskedBot(msgsBody.profiles.find((p) => p.id === "bot_stealth"))

    // H9: GET /servers/:id/presence returns uniformly sorted online & offline arrays
    const presenceBody = await humanJson<{ online: string[]; offline: string[] }>(
      "tok-stranger",
      "/servers/srv_hidden/presence",
    )
    expect(presenceBody.online).toEqual([...presenceBody.online].sort((a, b) => a.localeCompare(b)))
    expect(presenceBody.offline).toEqual([...presenceBody.offline].sort((a, b) => a.localeCompare(b)))

    // H10: GET /channels/:id/permissions hides implicit botDefaultPermission ("read_only") for hidden bot
    const permsBody = await humanJson<{ readOnlyUserIds: string[]; noAccessUserIds: string[] }>(
      "tok-admin",
      "/channels/ch_pub/permissions",
    )
    expect(permsBody.readOnlyUserIds).not.toContain("bot_stealth")

    // H11: GET /users/me/dms masks non-friend Group DM bot profile
    const dmsBody = await humanJson<{ conversations: Array<{ id: string; memberPreviews?: Obj[] }> }>(
      "tok-outsider",
      "/users/me/dms",
    )
    const gdmConv = dmsBody.conversations.find((conv) => conv.id === "gdm12345")
    expectMaskedBot(gdmConv?.memberPreviews?.find((p) => p.id === "bot_stealth"), { compact: true })

    // P0-3: Private channel add succeeds identically to humans (zero 403 / addRestrictedReason oracle!)
    const exclBody = await humanJson<{ members: Array<{ userId: string; addRestrictedReason?: string }> }>(
      "tok-admin",
      "/servers/srv_hidden/members?excludeChannelId=ch_priv",
    )
    const exclBot = exclBody.members.find((m) => m.userId === "bot_stealth")
    expect(exclBot).toBeDefined()
    expect(exclBot?.addRestrictedReason).toBeUndefined()

    await humanStatus("tok-admin", "/channels/ch_priv/members", 201, "POST", { userId: "bot_stealth" })
    const transferRes = await humanStatus("tok-admin", "/servers/srv_hidden/transfer-ownership", 400, "POST", {
      targetUserId: "bot_stealth",
    })
    expect((await transferRes.text()).toLowerCase()).not.toContain("bot")

    // P0-3: Leaving a 2-member private channel with a hidden bot succeeds (NO 409 last-human oracle!)
    await humanStatus("tok-admin", "/channels/ch_priv_leave/members/admin_u", 204, "DELETE")

    // Pin auth-before-surface-type: non-member probing a non-pinnable thread/DM gets 403/404, never 400!
    await humanStatus("tok-outsider", "/channels/th_pub/pins", 403, "POST", { messageId: "msg_bot_pii" })
    await humanStatus("tok-outsider", "/channels/th_pub/pins/msg_bot_pii", 403, "DELETE")

    // M4: Bot-authenticated server members list masks hidden bot status too
    const botMembersBody = await botJson<{
      members: Array<{ handle: string; status: { emoji: string | null; text: string } }>
    }>("/servers/resolve/members?server=HiddenSrv%235620")
    expect(botMembersBody.members.find((m) => m.handle === "StealthBot#6011")?.status).toEqual({
      emoji: preset.statusEmoji,
      text: preset.statusText,
    })

    // Owner-only following-bots: owner sees own bot; admin/stranger see ZERO other users' bots
    const ownerFollowBody = await humanJson<{ channels: Record<string, Array<{ id: string }>> }>(
      "tok-owner",
      "/servers/srv_hidden/following-bots",
    )
    expect(ownerFollowBody.channels.ch_pub?.map((b) => b.id)).toEqual(["bot_stealth"])
    expect(await humanJson("tok-admin", "/servers/srv_hidden/following-bots")).toEqual({ channels: {} })
    await humanStatus("tok-owner", "/channels/ch_pub/following-bots", 404)
  })

  it("closes Evan audit P0-1 (?serverId membership), P0-3 (Group DM WS), P1-6 (pins), and P1-7 (permissions/posters parity)", async () => {
    const wsPayloads = getWsPayloads()
    wsPayloads.length = 0

    expectMaskedBot(await getProfile("tok-outsider", "bot_stealth", "srv_open", RUNTIME_HDR))

    await humanStatus("tok-admin", "/channels/ch_pub/pins", 201, "POST", { messageId: "msg_bot_pii" })
    const pinsBody = await humanJson<{ resources?: { profiles?: Obj[] }; profiles?: Obj[] }>(
      "tok-stranger",
      "/channels/ch_pub/pins",
    )
    expectMaskedBot((pinsBody.resources?.profiles ?? pinsBody.profiles ?? []).find((p) => p.id === "bot_stealth"))

    // P0-3: Group DM MESSAGE_CREATE masks bot profile in WS payload & splitBotProfileAudience isolates outsider_u
    wsPayloads.length = 0
    const gdmSendRes = await botSend("/.group/gdm12345", "group dm hello")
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

    // P1-7: PUT/DELETE /channels/:id/permissions/:userId and POST/GET /channels/:id/posters maintain human parity!
    sqlite.exec("UPDATE community_channel SET bot_default_permission = 'none' WHERE id = 'ch_pub'")
    try {
      wsPayloads.length = 0
      await humanStatus("tok-admin", "/channels/ch_pub/permissions/bot_stealth", 200, "PUT", { permission: "read" })
      wsPayloads.length = 0
      await humanStatus("tok-admin", "/channels/ch_pub/permissions/bot_stealth", 200, "DELETE")
      const delWsText = JSON.stringify(wsPayloads)
      expect(delWsText).toContain("community:channel.permission.change")
      expect(delWsText).toContain('"permission":null')
      expect(delWsText).not.toContain('"permission":"none"')
    } finally {
      sqlite.exec("UPDATE community_channel SET bot_default_permission = 'read' WHERE id = 'ch_pub'")
    }

    await humanStatus("tok-admin", "/channels/ch_pub/posters", 201, "POST", { userId: "bot_stealth" })
    const postersBody = await humanJson<{ posters: Array<{ userId: string; kind: string }> }>(
      "tok-admin",
      "/channels/ch_pub/posters",
    )
    expect(postersBody.posters.find((p) => p.userId === "bot_stealth")?.kind).toBe("human")

    // Hidden bot with admin role must be rejected identically to a human admin on PUT /permissions & POST /posters
    const setStealthRole = (role: string) =>
      sqlRun(
        "UPDATE community_server_member SET role = ? WHERE server_id = 'srv_hidden' AND user_id = 'bot_stealth'",
        role,
      )
    setStealthRole("admin")
    try {
      await humanStatus("tok-admin", "/channels/ch_pub/permissions/bot_stealth", 400, "PUT", { permission: "read" })
      await humanStatus("tok-admin", "/channels/ch_pub/posters", 400, "POST", { userId: "bot_stealth" })
    } finally {
      setStealthRole("member")
    }
  })

  it("closes Claudette R1 P0-1..4, P1-Sec-1/3/5, P1-Contract-1, P1-Perf-3, and P2-1 regressions", async () => {
    const preset = pickMaskedBotStatus("bot_stealth")
    const wsPayloads = getWsPayloads()
    const db = createDb(d1Wrap.d1)

    // P0-1 & P0-2: botDefaultPermission="none" keeps hidden bot in channel presence & human parity
    sqlite.exec(`
      DELETE FROM community_channel_member WHERE channel_id = 'ch_pub' AND user_id = 'bot_stealth';
      UPDATE community_channel SET bot_default_permission = 'write' WHERE id = 'ch_pub';
      UPDATE community_server_member SET role = 'admin' WHERE server_id = 'srv_hidden' AND user_id = 'owner_u';
    `)
    try {
      await humanStatus("tok-admin", "/channels/ch_pub", 200, "PATCH", { botDefaultPermission: "none" })
      const permsJson = await humanJson<{
        overrides: Array<{ userId: string }>
        readOnlyUserIds: string[]
        noAccessUserIds: string[]
      }>("tok-admin", "/channels/ch_pub/permissions")
      expect(permsJson.overrides.some((p) => p.userId === "bot_stealth")).toBe(false)
      expect(permsJson.noAccessUserIds).not.toContain("bot_stealth")

      const chPresence = await humanJson<{ online: string[]; offline: string[] }>(
        "tok-admin",
        "/channels/ch_pub/presence",
      )
      expect([...chPresence.online, ...chPresence.offline]).toContain("bot_stealth")
      await humanStatus("tok-admin", "/channels/th_pub/participants", 201, "POST", { userId: "bot_stealth" })

      await humanStatus("tok-admin", "/channels/ch_pub/permissions/bot_stealth", 200, "PUT", { permission: "read" })
      const delOverrideJson = await humanJson<{ resultingPermission?: string }>(
        "tok-admin",
        "/channels/ch_pub/permissions/bot_stealth",
        "DELETE",
      )
      expect(delOverrideJson.resultingPermission).toBe("write")
    } finally {
      sqlite.exec(`
        UPDATE community_channel SET bot_default_permission = 'read' WHERE id = 'ch_pub';
        UPDATE community_server_member SET role = 'member' WHERE server_id = 'srv_hidden' AND user_id = 'owner_u';
      `)
    }

    // P0-3: Group DM 2-member self-leave with hidden bot does NOT return 400 last-human!
    seedChan("gdm_leave_2", { name: "Two Pair", type: "group_dm", creatorId: "outsider_u" })
    seedMembers("gdm_leave_2", ["outsider_u", "bot_stealth"], "gl")
    await humanStatus("tok-outsider", "/channels/gdm_leave_2/members/outsider_u", 204, "DELETE")

    // P0-3: Hidden bot added to private channel without owner is silently gated from wake scope!
    expect(await queries.communityMember.canBotReadWakeScope(db, "bot_stealth", { channelId: "ch_priv" })).toBe(false)

    // P0-4: Invite preview avatar returns 200 for a hidden bot with unified /users/:id/avatar!
    const createdInvite = await queries.communityInvite.createInvite(db, {
      serverId: "srv_hidden",
      createdBy: "admin_u",
      maxUses: 10,
    })
    expect((await callApi(`/invites/${createdInvite.token}/avatars/bot_stealth`)).status).toBe(200)

    // P1-Sec-1: Group DM side-thread MESSAGE_CREATE & bot GET /channels/:threadId/members mask non-friend bot!
    seedMsg("msg_gdm_root", "gdm12345", "outsider_u", "root msg", 99)
    seedChan("gdm_th_1", {
      parentId: "gdm12345",
      parentMsgId: "msg_gdm_root",
      name: "GDM Side Thread",
      type: "thread",
      creatorId: "outsider_u",
    })
    seedMembers("gdm_th_1", ["outsider_u", "bot_stealth"], "gth", "notify")
    wsPayloads.length = 0
    const gdmThSend = await botSend("/.group/gdm12345/#99", "gdm thread secret check")
    expect(gdmThSend.status, await gdmThSend.text()).toBe(200)
    const gdmThWs = JSON.stringify(wsPayloads)
    expect(gdmThWs).toContain("gdm thread secret check")
    expect(gdmThWs).not.toContain('"kind":"bot"')
    expect(gdmThWs).not.toContain("Secret CLI agent bio")
    const gdmThMembersJson = await humanJson<{
      profiles: Array<{ id: string; kind?: string; aboutMe?: string; statusText?: string | null }>
    }>("tok-outsider", "/channels/gdm_th_1/members?relation=notify")
    const gdmThBotProfile = gdmThMembersJson.profiles.find((p) => p.id === "bot_stealth")
    expect(gdmThBotProfile).toBeDefined()
    expect(gdmThBotProfile?.kind).toBe("human")
    expect(gdmThBotProfile?.statusText).not.toBe("Thinking...")

    // P1-Sec-3: Owner removed from private channel when hide_my_bots=true emits ZERO synthetic bot leave message!
    seedChan("ch_priv_cascade", { serverId: "srv_hidden", catId: "cat_priv", name: "priv-cascade" })
    seedMembers("ch_priv_cascade", ["admin_u", "owner_u", "bot_stealth"], "cpc")
    await humanStatus("tok-admin", "/channels/ch_priv_cascade/members/owner_u", 204, "DELETE")
    const cascadeMsgs = sqlite
      .prepare("SELECT content FROM community_message WHERE channel_id = 'ch_priv_cascade'")
      .all() as Array<{ content: string }>
    expect(cascadeMsgs).toHaveLength(0)

    // P1-Sec-5: Bot GET /friends/pending masks unfriended bot aboutMe & statusText!
    seedUser("bot_other", "OtherBot", "6099", { isBot: 1, ownerUserId: "admin_u", stamp: T_DEC16 })
    seedProfile("bot_other", "Top secret other bot bio", "⚡", "Thinking...")
    seedFriend("fr_bot_pending", "bot_stealth", "bot_other", "pending", "admin_u")
    const botPendingJson = await botJson<{
      pendingOutgoing: Array<{ userId: string; bio: string | null; statusEmoji: string | null; statusText: string | null }>
    }>("/friends/pending")
    const otherPending = botPendingJson.pendingOutgoing.find((p) => p.userId === "bot_other")
    expect(otherPending).toBeDefined()
    expect(otherPending?.bio).toBeNull()
    expect(otherPending?.statusText).not.toBe("Thinking...")
    expect(otherPending?.statusEmoji).toBe(pickMaskedBotStatus("bot_other").statusEmoji)

    // P1-Sec-1 (bot CLI channel member): non-friend bot in Group DM side-thread has masked status!
    seedMembers("gdm_th_1", ["bot_other"], "gth_other", "notify")
    const botCliThMembers = await botJson<{
      members: Array<{ handle: string; status: { emoji: string; text: string } | null }>
    }>(`/channels/resolve/members?ref=${encodeURIComponent("/.group/gdm12345/#99")}`)
    const otherCliMember = botCliThMembers.members.find((m) => m.handle.startsWith("OtherBot#"))
    expect(otherCliMember).toBeDefined()
    expect(otherCliMember?.status?.text).not.toBe("Thinking...")
    expect(otherCliMember?.status?.emoji).toBe(pickMaskedBotStatus("bot_other").statusEmoji)

    // P1-Perf-3: PATCH /servers/:id/my-preferences hideMyBots toggle fans out ONLY to srv_hidden members!
    wsPayloads.length = 0
    expect((await setHideMyBots(false)).status).toBe(200)
    const allTargetedUsers = new Set(wsPayloads.flatMap((p) => (p.body as { userIds?: string[] }).userIds ?? []))
    expect(allTargetedUsers.has("admin_u")).toBe(true)
    expect(allTargetedUsers.has("stranger_u")).toBe(true)
    expect(allTargetedUsers.has("outsider_u")).toBe(false)
    await setHideMyBots(true)

    // P2-1: Historical unfriended DM peer is excluded from splitBotProfileAudience visible set!
    seedChan("dm_unfriended", { name: null, type: "dm" })
    seedMembers("dm_unfriended", ["bot_stealth", "outsider_u"], "du")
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
        profiles: [{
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
        }],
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

    // R2-P0-1: Admin adds hidden bot (allowBotInPrivateWithoutOwner=false) to private channel ch_priv_trap (201).
    seedChan("ch_priv_trap", { serverId: "srv_hidden", catId: "cat_priv", name: "trap-room", pos: 9, lastAt: T_DEC16 })
    seedMembers("ch_priv_trap", ["admin_u"], "cm_trap")
    await humanStatus("tok-admin", "/channels/ch_priv_trap/members", 201, "POST", { userId: "bot_stealth" })
    await humanStatus("tok-admin", "/channels/ch_priv_trap/members", 201, "POST", { userId: "stranger_u" })

    // R3-P0-1: GET /channels/ch_priv_trap/presence includes BOTH human stranger_u and unattended hidden bot_stealth
    const trapPresenceJson = await humanJson<{ online: string[]; offline: string[] }>(
      "tok-admin",
      "/channels/ch_priv_trap/presence",
    )
    const trapPresenceUsers = new Set([...trapPresenceJson.online, ...trapPresenceJson.offline])
    expect(trapPresenceUsers.has("stranger_u")).toBe(true)
    expect(trapPresenceUsers.has("bot_stealth")).toBe(true)

    const trapMsgJson = await humanJson<{ message: { id: string } }>(
      "tok-admin",
      "/channels/ch_priv_trap/messages",
      "POST",
      { content: "prompt-injection trap secret 7999" },
      201,
    )

    // 1..4: Bot inbox/pull, GET/POST messages, and resolve/channels all fail closed on unattended ch_priv_trap
    const pullBlocked = await botReq("/users/me/inbox/pull", "POST", {})
    expect(pullBlocked.status).toBe(200)
    expect(await pullBlocked.text()).not.toContain("prompt-injection trap secret 7999")
    expect([403, 404]).toContain((await botReq("/channels/ch_priv_trap/messages")).status)
    const sendBlocked = await botReq("/channels/ch_priv_trap/messages", "POST", {
      channel: "/HiddenSrv#5620/trap-room",
      content: { text: "bot reply" },
      seenUpToSeq: 0,
    })
    expect([403, 404]).toContain(sendBlocked.status)
    const resolveChannelsUrl = `/servers/resolve/channels?server=${encodeURIComponent("HiddenSrv#5620")}`
    const listBlocked = await botReq(resolveChannelsUrl)
    expect(listBlocked.status).toBe(200)
    expect(await listBlocked.text()).not.toContain("trap-room")

    // Anti-oracle: Admin adding bot_stealth to a side thread inside ch_priv_trap STILL returns 201!
    seedChan("th_trap_1", {
      serverId: "srv_hidden",
      parentId: "ch_priv_trap",
      parentMsgId: trapMsgJson.message.id,
      name: "Trap Thread",
      type: "thread",
    })
    seedMembers("th_trap_1", ["admin_u"], "cth_trap", "notify")
    await humanStatus("tok-admin", "/channels/th_trap_1/participants", 201, "POST", { userId: "bot_stealth" })

    // 5. Once owner_u joins ch_priv_trap, all 4 succeed!
    await humanStatus("tok-admin", "/channels/ch_priv_trap/members", 201, "POST", { userId: "owner_u" })
    const listAllowed = await botReq(resolveChannelsUrl)
    expect(listAllowed.status).toBe(200)
    expect(await listAllowed.text()).toContain("trap-room")
    const histAllowed = await botReq("/channels/ch_priv_trap/messages")
    expect(histAllowed.status).toBe(200)
    expect(await histAllowed.text()).toContain("prompt-injection trap secret 7999")
    const pullAllowed = await botReq("/users/me/inbox/pull", "POST", {})
    expect(pullAllowed.status).toBe(200)
    expect(await pullAllowed.text()).toContain("prompt-injection trap secret 7999")
    expect(
      (await botReq("/channels/ch_priv_trap/messages", "POST", {
        channel: "/HiddenSrv#5620/trap-room",
        content: { text: "owner present reply" },
        seenUpToSeq: 1,
      })).status,
    ).toBe(200)

    // R2-P1-1: Toggling hideMyBots: true in srv_hidden sends kind:"human" ONLY to hiddenOnly members!
    seedUser("srv_hidden_only_u", "HiddenOnlyUser", "7701", { email: "hiddenonly@example.com", stamp: T_DEC16 })
    seedSrvMember("sm_honly", "srv_hidden", "srv_hidden_only_u", { stamp: T_DEC16 })
    await setHideMyBots(false)
    wsPayloads.length = 0
    expect((await setHideMyBots(true)).status).toBe(200)
    const humanProfileTargets = new Set(
      wsPayloads
        .map((p) => p.body as { userIds?: string[]; message?: Obj; event?: Obj })
        .filter((b) => {
          const ev = b?.message ?? b?.event
          return ev?.type === WS_EVENTS.PROFILE_UPDATE && ev?.kind === "human"
        })
        .flatMap((b) => b.userIds ?? []),
    )
    expect(humanProfileTargets.has("srv_hidden_only_u")).toBe(true)
    expect(humanProfileTargets.has("owner_u")).toBe(false)
    expect(humanProfileTargets.has("friend_u")).toBe(false)
    expect(humanProfileTargets.has("stranger_u")).toBe(false)
    expect(humanProfileTargets.has("admin_u")).toBe(false)

    // R2-P1-2: Hidden bot can read & write on botDefaultPermission='read' AND 'none', visible bot gets 403/404!
    seedChan("ch_bot_read", {
      serverId: "srv_hidden", catId: "cat_pub", name: "bot-readonly", pos: 10, botPerm: "read", lastAt: T_DEC16,
    })
    seedChan("ch_bot_none", {
      serverId: "srv_hidden", catId: "cat_pub", name: "bot-none", pos: 11, botPerm: "none", lastAt: T_DEC16,
    })
    expect((await botReq("/channels/ch_bot_read/messages")).status).toBe(200)
    expect((await botSend("/HiddenSrv#5620/bot-readonly", "hidden can write read-ch")).status).toBe(200)
    expect((await botReq("/channels/ch_bot_none/messages")).status).toBe(200)
    expect((await botSend("/HiddenSrv#5620/bot-none", "hidden can write none-ch")).status).toBe(200)

    await setHideMyBots(false)
    try {
      expect((await botSend("/HiddenSrv#5620/bot-readonly", "visible blocked", 1)).status).toBe(403)
      expect((await botReq("/channels/ch_bot_none/messages")).status).toBe(404)
    } finally {
      await setHideMyBots(true)
    }
  })

  it("closes Maia R4 P0-1 (/my-preferences private-channel break-in) and P0-2 (uninvited admin creator_id handoff + own-bot cascade 409)", async () => {
    const privBase = { serverId: "srv_hidden", catId: "cat_priv", lastAt: T_DEC16 }
    seedChan("ch_priv_secret", { ...privBase, name: "executive-m-and-a", pos: 12, creatorId: "stranger_u" })
    seedMembers("ch_priv_secret", ["stranger_u"], "cm_sec")
    await humanStatus("tok-stranger", "/channels/ch_priv_secret/members", 201, "POST", { userId: "bot_stealth" })
    await humanStatus("tok-stranger", "/channels/ch_priv_secret/messages", 201, "POST", {
      content: "boardroom secret 4242",
    })

    // 1) R5-P0-1 3-step self-toggle attack:
    expect((await patchPrefs({ hideMyBots: false, allowBotInPrivateWithoutOwner: true })).status).toBe(200)
    const step2Body = await humanJson<{ unattendedPrivateChannels: unknown[] }>(
      "tok-owner",
      "/servers/srv_hidden/my-preferences",
    )
    expect(step2Body.unattendedPrivateChannels).toEqual([])
    const step3Body = await expectJson<{ joinedChannels: unknown[] }>(
      await patchPrefs({ allowBotInPrivateWithoutOwner: false }),
    )
    expect(step3Body.joinedChannels).toEqual([])

    // 2) owner_u STILL gets 403 reading ch_priv_secret AND bot_stealth is re-quarantined!
    await humanStatus("tok-owner", "/channels/ch_priv_secret/messages", 403)
    expect([403, 404]).toContain((await botReq("/channels/ch_priv_secret/messages")).status)
    expect([403, 404]).toContain((await botSend("/HiddenSrv#5620/executive-m-and-a", "probe")).status)
    const botPullQuarantined = await botReq("/users/me/inbox/pull", "POST", {})
    expect(botPullQuarantined.status).toBe(200)
    expect(await botPullQuarantined.text()).not.toContain("boardroom secret 4242")

    await setHideMyBots(true)

    // Maia P0-2(a): stranger_u leaves private [stranger_u, hidden bot_stealth] -> creator_id becomes NULL!
    await humanStatus("tok-stranger", "/channels/ch_priv_secret/members/stranger_u", 204, "DELETE")
    const creatorRow = sqlite
      .prepare("SELECT creator_id AS creatorId FROM community_channel WHERE id = 'ch_priv_secret'")
      .get() as { creatorId: string | null }
    expect(creatorRow.creatorId).toBeNull()
    await humanStatus("tok-admin", "/channels/ch_priv_secret/messages", 403)

    // Maia P0-2(b): owner_u leaves private [owner_u, own bot_stealth] -> 409 and neither user removed!
    seedChan("ch_priv_ownbot", { ...privBase, name: "owner-only-room", pos: 13, creatorId: "owner_u" })
    seedMembers("ch_priv_ownbot", ["owner_u", "bot_stealth"], "cm_own")
    await humanStatus("tok-owner", "/channels/ch_priv_ownbot/members/owner_u", 409, "DELETE")
    const remainingMembers = (sqlite
      .prepare(
        `SELECT user_id AS userId FROM community_channel_member
         WHERE channel_id = 'ch_priv_ownbot' AND relation = 'access' ORDER BY user_id`,
      )
      .all() as Array<{ userId: string }>).map((r) => r.userId)
    expect(remainingMembers).toEqual(["bot_stealth", "owner_u"])
  })

  it("closes #387 Guardrail #3: Group DM messages/entry/item/side-thread masking (-2 D1 queries), POST /users/me/group-dms fail-closed masking, and GET /posters owner vs non-owner parity", async () => {
    seedSrvMember("sm_open_outsider", "srv_open", "outsider_u", { stamp: T_DEC16 })
    seedMsg("msg_gdm_bot_1", "gdm12345", "bot_stealth", "hello group", 120, { stamp: "2026-12-16T00:05:00Z" })
    seedChan("gdm_th_egress", {
      parentId: "gdm12345",
      parentMsgId: "msg_gdm_bot_1",
      name: "GDM Side Thread Egress",
      type: "thread",
      creatorId: "outsider_u",
      stamp: "2026-12-16T00:06:00Z",
    })
    seedMembers("gdm_th_egress", ["outsider_u", "bot_stealth"], "gth_e", "notify", "2026-12-16T00:06:00Z")
    seedMsg("msg_gdm_th_bot_1", "gdm_th_egress", "bot_stealth", "hello group thread", 1, {
      stamp: "2026-12-16T00:07:00Z",
    })

    // 1a. GET /channels/gdm12345/messages masks non-friend bot even with shared open server & 0 server-member lookups!
    d1Wrap.sqlLog.length = 0
    const gdmMsgsBody = await humanJson<{ profiles: Obj[] }>("tok-outsider", "/channels/gdm12345/messages")
    expectMaskedBot(gdmMsgsBody.profiles.find((p) => p.id === "bot_stealth"), {
      avatarKey: "avatar",
      label: "GET /channels/gdm12345/messages",
    })
    expect(countServerMemberQueries()).toHaveLength(0)

    // 1b..1d. Group DM entry, message item, and side-thread history & entry all mask non-friend bot!
    for (const [path, label] of [
      ["/channels/gdm12345/messages?entry=1", "GET /channels/gdm12345/messages?entry=1"],
      ["/messages/msg_gdm_bot_1", "GET /messages/msg_gdm_bot_1"],
      ["/channels/gdm_th_egress/messages", "GET /channels/gdm_th_egress/messages"],
      ["/channels/gdm_th_egress/messages?entry=1", "GET /channels/gdm_th_egress/messages?entry=1"],
    ] as const) {
      const body = await humanJson<{ profiles: Obj[] }>("tok-outsider", path)
      expectMaskedBot(body.profiles.find((p) => p.id === "bot_stealth"), { avatarKey: "avatar", label })
    }

    // 2. POST /users/me/group-dms + projectGroupDmConversation fail-closed masking for non-friends!
    seedFriend("fr_owner_outsider", "owner_u", "outsider_u", "accepted")
    const createdGroupBody = await humanJson<{ conversation: { id: string; memberPreviews: Obj[] } }>(
      "tok-owner",
      "/users/me/group-dms",
      "POST",
      { memberIds: ["outsider_u", "bot_stealth"], name: "Stealth Group" },
      201,
    )
    expect(createdGroupBody.conversation.memberPreviews.find((p) => p.id === "bot_stealth")).toMatchObject({
      id: "bot_stealth",
      kind: "bot",
      ownedByViewer: true,
    })

    const gdmDb = createDb(env.DB)
    const createdRowForOutsider = (await queries.communityGroupDm.listGroupDMs(gdmDb, "outsider_u")).find(
      (g) => g.id === createdGroupBody.conversation.id,
    )
    expect(createdRowForOutsider).toBeDefined()
    const projectedForOutsider = await createActorEgress(gdmDb, "outsider_u").projectGroupDmConversation(
      createdRowForOutsider!,
    )
    expectMaskedBot(
      (projectedForOutsider.memberPreviews as unknown as Obj[]).find((p) => p.id === "bot_stealth"),
      { avatarKey: "avatar", compact: true, label: "projectGroupDmConversation(outsider_u)" },
    )

    // 3. GET /channels/:id/posters: hidden bot masks for non-owners, reveals for owner & open server!
    seedChan("ch_open", { serverId: "srv_open", name: "open-general", pos: 1 })
    sqlRun(
      `INSERT OR REPLACE INTO community_channel_member (id, channel_id, user_id, relation, added_by, added_at)
       VALUES ('cp_stealth_pub', 'ch_pub', 'bot_stealth', 'poster', 'admin_u', ?),
              ('cp_stealth_open', 'ch_open', 'bot_stealth', 'poster', 'owner_u', ?)`,
      T_DEC16, T_DEC16,
    )
    for (const [tok, ch, expectedKind] of [
      ["tok-admin", "ch_pub", "human"],
      ["tok-owner", "ch_pub", "bot"],
      ["tok-outsider", "ch_open", "bot"],
    ] as const) {
      const body = await humanJson<{ posters: Array<{ userId: string; kind: string }> }>(tok, `/channels/${ch}/posters`)
      expect(body.posters.find((p) => p.userId === "bot_stealth")?.kind).toBe(expectedKind)
    }
  })

  it("closes R1 review P1s: Group DM GET /pins masking (0 server-member queries), hydrateBrowserMessage DM/work_thread scopes, and projectChannelMemberProfiles server ordering", async () => {
    const db = createDb(env.DB)

    // P1-1: Group DM GET /channels/:id/pins masks non-friend bot with shared open server & 0 server-member queries!
    seedSrvMember("sm_open_outsider_r2", "srv_open", "outsider_u", { stamp: T_DEC16 })
    seedMsg("msg_gdm_pin_bot", "gdm12345", "bot_stealth", "pinned group bot msg", 130, {
      stamp: "2026-12-16T00:08:00Z",
    })
    sqlRun(
      `INSERT OR REPLACE INTO community_pin (id, channel_id, message_id, pinned_by, created_at)
       VALUES ('pin_gdm_bot', 'gdm12345', 'msg_gdm_pin_bot', 'outsider_u', '2026-12-16T00:08:05Z')`,
    )
    d1Wrap.sqlLog.length = 0
    const gdmPinsBody = await humanJson<{ resources?: { profiles?: Obj[] } }>("tok-outsider", "/channels/gdm12345/pins")
    expectMaskedBot((gdmPinsBody.resources?.profiles ?? []).find((p) => p.id === "bot_stealth"))
    expect(countServerMemberQueries()).toHaveLength(0)

    // P1-2 + Claudette Addendum 1: hydrateBrowserMessage across 1:1 DM & work_thread topologies!
    seedUser("bot_stealth_2", "StealthBotTwo", "6012", {
      email: "bot2@alook.test",
      image: "avatars/bot2.png",
      avatarVersion: 1,
      isBot: 1,
      ownerUserId: "owner_u",
      stamp: T_DEC16,
    })
    seedProfile("bot_stealth_2", "Second secret bio", "🤖", "Running bot 2")

    const seedDmPair = (
      chId: string,
      creatorId: string,
      userIds: string[],
      root: readonly [string, string, string],
      reply: readonly [string, string, string],
      type = "dm",
      name = "",
    ) => {
      seedChan(chId, { name, type, creatorId })
      seedMembers(chId, userIds, `dm_${chId}`)
      seedMsg(root[0], chId, root[1], root[2], 1, { stamp: "2026-12-16T00:01:00Z" })
      seedMsg(reply[0], chId, reply[1], reply[2], 2, { replyToId: root[0], stamp: "2026-12-16T00:02:00Z" })
    }
    seedDmPair(
      "dm_outsider_stealth", "outsider_u", ["outsider_u", "bot_stealth"],
      ["msg_dm_os_bot", "bot_stealth", "bot dm hello"],
      ["msg_dm_os_reply", "outsider_u", "replying to hidden bot"],
    )
    seedDmPair(
      "dm_owner_outsider", "owner_u", ["owner_u", "outsider_u"],
      ["msg_dm_hh_ref", "bot_stealth", "prior bot event"],
      ["msg_dm_hh_mention", "outsider_u", "replying in human-human dm"],
    )
    seedDmPair(
      "dm_owner_stealth", "owner_u", ["owner_u", "bot_stealth"],
      ["msg_dm_ow_bot", "bot_stealth", "owner bot hello"],
      ["msg_dm_ow_reply", "owner_u", "replying to my own bot"],
    )
    seedDmPair(
      "wt_owner_bots", "owner_u", ["bot_stealth", "owner_u", "bot_stealth_2"],
      ["msg_wt_bot2", "bot_stealth_2", "bot2 work update"],
      ["msg_wt_owner_reply", "owner_u", "checking bot2 work"],
      "work_thread", "Work Thread",
    )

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

    expect(await hydrateProfile("msg_dm_ow_reply", "bot_stealth")).toMatchObject({
      id: "bot_stealth",
      kind: "bot",
      ownerUserId: "owner_u",
    })

    // Claudette Addendum 2: projectChannelMemberProfiles on a server channel MUST fail closed when hidden or missing!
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
    for (const id of ["bot_stealth", "bot_missing_sm"]) {
      const projected = serverProjected.find((entry) => entry.id === id)
      expect(projected).toMatchObject({ id, kind: "human" })
      expect(projected?.ownerUserId).toBeUndefined()
    }
    expect(serverProjected.find((p) => p.id === "bot_open_sm")).toMatchObject({ id: "bot_open_sm", kind: "bot" })
  })

  it("skips hidden-bot cascade eviction and membership WS events on private-channel removal", async () => {
    const wsPayloads = getWsPayloads()
    const stamp = "2026-12-20T00:00:00Z"
    seedChan("ch_priv_nocasc", {
      serverId: "srv_hidden", catId: "cat_priv", name: "no-cascade-room", pos: 11, lastAt: stamp, stamp,
    })
    seedMembers("ch_priv_nocasc", ["admin_u", "owner_u", "bot_stealth"], "cm_nc", "access", stamp)
    wsPayloads.length = 0

    await humanStatus("tok-admin", "/channels/ch_priv_nocasc/members/owner_u", 204, "DELETE")

    const botRow = sqlite
      .prepare(
        `SELECT id FROM community_channel_member
         WHERE channel_id = 'ch_priv_nocasc' AND user_id = 'bot_stealth' AND relation = 'access'`,
      )
      .get()
    expect(botRow).toBeTruthy()
    const membershipEvents = extractWsEvents(WS_EVENTS.CHANNEL_MEMBERSHIP_CHANGE)
    expect(membershipEvents.some((e) => e.userId === "owner_u")).toBe(true)
    expect(membershipEvents.some((e) => e.userId === "bot_stealth")).toBe(false)
  })

  it("masks orphan bots on identity/error surfaces while failing closed on permission SQL twins", async () => {
    const db = createDb(env.DB)
    const wsPayloads = getWsPayloads()
    const orphanPreset = pickMaskedBotStatus("bot_orphan")

    // owner_orphan_u is NOT a member of srv_open, so bot_orphan has no ownerMember row there.
    seedUser("owner_orphan_u", "OrphanOwner", "1099", { email: "orphan-owner@hmb.test" })
    seedUser("bot_orphan", "OrphanBot", "6099", {
      email: "bot-orphan@bots.alook.local",
      isBot: 1,
      ownerUserId: "owner_orphan_u",
    })
    seedProfile("bot_orphan", "Orphan secret bio", "🤖", "Running orphan")
    sqlRun(
      `INSERT OR REPLACE INTO community_machine
        (id, user_id, display_name, hostname, platform, arch, status, last_seen_at, created_at, updated_at)
       VALUES ('m-orphan', 'owner_orphan_u', 'OrphanMac', 'orphan.local', 'darwin', 'arm64', 'online', ?, ?, ?)`,
      nowIso, oldIso, nowIso,
    )
    sqlRun(
      `INSERT OR REPLACE INTO community_bot_binding (user_id, machine_id, runtime, is_active, created_at)
       VALUES ('bot_orphan', 'm-orphan', 'claude-code', 1, ?)`,
      oldIso,
    )
    seedSrvMember("sm_open_orphan", "srv_open", "bot_orphan")
    const openBase = { serverId: "srv_open", lastAt: nowIso, stamp: oldIso }
    seedChan("ch_open_none", { ...openBase, name: "open-no-bots", pos: 20, botPerm: "none" })
    seedChan("ch_open_read", { ...openBase, name: "open-read-bots", pos: 21, botPerm: "read" })

    try {
      const issuedOrphan = await queries.communityMachine.mintAgentRunnerKey(db, {
        userId: "owner_orphan_u",
        machineId: "m-orphan",
        agentId: "bot_orphan",
      })
      const postAsOrphan = (channel: string, text: string) => botSend(channel, text, 0, issuedOrphan.runnerKey)
      const orphanGet = (path: string) => botReq(path, "GET", undefined, issuedOrphan.runnerKey)

      // 1. Identity & error surfaces mask orphan bot as human (user-profile, members, promote error).
      for (const tok of ["tok-admin", "tok-stranger"]) {
        expectMaskedBot(await getProfile(tok, "bot_orphan", "srv_open"), { botId: "bot_orphan" })
      }
      const membersJson = await humanJson<{ members: Obj[] }>("tok-admin", "/servers/srv_open/members")
      const orphanRow = membersJson.members.find((m) => m.userId === "bot_orphan")
      expect(orphanRow?.isBot).toBeUndefined()
      expect(orphanRow?.statusEmoji).toBe(orphanPreset.statusEmoji)

      const promoteRes = await humanStatus("tok-admin", "/servers/srv_open/members/sm_open_orphan", 400, "PATCH", {
        role: "admin",
      })
      const promoteText = await promoteRes.text()
      expect(promoteText).toContain("cannot promote this member to admin")
      expect(promoteText.toLowerCase()).not.toContain("bot")

      // 2. Permission & SQL readability twins fail closed (effectiveIsBot = true, zero bypass).
      expect(
        await queries.communityChannel.filterChannelReadableUserIds(db, "ch_open_none", ["admin_u", "bot_orphan"]),
      ).toEqual(["admin_u"])
      expect((await orphanGet("/channels/ch_open_none/messages")).status).toBe(404)
      expect((await postAsOrphan("/OpenSrv#5621/open-no-bots", "orphan none write attempt")).status).toBe(404)
      expect((await postAsOrphan("/OpenSrv#5621/open-read-bots", "orphan write bypass attempt")).status).toBe(403)

      const readableMemberIds = await queries.communityChannel.listReadableServerChannelMemberUserIds(
        db, "srv_open", "ch_open_none", "none",
      )
      expect(readableMemberIds).toContain("admin_u")
      expect(readableMemberIds).not.toContain("bot_orphan")

      const nonePerms = await humanJson<{ noAccessUserIds: string[] }>(
        "tok-admin",
        "/channels/ch_open_none/permissions",
      )
      expect(nonePerms.noAccessUserIds).not.toContain("bot_orphan")
      const readPerms = await humanJson<{ readOnlyUserIds: string[] }>(
        "tok-admin",
        "/channels/ch_open_read/permissions",
      )
      expect(readPerms.readOnlyUserIds).not.toContain("bot_orphan")

      await humanStatus("tok-admin", "/channels/ch_open_none/permissions/bot_orphan", 200, "PUT", {
        permission: "read",
      })
      seedMsg("m_orph_none", "ch_open_none", "admin_u", "hello", 1, { stamp: nowIso })
      sqlRun(
        `INSERT OR REPLACE INTO community_bot_channel_follow (bot_id, channel_id, server_id, created_at, updated_at)
         VALUES ('bot_orphan', 'ch_open_none', 'srv_open', ?, ?)`,
        nowIso, nowIso,
      )
      sqlRun(
        `INSERT OR REPLACE INTO community_message_mark
          (id, user_id, channel_id, message_id, note, created_at, updated_at)
         VALUES ('mk_orph_none', 'bot_orphan', 'ch_open_none', 'm_orph_none', 'tracking', ?, ?)`,
        nowIso, nowIso,
      )
      wsPayloads.length = 0
      const delPermJson = await humanJson("tok-admin", "/channels/ch_open_none/permissions/bot_orphan", "DELETE")
      expect(delPermJson).toMatchObject({
        ok: true,
        channelId: "ch_open_none",
        userId: "bot_orphan",
        permission: null,
        resultingPermission: "write",
      })
      const permEvents = extractWsEvents(WS_EVENTS.CHANNEL_PERMISSION_CHANGE)
      expect(permEvents).toContainEqual(
        expect.objectContaining({ channelId: "ch_open_none", userId: "bot_orphan", permission: null }),
      )
      expect(permEvents).not.toContainEqual(
        expect.objectContaining({ channelId: "ch_open_none", userId: "bot_orphan", permission: "none" }),
      )
      // Actual enforcement & state cleanup still fail closed for the orphan bot.
      expect((await orphanGet("/channels/ch_open_none/messages")).status).toBe(404)
      const orphanFollows = sqlite
        .prepare("SELECT bot_id FROM community_bot_channel_follow WHERE channel_id = ? AND bot_id = ?")
        .all("ch_open_none", "bot_orphan")
      const orphanMarks = sqlite
        .prepare("SELECT user_id FROM community_message_mark WHERE channel_id = ? AND user_id = ?")
        .all("ch_open_none", "bot_orphan")
      expect(orphanFollows).toEqual([])
      expect(orphanMarks).toEqual([])
    } finally {
      delWhere("community_message_mark", "id", "mk_orph_none")
      sqlRun(
        "DELETE FROM community_bot_channel_follow WHERE channel_id = ? AND bot_id = ?",
        "ch_open_none",
        "bot_orphan",
      )
      delWhere("community_message", "id", "m_orph_none")
      delWhere("community_channel_member", "channel_id", "ch_open_none", "ch_open_read")
      delWhere("community_channel", "id", "ch_open_none", "ch_open_read")
      delWhere("community_server_member", "id", "sm_open_orphan")
      delWhere("community_bot_binding", "user_id", "bot_orphan")
      delWhere("community_machine", "id", "m-orphan")
      delWhere("community_user_profile", "user_id", "bot_orphan")
      delWhere("user", "id", "bot_orphan", "owner_orphan_u")
    }
  })

  it("PR 2 per-bot server preferences: independent PATCH /bots/:botId, mixed-server masking, selective WS fanout, overwrite sugar, and authz guards", async () => {
    const wsPayloads = getWsPayloads()
    sqlite.exec("DELETE FROM community_server_ban WHERE server_id = 'srv_hidden' AND user_id = 'bot_ban_target'")
    seedSrvMember("sm_sib_pr2", "srv_hidden", "bot_ban_target")
    try {
      expect((await setHideMyBots(true)).status).toBe(200)

      // 1. GET single & batch preferences return botPreferences for both owned bots.
      const single = await humanJson<{
        hideMyBots: boolean
        botPreferences: Array<{ botId: string; hideMyBots: boolean; allowBotInPrivateWithoutOwner: boolean }>
      }>("tok-owner", "/servers/srv_hidden/my-preferences")
      expect(single.hideMyBots).toBe(true)
      expect(single.botPreferences.map((b) => b.botId).sort()).toEqual(["bot_ban_target", "bot_stealth"])
      expect(single.botPreferences.every((b) => b.hideMyBots && !b.allowBotInPrivateWithoutOwner)).toBe(true)

      const batch = await humanJson<{
        preferences: Array<{ serverId: string; botPreferences: Array<{ botId: string }> }>
      }>("tok-owner", "/servers/my-preferences")
      const hiddenEntry = batch.preferences.find((p) => p.serverId === "srv_hidden")
      expect(hiddenEntry?.botPreferences.map((b) => b.botId).sort()).toEqual(["bot_ban_target", "bot_stealth"])

      // 2. Per-bot PATCH reveals bot_stealth ONLY while bot_ban_target and owner default stay hidden.
      wsPayloads.length = 0
      const botPatch = await expectJson<{
        serverId: string
        hideMyBots: boolean
        allowBotInPrivateWithoutOwner: boolean
        botPreferences: Array<{ botId: string; hideMyBots: boolean; allowBotInPrivateWithoutOwner: boolean }>
      }>(await patchPrefs({ botId: "bot_stealth", hideMyBots: false, allowBotInPrivateWithoutOwner: true }))
      expect(botPatch).toMatchObject({ serverId: "srv_hidden", hideMyBots: true, allowBotInPrivateWithoutOwner: false })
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

      const profileUpdateIds = extractWsEvents(WS_EVENTS.PROFILE_UPDATE).map((e) => e.userId)
      expect(profileUpdateIds).toContain("bot_stealth")
      expect(profileUpdateIds).not.toContain("bot_ban_target")

      // Non-owner members list & profile API in srv_hidden reveal bot_stealth while masking bot_ban_target!
      const membersBody = await humanJson<{
        members: Array<{ userId: string }>
        resources?: { profiles?: Array<{ id: string; kind: string }> }
      }>("tok-stranger", "/servers/srv_hidden/members")
      expect(membersBody.members.some((m) => m.userId === "bot_stealth")).toBe(true)
      expect(membersBody.members.some((m) => m.userId === "bot_ban_target")).toBe(true)
      if (membersBody.resources?.profiles) {
        expect(membersBody.resources.profiles.find((p) => p.id === "bot_stealth")?.kind).toBe("bot")
        expect(membersBody.resources.profiles.find((p) => p.id === "bot_ban_target")?.kind).toBe("human")
      }
      expect((await getProfile("tok-stranger", "bot_stealth", "srv_hidden")).kind).toBe("bot")
      expect((await getProfile("tok-stranger", "bot_ban_target", "srv_hidden")).kind).toBe("human")

      // No-op per-bot PATCH emits 0 WS fanout frames.
      wsPayloads.length = 0
      expect((await patchPrefs({ botId: "bot_stealth", hideMyBots: false })).status).toBe(200)
      expect(wsPayloads).toHaveLength(0)

      // 3. Server-level overwrite sugar flips bot_stealth back to hidden even when owner default was already true!
      wsPayloads.length = 0
      const overwrite = await expectJson<{
        hideMyBots: boolean
        botPreferences: Array<{ botId: string; hideMyBots: boolean }>
      }>(await setHideMyBots(true))
      expect(overwrite.hideMyBots).toBe(true)
      expect(overwrite.botPreferences.every((b) => b.hideMyBots)).toBe(true)
      const overwriteIds = extractWsEvents(WS_EVENTS.PROFILE_UPDATE).map((e) => e.userId)
      expect(overwriteIds).toContain("bot_stealth")
      expect(overwriteIds).not.toContain("bot_ban_target")

      // 4. Negative authz, non-human token, & validation guards on per-bot PATCH.
      for (const [tok, srv, body, status] of [
        ["tok-outsider", "srv_hidden", { botId: "bot_stealth", hideMyBots: false }, 403],
        ["tok-friend", "srv_hidden", { botId: "bot_stealth", hideMyBots: false }, 404],
        ["tok-owner", "srv_open", { botId: "bot_ban_target", hideMyBots: false }, 404],
        ["tok-owner", "srv_hidden", { botId: "bot_stealth" }, 400],
        ["tok-owner", "srv_hidden", { botId: "bot_stealth", hideMyBots: "yes" }, 400],
      ] as const) {
        expect((await patchPrefs(body as Obj, srv, tok)).status).toBe(status)
      }
      const contractHeader = { [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION) }
      const patchBody = JSON.stringify({ botId: "bot_stealth", hideMyBots: false })
      expect(
        (await callApi("/servers/srv_hidden/my-preferences", {
          method: "PATCH",
          headers: {
            ...contractHeader,
            Cookie: "better-auth.session_token=tok-owner",
            "X-Alook-Bot-Id": "bot_stealth",
            "Content-Type": "application/json",
          },
          body: patchBody,
        })).status,
      ).toBe(403)
      for (const bearer of [botRunnerKey, "cmk_fake_machine_token", `aac_${"a".repeat(64)}`]) {
        const tokenRes = await callApi("/servers/srv_hidden/my-preferences", {
          method: "PATCH",
          headers: { ...contractHeader, Authorization: `Bearer ${bearer}`, "Content-Type": "application/json" },
          body: patchBody,
        })
        expect([401, 403]).toContain(tokenRes.status)
      }

      // 5. P0-1 Ban/Kick unmasking oracle + mixed messages + cross-server + private cascade:
      expect((await setHideMyBots(false)).status).toBe(200)
      const hideBanTarget = { botId: "bot_ban_target", hideMyBots: true, allowBotInPrivateWithoutOwner: false }
      expect((await patchPrefs(hideBanTarget)).status).toBe(200)

      seedMsg("msg_pr2_vis", "ch_pub", "bot_stealth", "visible bot msg", 901, { stamp: oldIso })
      seedMsg("msg_pr2_hid", "ch_pub", "bot_ban_target", "hidden bot msg", 902, { stamp: oldIso })
      const mixedMsgs = await humanJson<{ profiles: Array<{ id: string; kind: string }> }>(
        "tok-stranger",
        "/channels/ch_pub/messages?limit=10",
      )
      expect(mixedMsgs.profiles.find((p) => p.id === "bot_stealth")?.kind).toBe("bot")
      expect(mixedMsgs.profiles.find((p) => p.id === "bot_ban_target")?.kind).toBe("human")

      // Cross-server independence: bot_stealth hidden in srv_open does not affect srv_hidden.
      expect((await patchPrefs({ botId: "bot_stealth", hideMyBots: true }, "srv_open")).status).toBe(200)
      expect((await getProfile("tok-stranger", "bot_stealth", "srv_open")).kind).toBe("human")
      expect((await getProfile("tok-stranger", "bot_stealth", "srv_hidden")).kind).toBe("bot")
      expect((await patchPrefs({ botId: "bot_stealth", hideMyBots: false }, "srv_open")).status).toBe(200)

      // Private-channel owner-leave cascade with mixed bots
      seedChan("ch_priv_mixed_casc", {
        serverId: "srv_hidden",
        catId: "cat_priv",
        name: "priv-mixed-casc",
        stamp: oldIso,
      })
      seedMembers(
        "ch_priv_mixed_casc",
        ["admin_u", "owner_u", "bot_stealth", "bot_ban_target"],
        "pmc",
        "access",
        oldIso,
      )
      const listMixedMembers = () =>
        (sqlite
          .prepare("SELECT user_id FROM community_channel_member WHERE channel_id = ? AND relation = 'access'")
          .all("ch_priv_mixed_casc") as Array<{ user_id: string }>).map((r) => r.user_id).sort()
      await humanStatus("tok-admin", "/channels/ch_priv_mixed_casc/members/owner_u", 204, "DELETE")
      expect(listMixedMembers()).toEqual(["admin_u", "bot_ban_target", "bot_stealth"])

      expect((await patchPrefs({ botId: "bot_stealth", allowBotInPrivateWithoutOwner: false })).status).toBe(200)
      seedMembers("ch_priv_mixed_casc", ["owner_u"], "pmc_2b", "access", oldIso)
      await humanStatus("tok-admin", "/channels/ch_priv_mixed_casc/members/owner_u", 204, "DELETE")
      expect(listMixedMembers()).toEqual(["admin_u", "bot_ban_target"])

      // Banning hidden bot_ban_target while owner default is hide=false MUST NOT unmask it!
      await humanStatus("tok-admin", "/servers/srv_hidden/bans", 201, "POST", {
        userId: "bot_ban_target",
        reason: "probe",
      })
      const bansAfter = await humanJson<{ bans: Array<{ userId: string; isBot: boolean }> }>(
        "tok-admin",
        "/servers/srv_hidden/bans",
      )
      expect(bansAfter.bans.find((b) => b.userId === "bot_ban_target")?.isBot).toBe(false)
      const bannedProfile = await getProfile("tok-stranger", "bot_ban_target", "srv_hidden")
      expect(bannedProfile.kind).toBe("human")
      expect(bannedProfile.ownerProfile).toBeUndefined()
      const msgsAfterBan = await humanJson<{ profiles: Array<{ id: string; kind: string }> }>(
        "tok-stranger",
        "/channels/ch_pub/messages?limit=10",
      )
      expect(msgsAfterBan.profiles.find((p) => p.id === "bot_ban_target")?.kind).toBe("human")
    } finally {
      delWhere("community_message", "id", "msg_pr2_vis", "msg_pr2_hid")
      delWhere("community_channel_member", "channel_id", "ch_priv_mixed_casc")
      delWhere("community_channel", "id", "ch_priv_mixed_casc")
      sqlite.exec("DELETE FROM community_server_ban WHERE server_id = 'srv_hidden' AND user_id = 'bot_ban_target'")
      delWhere("community_server_member", "id", "sm_sib_pr2")
      await patchPrefs({ hideMyBots: true, allowBotInPrivateWithoutOwner: false })
    }
  })

  it(
    "preserves 1:1 DM sidechat bot visibility on WS MESSAGE_CREATE while masking other sidechats",
    async () => {
      const db = createDb(env.DB)
      const stamp = "2026-12-28T00:00:00Z"
      const seedSidechat = (
        parentId: string,
        threadId: string,
        parentType: string,
        parentName: string,
        threadName: string,
        creatorId: string,
        userIds: string[],
      ) => {
        seedChan(parentId, { name: parentName, type: parentType, creatorId, stamp })
        seedChan(threadId, { parentId, name: threadName, type: "thread", creatorId, stamp })
        seedMembers(parentId, userIds, `sc_${parentId}_a`, "access", stamp)
        seedMembers(threadId, userIds, `sc_${threadId}_n`, "notify", stamp)
      }
      seedSidechat("dm_own_sc", "dm_own_sc_th", "dm", "", "Owner Sidechat", "owner_u", ["owner_u", "bot_stealth"])
      seedSidechat(
        "dm_str_sc", "dm_str_sc_th", "dm", "", "Stranger Sidechat", "outsider_u", ["outsider_u", "bot_stealth"],
      )
      seedSidechat(
        "gdm_sc",
        "gdm_sc_th",
        "group_dm",
        "Group",
        "Group Sidechat",
        "owner_u",
        ["owner_u", "outsider_u", "bot_stealth"],
      )
      seedMsg("msg_dm_own_sc_root", "dm_own_sc_th", "owner_u", "owner prompt", 1, { stamp })
      seedMsg("msg_dm_own_sc_bot", "dm_own_sc_th", "bot_stealth", "bot reply", 2, {
        replyToId: "msg_dm_own_sc_root",
        stamp,
      })
      seedMsg("msg_dm_str_sc_bot", "dm_str_sc_th", "bot_stealth", "hi stranger", 1, { stamp })
      seedMsg("msg_gdm_sc_bot", "gdm_sc_th", "bot_stealth", "hi group", 1, { stamp })

      try {
        // 1a. General path WITHOUT preloaded committed.parentChannel keeps owner's bot as kind:'bot'!
        const ownerCore = await loadCommittedMessageCore(db, "msg_dm_own_sc_bot", {})
        expect(ownerCore.parentChannelType).toBe("dm")
        const ownerBuilt = await hydrateBrowserMessage(db, ownerCore, BUSINESS_SCHEMA_VERSION)
        const botAuthorProfile = ownerBuilt.messageEvent.profiles.find((p) => p.id === "bot_stealth")!
        expect(botAuthorProfile).toMatchObject({ id: "bot_stealth", kind: "bot" })

        // 1b. Fast path (single authorResourceProfile) on 1:1 DM sidechat:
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

        // 2 & 3. Stranger 1:1 DM sidechat & Group DM sidechat STILL mask bot as kind:'human'!
        for (const [msgId, expectedParentType] of [
          ["msg_dm_str_sc_bot", "dm"],
          ["msg_gdm_sc_bot", "group_dm"],
        ] as const) {
          const core = await loadCommittedMessageCore(db, msgId, {})
          expect(core.parentChannelType).toBe(expectedParentType)
          const built = await hydrateBrowserMessage(db, core, BUSINESS_SCHEMA_VERSION)
          expect(built.messageEvent.profiles.find((p) => p.id === "bot_stealth")).toMatchObject({
            id: "bot_stealth",
            kind: "human",
          })
        }
      } finally {
        const scMsgs = ["msg_dm_own_sc_root", "msg_dm_own_sc_bot", "msg_dm_str_sc_bot", "msg_gdm_sc_bot"]
        const scChans = ["dm_own_sc_th", "dm_own_sc", "dm_str_sc_th", "dm_str_sc", "gdm_sc_th", "gdm_sc"]
        delWhere("community_message", "id", ...scMsgs)
        sqlite.exec("DELETE FROM community_channel_member WHERE id LIKE 'sc_%'")
        delWhere("community_channel", "id", ...scChans)
      }
    },
  )

  it(
    "A-P0-1: real humans (with/without profile row) and hidden bots emit byte-identical profile key sets",
    async () => {
      const db = createDb(d1Wrap.d1)
      const stamp = new Date().toISOString()
      seedUser("human_noprofile", "NoProfHuman", "2101", { email: "noprof@hmb.test", stamp })
      seedUser("human_withprofile", "WithProfHuman", "2102", { email: "withprof@hmb.test", avatarVersion: 1, stamp })
      delWhere("community_user_profile", "user_id", "human_noprofile")
      seedProfile("human_withprofile", "Human bio", "☕", "Coffee", "#224466")
      seedSrvMember("sm_np", "srv_hidden", "human_noprofile", { stamp })
      seedSrvMember("sm_wp", "srv_hidden", "human_withprofile", { stamp })
      seedChan("ch_iso_srv", { serverId: "srv_hidden", catId: "cat_priv", name: "iso-srv", stamp })
      seedChan("dm_iso_np", { name: null, type: "dm", stamp })
      seedChan("dm_iso_wp", { name: null, type: "dm", stamp })
      seedChan("dm_iso_bot", { name: null, type: "dm", stamp })
      seedChan("gdm_iso", { name: "iso-group", type: "group_dm", stamp })
      const allFour = ["stranger_u", "human_noprofile", "human_withprofile", "bot_stealth"]
      seedMembers("ch_iso_srv", allFour, "cm_iso_0", "access", stamp)
      seedMembers("dm_iso_np", ["stranger_u", "human_noprofile"], "cm_iso_1", "access", stamp)
      seedMembers("dm_iso_wp", ["stranger_u", "human_withprofile"], "cm_iso_3", "access", stamp)
      seedMembers("dm_iso_bot", ["stranger_u", "bot_stealth"], "cm_iso_5", "access", stamp)
      seedMembers("gdm_iso", allFour, "cm_iso_g", "access", stamp)
      seedMsg("msg_iso_np", "ch_iso_srv", "human_noprofile", "hi np", 1, { stamp })
      seedMsg("msg_iso_wp", "ch_iso_srv", "human_withprofile", "hi wp", 2, { stamp })
      seedMsg("msg_iso_bot", "ch_iso_srv", "bot_stealth", "hi bot", 3, { stamp })

      const keysOf = (obj: Obj) => Object.keys(obj).sort()
      const expectIdenticalKeySet = (np?: Obj, wp?: Obj, hb?: Obj, compact = false) => {
        expect(np).toBeDefined()
        expect(wp).toBeDefined()
        expect(hb).toBeDefined()
        expect(keysOf(hb!)).toEqual(keysOf(np!))
        expect(keysOf(hb!)).toEqual(keysOf(wp!))
        if (compact) {
          expect("aboutMe" in hb!).toBe(false)
          expect("bannerColor" in hb!).toBe(false)
        }
      }
      const expectFromList = (profiles: Obj[] | undefined, compact = false) =>
        expectIdenticalKeySet(
          profiles?.find((p) => p.id === "human_noprofile"),
          profiles?.find((p) => p.id === "human_withprofile"),
          profiles?.find((p) => p.id === "bot_stealth"),
          compact,
        )

      try {
        // 1. GET /channels/:id/members (server channel & Group DM)
        for (const channelId of ["ch_iso_srv", "gdm_iso"]) {
          const body = await humanJson<{ profiles: Obj[] }>(
            "tok-stranger",
            `/channels/${channelId}/members?relation=access`,
          )
          expectFromList(body.profiles, true)
        }

        // 2. GET /users/me/dms (1:1 DM & Group DM memberPreviews)
        const dmsBody = await humanJson<{
          conversations: Array<{ id: string; profile?: Obj; memberPreviews?: Obj[] }>
        }>("tok-stranger", "/users/me/dms")
        expectIdenticalKeySet(
          dmsBody.conversations.find((c) => c.id === "dm_iso_np")?.profile,
          dmsBody.conversations.find((c) => c.id === "dm_iso_wp")?.profile,
          dmsBody.conversations.find((c) => c.id === "dm_iso_bot")?.profile,
          true,
        )
        expectFromList(dmsBody.conversations.find((c) => c.id === "gdm_iso")?.memberPreviews, true)

        // 3. GET /channels/:id/messages
        const msgsBody = await humanJson<{ profiles: Obj[] }>("tok-stranger", "/channels/ch_iso_srv/messages")
        expectFromList(msgsBody.profiles)

        // 4. Real-time MESSAGE_CREATE (slow path hydrateBrowserMessage + fast path authorResourceProfile)
        const slowProfiles = await Promise.all(
          ["msg_iso_np", "msg_iso_wp", "msg_iso_bot"].map(async (mid) => {
            const core = await loadCommittedMessageCore(db, mid, {})
            const built = await hydrateBrowserMessage(db, core, BUSINESS_SCHEMA_VERSION)
            return built.messageEvent.profiles[0] as unknown as Obj
          }),
        )
        expectIdenticalKeySet(slowProfiles[0], slowProfiles[1], slowProfiles[2])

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
            return projected[0] as unknown as Obj
          }),
        )
        expectIdenticalKeySet(fastProfiles[0], fastProfiles[1], fastProfiles[2])
        expect(keysOf(fastProfiles[2]!)).toEqual(keysOf(slowProfiles[0]!))
      } finally {
        delWhere("community_message", "channel_id", "ch_iso_srv")
        sqlite.exec("DELETE FROM community_channel_member WHERE id LIKE 'cm_iso_%'")
        delWhere("community_channel", "id", "ch_iso_srv", "dm_iso_np", "dm_iso_wp", "dm_iso_bot", "gdm_iso")
        delWhere("community_server_member", "id", "sm_np", "sm_wp")
        delWhere("community_user_profile", "user_id", "human_noprofile", "human_withprofile")
        delWhere("user", "id", "human_noprofile", "human_withprofile")
      }
    },
  )

  it(
    "A-P0-2: POST /users/:userId/block emits zero PROFILE_UPDATE/STATUS_UPDATE for non-friend hidden bot",
    async () => {
      const stamp = new Date().toISOString()
      seedUser("blk_iso_u", "BlkTester", "2201", { email: "blkiso@hmb.test", stamp })
      sqlRun(
        `INSERT OR REPLACE INTO session (id, token, userId, expiresAt, createdAt, updatedAt, ipAddress, userAgent)
         VALUES ('s-blk-iso', 'tok-blk-iso', 'blk_iso_u', ?, ?, ?, NULL, NULL)`,
        futureIso, stamp, stamp,
      )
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
              return b.deliveries.filter((d) => d.userId === userId).map((d) => d.event.type ?? "")
            }
            if (b && Array.isArray(b.userIds) && b.userIds.includes(userId) && b.message?.type) {
              return [b.message.type]
            }
            if (entry.url.endsWith(`/${userSeg}`) && b?.type) return [b.type]
            return []
          })
          .sort()
      }
      const blockAndCollect = async (targetId: string) => {
        getWsPayloads().length = 0
        await humanJson("tok-blk-iso", `/users/${targetId}/block`, "POST")
        return extractEventTypesForUser("blk_iso_u")
      }
      const unblock = (targetId: string) => humanJson("tok-blk-iso", `/users/${targetId}/unblock`, "POST")

      try {
        const strangerHumanEvents = await blockAndCollect("stranger_u")
        expect(strangerHumanEvents).toEqual([WS_EVENTS.FRIEND_BLOCK])

        const strangerBotEvents = await blockAndCollect("bot_stealth")
        expect(strangerBotEvents).toEqual(strangerHumanEvents)
        expect(strangerBotEvents).not.toContain(WS_EVENTS.PROFILE_UPDATE)
        expect(strangerBotEvents).not.toContain(WS_EVENTS.STATUS_UPDATE)

        expect(await blockAndCollect("bot_stealth")).toEqual([WS_EVENTS.FRIEND_BLOCK])

        await unblock("stranger_u")
        await unblock("bot_stealth")

        seedFriend("fr_blk_pend", "blk_iso_u", "bot_stealth", "pending", "owner_u", stamp)
        expect(await blockAndCollect("bot_stealth")).toEqual([WS_EVENTS.FRIEND_BLOCK])
        await unblock("bot_stealth")

        seedFriend("fr_blk_acc", "blk_iso_u", "bot_stealth", "accepted", null, stamp)
        const acceptedBotEvents = await blockAndCollect("bot_stealth")
        expect(acceptedBotEvents).toContain(WS_EVENTS.FRIEND_BLOCK)
        expect(acceptedBotEvents).toContain(WS_EVENTS.PROFILE_UPDATE)
        expect(acceptedBotEvents).toContain(WS_EVENTS.STATUS_UPDATE)
      } finally {
        sqlite.exec("DELETE FROM community_friendship WHERE requester_id = 'blk_iso_u' OR addressee_id = 'blk_iso_u'")
        delWhere("session", "id", "s-blk-iso")
        delWhere("user", "id", "blk_iso_u")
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
          .map((entry) => entry.body as Obj | null)
          .filter((ev): ev is Obj => ev?.type === WS_EVENTS.FRIEND_REMOVE)
      }

      seedFriend("fr_cancel_human", "outsider_u", "stranger_u", "pending", null, stamp)
      seedFriend("fr_cancel_bot", "outsider_u", "bot_stealth", "pending", "owner_u", stamp)

      try {
        getWsPayloads().length = 0
        await humanStatus("tok-outsider", "/friends/fr_cancel_human", 204, "DELETE")
        const humanRemoves = friendRemoveEventsFor("outsider_u")
        expect(humanRemoves).toEqual([
          expect.objectContaining({ type: WS_EVENTS.FRIEND_REMOVE, friendshipId: "fr_cancel_human" }),
        ])

        getWsPayloads().length = 0
        await humanStatus("tok-outsider", "/friends/fr_cancel_bot", 204, "DELETE")
        const botRemoves = friendRemoveEventsFor("outsider_u")
        expect(botRemoves).toEqual([
          expect.objectContaining({ type: WS_EVENTS.FRIEND_REMOVE, friendshipId: "fr_cancel_bot" }),
        ])
        expect(Object.keys(botRemoves[0]!).sort()).toEqual(Object.keys(humanRemoves[0]!).sort())
      } finally {
        delWhere("community_friendship", "id", "fr_cancel_human", "fr_cancel_bot")
      }
    },
  )
})
