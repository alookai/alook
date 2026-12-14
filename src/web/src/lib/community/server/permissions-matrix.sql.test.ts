import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { NextRequest } from "next/server"
import { createCommunitySqliteDb } from "@/test/community-sqlite-db"
import { queries } from "@alook/shared/db"

const state = vi.hoisted(() => ({
  db: null as unknown,
  actor: { kind: "human" as "human" | "bot", userId: "u_owner", email: "owner@example.test" },
  fanOutServer: vi.fn(async () => {}),
  fanOutChannel: vi.fn(async () => {}),
  fanOutUsers: vi.fn(async () => {}),
  broadcastUser: vi.fn(async () => {}),
  broadcastDeliveries: vi.fn(async () => {}),
}))

vi.mock("@opennextjs/cloudflare", () => ({
  getCloudflareContext: async () => ({
    env: { DB: {}, COMMUNITY_MEDIA: { delete: vi.fn() } },
    ctx: { waitUntil: vi.fn() },
  }),
}))

vi.mock("@/lib/db", () => ({
  getDb: () => state.db,
  getPrimaryDb: () => state.db,
}))

vi.mock("@/lib/community/server/fanout.server", () => ({
  fanOutToServerMembers: (...a: unknown[]) => state.fanOutServer(...a),
  fanOutToChannel: (...a: unknown[]) => state.fanOutChannel(...a),
  fanOutToUsers: (...a: unknown[]) => state.fanOutUsers(...a),
  broadcastToUserSafe: (...a: unknown[]) => state.broadcastUser(...a),
  broadcastDeliveriesSafe: (...a: unknown[]) => state.broadcastDeliveries(...a),
}))

vi.mock("@/lib/middleware/auth", () => ({
  humanAuthPolicy: {
    resolve: async () => ({
      context: {
        env: { DB: {}, COMMUNITY_MEDIA: { delete: vi.fn() } },
        userId: state.actor.userId,
        email: state.actor.email,
      },
    }),
  },
}))

vi.mock("@/lib/middleware/community-actor", () => ({
  communityActorPolicy: () => ({
    resolve: async () => ({
      context: {
        env: { DB: {} },
        actor: state.actor,
      },
    }),
  }),
  rejectBot: (actor: { kind: string }) => {
    if (actor.kind === "bot") {
      return Response.json({ error: "forbidden: not available to bots" }, { status: 403 })
    }
    return null
  },
  requireBot: (actor: { kind: string; userId: string }) =>
    actor.kind === "bot"
      ? { ok: true, bot: actor }
      : { ok: false, response: Response.json({ error: "forbidden: bot-only endpoint" }, { status: 403 }) },
}))

vi.mock("@/lib/middleware/idempotency", () => ({
  withIdempotency: async (_req: unknown, _opts: unknown, handler: () => Promise<Response>) => handler(),
}))

vi.mock("@/lib/community/server/message-dispatcher.server", () => ({
  dispatchCommittedMessage: vi.fn(async () => ({ localWakes: [] })),
}))

vi.mock("@/lib/community/social/member-presence", async () => {
  const actual = await vi.importActual<typeof import("@/lib/community/social/member-presence")>(
    "@/lib/community/social/member-presence",
  )
  return {
    ...actual,
    fetchOnlineUserIds: vi.fn(async () => new Set<string>()),
  }
})

import { PATCH as patchServer } from "@/app/api/community/servers/[id]/route"
import { POST as createInvite } from "@/app/api/community/servers/[id]/invites/route"
import { DELETE as revokeInvite } from "@/app/api/community/invites/[token]/route"
import { POST as transferOwnership } from "@/app/api/community/servers/[id]/transfer-ownership/route"
import { GET as getMyPreferences, PATCH as patchMyPreferences } from "@/app/api/community/servers/[id]/my-preferences/route"
import { GET as listServerMembers } from "@/app/api/community/servers/[id]/members/route"
import { GET as searchServerMembers } from "@/app/api/community/servers/[id]/members/search/route"
import { POST as createChannel } from "@/app/api/community/channels/route"
import { GET as getChannel, PATCH as patchChannel } from "@/app/api/community/channels/[id]/route"
import { POST as addChannelMember } from "@/app/api/community/channels/[id]/members/route"
import { DELETE as removeChannelMember } from "@/app/api/community/channels/[id]/members/[userId]/route"
import { POST as postMessage } from "@/app/api/community/channels/[id]/messages/route"
import { GET as getNotifications } from "@/app/api/community/users/me/notifications/route"
import { PUT as putServerNotif, DELETE as deleteServerNotif } from "@/app/api/community/users/me/notifications/server/[id]/route"
import { PUT as putChannelNotif, DELETE as deleteChannelNotif } from "@/app/api/community/users/me/notifications/channel/[id]/route"
import { DELETE as deleteOwnerBotServerNotif } from "@/app/api/community/bots/[id]/notifications/server/[scopeId]/route"
import { PUT as putProperty, DELETE as deleteProperty } from "@/app/api/community/messages/[id]/properties/route"
import { requireMessageSurfaceAccess } from "@/lib/community/server/permissions.server"
import { authorizeReaction } from "@/lib/community/server/reaction-access.server"

function jsonReq(url: string, method: string, body?: unknown) {
  return new NextRequest(`https://app.example.test${url}`, {
    method,
    headers: { "Content-Type": "application/json" },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  })
}

function asHuman(userId: string) {
  state.actor = { kind: "human", userId, email: `${userId}@example.test` }
}

function asBot(userId: string) {
  state.actor = { kind: "bot", userId, email: `${userId}@example.test` }
}

describe("server permissions system contract matrix (real SQLite)", () => {
  let fixture: ReturnType<typeof createCommunitySqliteDb>

  beforeEach(() => {
    vi.clearAllMocks()
    fixture = createCommunitySqliteDb()
    state.db = fixture.db

    fixture.sqlite.exec(`
      INSERT INTO user (id, name, email, discriminator, isBot, ownerUserId, avatarVersion) VALUES
        ('u_owner', 'Owner', 'owner@t.test', '0001', 0, NULL, 0),
        ('u_admin', 'Admin', 'admin@t.test', '0002', 0, NULL, 0),
        ('u_member', 'Member', 'member@t.test', '0003', 0, NULL, 0),
        ('u_botowner', 'BotOwner', 'botowner@t.test', '0004', 0, NULL, 0),
        ('u_outsider', 'Outsider', 'outsider@t.test', '0005', 0, NULL, 0),
        ('b_owned', 'OwnedBot', 'bot@t.test', '9001', 1, 'u_botowner', 0);

      INSERT INTO community_server (id, name, discriminator, description, owner_id, created_at) VALUES
        ('s1', 'alook', '5620', '', 'u_owner', '2026-10-01T00:00:00.000Z');

      INSERT INTO community_server_member (id, server_id, user_id, role, joined_at) VALUES
        ('sm_owner', 's1', 'u_owner', 'owner', '2026-10-01T00:00:00.000Z'),
        ('sm_admin', 's1', 'u_admin', 'admin', '2026-10-01T00:00:01.000Z'),
        ('sm_member', 's1', 'u_member', 'member', '2026-10-01T00:00:02.000Z'),
        ('sm_botowner', 's1', 'u_botowner', 'member', '2026-10-01T00:00:03.000Z'),
        ('sm_bot', 's1', 'b_owned', 'member', '2026-10-01T00:00:04.000Z');

      INSERT INTO community_category (id, server_id, name, position, private, creator_id) VALUES
        ('cat_pub', 's1', 'Public', 0, 0, 'u_owner'),
        ('cat_priv', 's1', 'Private', 1, 1, 'u_owner');

      INSERT INTO community_channel (id, server_id, category_id, name, type, position, creator_id, created_at) VALUES
        ('ch_pub', 's1', 'cat_pub', 'announcements', 'text', 0, 'u_owner', '2026-10-01T00:00:00.000Z'),
        ('ch_priv', 's1', 'cat_priv', 'secret', 'text', 0, 'u_member', '2026-10-01T00:00:00.000Z');

      INSERT INTO community_channel_member (id, channel_id, user_id, relation, source, added_by, added_at, has_unread) VALUES
        ('cm_member', 'ch_priv', 'u_member', 'access', 'added', 'u_member', '2026-10-01T00:00:00.000Z', 0);

      INSERT INTO community_message_seq (channel_id, next_seq) VALUES
        ('ch_pub', 1),
        ('ch_priv', 0);
      INSERT INTO community_message (id, author_id, content, type, channel_id, seq, created_at) VALUES
        ('m_pub_1', 'u_owner', 'Welcome', 'default', 'ch_pub', 1, '2026-10-01T00:01:00.000Z');
      INSERT INTO community_channel (id, server_id, name, type, parent_channel_id, parent_message_id, creator_id, created_at) VALUES
        ('th_pub_1', 's1', 'Welcome thread', 'thread', 'ch_pub', 'm_pub_1', 'u_owner', '2026-10-01T00:02:00.000Z');
    `)
  })

  afterEach(() => {
    fixture.sqlite.close()
  })

  it("enforces server invitePolicy and privateChannelCreatePolicy across roles", async () => {
    // Default policy ("everyone") allows regular member to create invites and private channels.
    asHuman("u_member")
    expect((await createInvite(jsonReq("/api/community/servers/s1/invites", "POST", {}), { params: { id: "s1" } } as any)).status).toBe(201)
    expect(
      (await createChannel(jsonReq("/api/community/channels", "POST", { type: "text", serverId: "s1", categoryId: "cat_priv", name: "m-room" }), {} as any)).status,
    ).toBe(201)
    // Public channel creation remains admin-only.
    expect(
      (await createChannel(jsonReq("/api/community/channels", "POST", { type: "text", serverId: "s1", categoryId: "cat_pub", name: "m-pub" }), {} as any)).status,
    ).toBe(403)
    // Member cannot edit server policies.
    expect(
      (await patchServer(jsonReq("/api/community/servers/s1", "PATCH", { invitePolicy: "admins_only" }), { params: { id: "s1" } } as any)).status,
    ).toBe(403)

    // Non-admin is rejected on every capability group of PATCH /servers/[id].
    asHuman("u_member")
    expect((await patchServer(jsonReq("/api/community/servers/s1", "PATCH", { name: "hijack" }), { params: { id: "s1" } } as any)).status).toBe(403)
    expect((await patchServer(jsonReq("/api/community/servers/s1", "PATCH", { invitePolicy: "admins_only" }), { params: { id: "s1" } } as any)).status).toBe(403)
    expect((await patchServer(jsonReq("/api/community/servers/s1", "PATCH", { defaultNotificationLevel: "mentions" }), { params: { id: "s1" } } as any)).status).toBe(403)
    expect((await patchServer(jsonReq("/api/community/servers/s1", "PATCH", { theme: "dark" }), { params: { id: "s1" } } as any)).status).toBe(403)

    // Invite revocation honors server.revoke_invite: creator = 204, other member = 403, admin = 204.
    const memberInvite1 = (await (
      await createInvite(jsonReq("/api/community/servers/s1/invites", "POST", {}), { params: { id: "s1" } } as any)
    ).json()) as { invite: { token: string } }
    asHuman("u_botowner")
    expect((await revokeInvite(jsonReq(`/api/community/invites/${memberInvite1.invite.token}`, "DELETE"), { params: { token: memberInvite1.invite.token } } as any)).status).toBe(403)
    asHuman("u_member")
    expect((await revokeInvite(jsonReq(`/api/community/invites/${memberInvite1.invite.token}`, "DELETE"), { params: { token: memberInvite1.invite.token } } as any)).status).toBe(204)
    const memberInvite2 = (await (
      await createInvite(jsonReq("/api/community/servers/s1/invites", "POST", {}), { params: { id: "s1" } } as any)
    ).json()) as { invite: { token: string } }
    asHuman("u_admin")
    expect((await revokeInvite(jsonReq(`/api/community/invites/${memberInvite2.invite.token}`, "DELETE"), { params: { token: memberInvite2.invite.token } } as any)).status).toBe(204)

    // Admin tightens both policies to admins_only and sets/clears server theme.
    asHuman("u_admin")
    expect(
      (await patchServer(jsonReq("/api/community/servers/s1", "PATCH", { theme: "INVALID THEME!" }), { params: { id: "s1" } } as any)).status,
    ).toBe(400)
    const patchRes = await patchServer(
      jsonReq("/api/community/servers/s1", "PATCH", {
        invitePolicy: "admins_only",
        privateChannelCreatePolicy: "admins_only",
        theme: "technostalgia-dark",
      }),
      { params: { id: "s1" } } as any,
    )
    expect(patchRes.status).toBe(200)
    expect((await queries.communityServer.getServer(fixture.db, "s1"))?.theme).toBe("technostalgia-dark")
    expect(
      (await patchServer(jsonReq("/api/community/servers/s1", "PATCH", { theme: null }), { params: { id: "s1" } } as any)).status,
    ).toBe(200)
    expect((await queries.communityServer.getServer(fixture.db, "s1"))?.theme).toBeNull()

    // Regular member is now blocked; admin & owner remain allowed; outsider blocked.
    asHuman("u_member")
    expect((await createInvite(jsonReq("/api/community/servers/s1/invites", "POST", {}), { params: { id: "s1" } } as any)).status).toBe(403)
    expect(
      (await createChannel(jsonReq("/api/community/channels", "POST", { type: "text", serverId: "s1", categoryId: "cat_priv", name: "m-room-2" }), {} as any)).status,
    ).toBe(403)

    asHuman("u_admin")
    expect((await createInvite(jsonReq("/api/community/servers/s1/invites", "POST", {}), { params: { id: "s1" } } as any)).status).toBe(201)
    expect(
      (await createChannel(jsonReq("/api/community/channels", "POST", { type: "text", serverId: "s1", categoryId: "cat_priv", name: "a-room" }), {} as any)).status,
    ).toBe(201)

    asHuman("u_outsider")
    expect((await createInvite(jsonReq("/api/community/servers/s1/invites", "POST", {}), { params: { id: "s1" } } as any)).status).toBe(403)
  })

  it("enforces zero admin bypass on private channels", async () => {
    asHuman("u_admin")
    expect((await getChannel(jsonReq("/api/community/channels/ch_priv", "GET"), { params: { id: "ch_priv" } } as any)).status).toBe(403)
    expect(
      (await patchChannel(jsonReq("/api/community/channels/ch_priv", "PATCH", { topic: "hijack" }), { params: { id: "ch_priv" } } as any)).status,
    ).toBe(403)
    expect(
      (await addChannelMember(jsonReq("/api/community/channels/ch_priv/members", "POST", { userId: "u_admin" }), { params: { id: "ch_priv" } } as any)).status,
    ).toBe(403)
    expect(
      (await postMessage(jsonReq("/api/community/channels/ch_priv/messages", "POST", { content: "snoop" }), { params: { id: "ch_priv" } } as any)).status,
    ).toBe(403)
  })

  it("transfers ownership atomically with CAS and rejects invalid targets/actors", async () => {
    // Non-owner cannot transfer.
    asHuman("u_admin")
    expect(
      (await transferOwnership(jsonReq("/api/community/servers/s1/transfer-ownership", "POST", { targetUserId: "u_member" }), { params: { id: "s1" } } as any)).status,
    ).toBe(403)

    // Owner cannot transfer to self, bot, or outsider.
    asHuman("u_owner")
    expect(
      (await transferOwnership(jsonReq("/api/community/servers/s1/transfer-ownership", "POST", { targetUserId: "u_owner" }), { params: { id: "s1" } } as any)).status,
    ).toBe(400)
    expect(
      (await transferOwnership(jsonReq("/api/community/servers/s1/transfer-ownership", "POST", { targetUserId: "b_owned" }), { params: { id: "s1" } } as any)).status,
    ).toBe(400)
    expect(
      (await transferOwnership(jsonReq("/api/community/servers/s1/transfer-ownership", "POST", { targetUserId: "u_outsider" }), { params: { id: "s1" } } as any)).status,
    ).toBe(400)

    // Valid transfer swaps owner_id and roles (old owner -> admin, target -> owner).
    const okRes = await transferOwnership(
      jsonReq("/api/community/servers/s1/transfer-ownership", "POST", { targetUserId: "u_member" }),
      { params: { id: "s1" } } as any,
    )
    expect(okRes.status).toBe(200)
    const srv = await queries.communityServer.getServer(fixture.db, "s1")
    expect(srv?.ownerId).toBe("u_member")
    expect((await queries.communityMember.getMember(fixture.db, "s1", "u_member"))?.role).toBe("owner")
    expect((await queries.communityMember.getMember(fixture.db, "s1", "u_owner"))?.role).toBe("admin")
    expect(state.fanOutServer).toHaveBeenCalledWith("s1", expect.objectContaining({ type: "community:server.update", changes: { ownerId: "u_member" } }))

    // Former owner cannot transfer again.
    expect(
      (await transferOwnership(jsonReq("/api/community/servers/s1/transfer-ownership", "POST", { targetUserId: "u_admin" }), { params: { id: "s1" } } as any)).status,
    ).toBe(403)

    // Concurrent race: target leaves AFTER pre-check and BEFORE atomic batch -> owner_id & roles remain untouched.
    const originalBatch = fixture.db.batch.bind(fixture.db)
    let raced = false
    const raceDb = new Proxy(fixture.db, {
      get(target, prop, receiver) {
        if (prop === "batch") {
          return async (statements: any) => {
            if (!raced) {
              raced = true
              await new Promise<void>((resolve) => {
                setTimeout(() => {
                  fixture.sqlite.exec("DELETE FROM community_server_member WHERE server_id = 's1' AND user_id = 'u_admin'")
                  resolve()
                }, 0)
              })
            }
            return originalBatch(statements)
          }
        }
        return Reflect.get(target, prop, receiver)
      },
    })
    const raceResult = await queries.communityServer.transferServerOwnership(raceDb, {
      serverId: "s1",
      currentOwnerId: "u_member",
      targetUserId: "u_admin",
    })
    expect(raceResult).toEqual({ ok: false, reason: "target_not_member" })
    expect((await queries.communityServer.getServer(fixture.db, "s1"))?.ownerId).toBe("u_member")
    expect((await queries.communityMember.getMember(fixture.db, "s1", "u_member"))?.role).toBe("owner")
  })

  it("enforces read-only posting_policy on top-level channels and child threads while keeping reactions open", async () => {
    // Non-admin private creator cannot set postingPolicy.
    asHuman("u_member")
    expect(
      (await patchChannel(jsonReq("/api/community/channels/ch_priv", "PATCH", { postingPolicy: "admins_only" }), { params: { id: "ch_priv" } } as any)).status,
    ).toBe(403)

    // Admin sets announcements channel to read-only.
    asHuman("u_admin")
    expect(
      (await patchChannel(jsonReq("/api/community/channels/ch_pub", "PATCH", { postingPolicy: "admins_only" }), { params: { id: "ch_pub" } } as any)).status,
    ).toBe(200)

    // Member sees canRead=true, canSend=false, canCreateDiscussion=false; cannot post or start/reply thread; can still pass surface read gate (reactions).
    asHuman("u_member")
    const chRead = await getChannel(jsonReq("/api/community/channels/ch_pub", "GET"), { params: { id: "ch_pub" } } as any)
    expect(chRead.status).toBe(200)
    expect(await chRead.json()).toMatchObject({
      channel: { id: "ch_pub", postingPolicy: "admins_only" },
      access: { canRead: true, canSend: false, canCreateDiscussion: false },
    })
    expect(
      (await postMessage(jsonReq("/api/community/channels/ch_pub/messages", "POST", { content: "hi" }), { params: { id: "ch_pub" } } as any)).status,
    ).toBe(403)
    expect(
      (await postMessage(jsonReq("/api/community/channels/th_pub_1/messages", "POST", { content: "reply" }), { params: { id: "th_pub_1" } } as any)).status,
    ).toBe(403)
    expect(
      (await createChannel(jsonReq("/api/community/channels", "POST", { type: "thread", messageId: "m_pub_1", name: "sub" }), {} as any)).status,
    ).toBe(403)
    expect((await requireMessageSurfaceAccess(fixture.db, "ch_pub", "u_member")).ok).toBe(true)
    // Reactions remain open on read-only channels for both humans and bots (`channel.react` = true).
    expect(await authorizeReaction(fixture.db, "m_pub_1", "u_member", "add")).toMatchObject({
      ok: true,
      channelId: "ch_pub",
      isDm: false,
    })
    expect(await authorizeReaction(fixture.db, "m_pub_1", "b_owned", "add")).toMatchObject({
      ok: true,
      channelId: "ch_pub",
      isDm: false,
    })

    // Read-only bot can set/remove emoji and mark via properties API, while forum tag stays 403 and none stays 404.
    fixture.sqlite.exec(`
      INSERT INTO community_channel (id, server_id, category_id, name, type, position, posting_policy, bot_default_permission, creator_id, created_at) VALUES
        ('ch_forum_ro', 's1', 'cat_pub', 'rfc', 'forum', 1, 'everyone', 'read', 'u_owner', '2026-10-01T00:00:00.000Z'),
        ('ch_none', 's1', 'cat_pub', 'hidden-bot', 'text', 2, 'everyone', 'none', 'u_owner', '2026-10-01T00:00:00.000Z');
      INSERT INTO community_message (id, author_id, content, type, channel_id, seq, created_at) VALUES
        ('m_forum_1', 'b_owned', 'RFC opener', 'default', 'ch_forum_ro', 1, '2026-10-01T00:03:00.000Z'),
        ('m_none_1', 'u_owner', 'Hidden message', 'default', 'ch_none', 1, '2026-10-01T00:03:00.000Z');
      INSERT INTO community_channel (id, server_id, name, type, parent_channel_id, parent_message_id, creator_id, created_at) VALUES
        ('th_forum_1', 's1', 'RFC opener', 'thread', 'ch_forum_ro', 'm_forum_1', 'b_owned', '2026-10-01T00:03:00.000Z');
    `)
    expect(await authorizeReaction(fixture.db, "m_none_1", "b_owned", "add")).toEqual({
      ok: false,
      status: 404,
      error: "not found",
    })
    asBot("b_owned")
    const botPutEmoji = await putProperty(
      jsonReq("/api/community/messages/resolve/properties", "PUT", {
        channel: "/alook#5620/announcements",
        seq: 1,
        property: { type: "emoji", value: "👍" },
      }),
      { params: { id: "resolve" } } as any,
    )
    expect(botPutEmoji.status).toBe(200)
    expect(await botPutEmoji.json()).toEqual({ type: "emoji", value: "👍", changed: true })
    const botDelEmoji = await deleteProperty(
      jsonReq("/api/community/messages/resolve/properties", "DELETE", {
        channel: "/alook#5620/announcements",
        seq: 1,
        property: { type: "emoji", value: "👍" },
      }),
      { params: { id: "resolve" } } as any,
    )
    expect(botDelEmoji.status).toBe(200)
    expect(await botDelEmoji.json()).toEqual({ type: "emoji", value: "👍", changed: true })

    const botPutMark = await putProperty(
      jsonReq("/api/community/messages/resolve/properties", "PUT", {
        channel: "/alook#5620/announcements",
        seq: 1,
        property: { type: "mark", value: true, note: "tracking" },
      }),
      { params: { id: "resolve" } } as any,
    )
    expect(botPutMark.status).toBe(200)
    expect(await botPutMark.json()).toMatchObject({
      type: "mark",
      value: true,
      following: true,
      changed: true,
      follow: { state: "following", channelId: "ch_pub" },
    })
    const botDelMark = await deleteProperty(
      jsonReq("/api/community/messages/resolve/properties", "DELETE", {
        channel: "/alook#5620/announcements",
        seq: 1,
        property: { type: "mark", value: true },
      }),
      { params: { id: "resolve" } } as any,
    )
    expect(botDelMark.status).toBe(200)
    expect(await botDelMark.json()).toMatchObject({
      type: "mark",
      value: true,
      changed: true,
      follow: { state: "unfollowed", channelId: "ch_pub" },
    })

    const botPutTag = await putProperty(
      jsonReq("/api/community/messages/resolve/properties", "PUT", {
        channel: "/alook#5620/rfc",
        seq: 1,
        property: { type: "tag", value: ["bug"] },
      }),
      { params: { id: "resolve" } } as any,
    )
    expect(botPutTag.status).toBe(403)
    expect(await botPutTag.json()).toEqual({ error: "This channel is read-only" })

    const botPutNoneEmoji = await putProperty(
      jsonReq("/api/community/messages/resolve/properties", "PUT", {
        channel: "/alook#5620/hidden-bot",
        seq: 1,
        property: { type: "emoji", value: "👍" },
      }),
      { params: { id: "resolve" } } as any,
    )
    expect(botPutNoneEmoji.status).toBe(404)
    asHuman("u_member")
    // Preserves unfriended DM 403 on reaction add.
    fixture.sqlite.exec(`
      INSERT INTO community_channel (id, server_id, category_id, name, type, creator_id, created_at) VALUES
        ('ch_dm_unfriended', NULL, NULL, NULL, 'dm', 'u_member', '2026-10-01T00:00:00.000Z');
      INSERT INTO community_channel_member (id, channel_id, user_id, relation, source, added_at) VALUES
        ('cm_dm_1', 'ch_dm_unfriended', 'u_member', 'access', 'added', '2026-10-01T00:00:00.000Z'),
        ('cm_dm_2', 'ch_dm_unfriended', 'u_outsider', 'access', 'added', '2026-10-01T00:00:00.000Z');
      INSERT INTO community_message (id, channel_id, seq, author_id, content, type, created_at) VALUES
        ('m_dm_unfriended', 'ch_dm_unfriended', 1, 'u_outsider', 'hi', 'default', '2026-10-01T00:00:00.000Z');
    `)
    expect(await authorizeReaction(fixture.db, "m_dm_unfriended", "u_member", "add")).toEqual({
      ok: false,
      status: 403,
      error: "accepted friendship required",
    })

    // Bot (role=member) is also blocked from posting in read-only channel.
    asBot("b_owned")
    expect(
      (await postMessage(
        jsonReq("/api/community/channels/resolve/messages", "POST", { channel: "/alook#5620/announcements", content: { text: "bot hi" } }),
        { params: { id: "resolve" } } as any,
      )).status,
    ).toBe(403)

    // Admin can still post to top-level channel and reply in child thread.
    asHuman("u_admin")
    expect(
      (await postMessage(jsonReq("/api/community/channels/ch_pub/messages", "POST", { content: "official notice" }), { params: { id: "ch_pub" } } as any)).status,
    ).toBe(201)
    expect(
      (await postMessage(jsonReq("/api/community/channels/th_pub_1/messages", "POST", { content: "admin reply" }), { params: { id: "th_pub_1" } } as any)).status,
    ).toBe(201)
  })

  it("enforces per-user bot private-channel privacy, auto-joins owner on toggle-off, and cascades bot removal on owner leave", async () => {
    // Default is OFF -> member cannot add u_botowner's bot to ch_priv where u_botowner is absent.
    asHuman("u_member")
    expect(
      (await addChannelMember(jsonReq("/api/community/channels/ch_priv/members", "POST", { userId: "b_owned" }), { params: { id: "ch_priv" } } as any)).status,
    ).toBe(403)
    // Same gate on private channel creation with initial memberIds.
    expect(
      (await createChannel(
        jsonReq("/api/community/channels", "POST", { type: "text", serverId: "s1", categoryId: "cat_priv", name: "with-bot", memberIds: ["b_owned"] }),
        {} as any,
      )).status,
    ).toBe(403)
    // Addable member list annotates restricted bot ONLY when excludeChannelId is passed.
    const addableRes = await listServerMembers(
      jsonReq("/api/community/servers/s1/members?excludeChannelId=ch_priv&excludeRelation=access", "GET"),
      { params: { id: "s1" } } as any,
    )
    expect(addableRes.status).toBe(200)
    const addableBody = (await addableRes.json()) as { members: Array<{ userId: string; addRestrictedReason?: string }> }
    expect(addableBody.members.find((m) => m.userId === "b_owned")?.addRestrictedReason).toBe("owner_not_in_channel")
    const plainMembersRes = await listServerMembers(jsonReq("/api/community/servers/s1/members", "GET"), { params: { id: "s1" } } as any)
    const plainBody = (await plainMembersRes.json()) as { members: Array<{ userId: string; addRestrictedReason?: string }> }
    expect(plainBody.members.find((m) => m.userId === "b_owned")?.addRestrictedReason).toBeUndefined()
    // /members/search parity: annotates restricted bots ONLY when excludeChannelId is passed.
    const searchAddableRes = await searchServerMembers(
      jsonReq("/api/community/servers/s1/members/search?q=Owned&excludeChannelId=ch_priv&excludeRelation=access", "GET"),
      { params: { id: "s1" } } as any,
    )
    expect(searchAddableRes.status).toBe(200)
    const searchAddableBody = (await searchAddableRes.json()) as { members: Array<{ userId: string; addRestrictedReason?: string }> }
    expect(searchAddableBody.members.find((m) => m.userId === "b_owned")?.addRestrictedReason).toBe("owner_not_in_channel")
    const plainSearchRes = await searchServerMembers(
      jsonReq("/api/community/servers/s1/members/search?q=Owned", "GET"),
      { params: { id: "s1" } } as any,
    )
    const plainSearchBody = (await plainSearchRes.json()) as { members: Array<{ userId: string; addRestrictedReason?: string }> }
    expect(plainSearchBody.members.find((m) => m.userId === "b_owned")?.addRestrictedReason).toBeUndefined()

    // Bot owner enables allowBotInPrivateWithoutOwner -> member can now add bot.
    asHuman("u_botowner")
    const enableRes = await patchMyPreferences(
      jsonReq("/api/community/servers/s1/my-preferences", "PATCH", { allowBotInPrivateWithoutOwner: true }),
      { params: { id: "s1" } } as any,
    )
    expect(enableRes.status).toBe(200)

    asHuman("u_member")
    expect(
      (await addChannelMember(jsonReq("/api/community/channels/ch_priv/members", "POST", { userId: "b_owned" }), { params: { id: "ch_priv" } } as any)).status,
    ).toBe(201)

    // Regression: DELETE /members/[ownerId] when owner is NOT in ch_priv must return 404 and keep owner's bot + follows intact.
    fixture.sqlite.exec(`
      UPDATE community_server_member SET allow_bot_in_private_without_owner = 0 WHERE server_id = 's1' AND user_id = 'u_botowner';
      INSERT INTO community_bot_channel_follow (bot_id, channel_id, server_id, created_at, updated_at)
      VALUES ('b_owned', 'ch_priv', 's1', '2026-10-01T00:04:00.000Z', '2026-10-01T00:04:00.000Z');
    `)
    const absentOwnerRemoveRes = await removeChannelMember(
      jsonReq("/api/community/channels/ch_priv/members/u_botowner", "DELETE"),
      { params: { id: "ch_priv", userId: "u_botowner" } } as any,
    )
    expect(absentOwnerRemoveRes.status).toBe(404)
    expect(
      fixture.sqlite.prepare("SELECT relation FROM community_channel_member WHERE channel_id = 'ch_priv' AND user_id = 'b_owned'").get(),
    ).toEqual({ relation: "access" })
    expect(
      fixture.sqlite.prepare("SELECT bot_id FROM community_bot_channel_follow WHERE channel_id = 'ch_priv' AND bot_id = 'b_owned'").get(),
    ).toEqual({ bot_id: "b_owned" })
    fixture.sqlite.exec(`
      UPDATE community_server_member SET allow_bot_in_private_without_owner = 1 WHERE server_id = 's1' AND user_id = 'u_botowner';
      DELETE FROM community_bot_channel_follow WHERE channel_id = 'ch_priv' AND bot_id = 'b_owned';
    `)

    // Seed an extra owned bot outside s1 and another owner's bot inside s1 to prove strict server+owner scoping.
    fixture.sqlite.exec(`
      INSERT INTO user (id, name, email, isBot, ownerUserId, discriminator) VALUES
        ('b_outside', 'OutsideBot', 'outside@t.test', 1, 'u_botowner', '0088'),
        ('b_other_owner', 'OtherOwnerBot', 'other@t.test', 1, 'u_owner', '0089');
      INSERT INTO community_server_member (id, server_id, user_id, role, joined_at) VALUES
        ('m_b_other_owner', 's1', 'b_other_owner', 'member', '2026-10-01T00:03:00.000Z');
    `)

    // GET my-preferences surfaces unattended private channel and ONLY owned bots that belong to s1.
    asHuman("u_botowner")
    const prefRes = await getMyPreferences(jsonReq("/api/community/servers/s1/my-preferences", "GET"), { params: { id: "s1" } } as any)
    expect(prefRes.status).toBe(200)
    expect(await prefRes.json()).toEqual({
      serverId: "s1",
      allowBotInPrivateWithoutOwner: true,
      unattendedPrivateChannels: [{ channelId: "ch_priv", channelName: "secret", bots: [{ id: "b_owned", name: "OwnedBot" }] }],
      memberOwnedBotIds: ["b_owned"],
    })

    asHuman("u_owner")
    const ownerPrefRes = await getMyPreferences(jsonReq("/api/community/servers/s1/my-preferences", "GET"), { params: { id: "s1" } } as any)
    expect(ownerPrefRes.status).toBe(200)
    expect(await ownerPrefRes.json()).toMatchObject({
      serverId: "s1",
      memberOwnedBotIds: ["b_other_owner"],
    })

    asHuman("u_botowner")

    // Turning OFF auto-joins owner to ch_priv (has_unread=0) and posts a system reminder message (never kicks bot).
    const disableRes = await patchMyPreferences(
      jsonReq("/api/community/servers/s1/my-preferences", "PATCH", { allowBotInPrivateWithoutOwner: false }),
      { params: { id: "s1" } } as any,
    )
    expect(disableRes.status).toBe(200)
    const ownerAccessRow = fixture.sqlite
      .prepare("SELECT relation, has_unread FROM community_channel_member WHERE channel_id = 'ch_priv' AND user_id = 'u_botowner'")
      .get() as { relation: string; has_unread: number } | undefined
    expect(ownerAccessRow).toEqual({ relation: "access", has_unread: 0 })
    const botStillInChannel = fixture.sqlite
      .prepare("SELECT relation FROM community_channel_member WHERE channel_id = 'ch_priv' AND user_id = 'b_owned'")
      .get() as { relation: string } | undefined
    expect(botStillInChannel).toEqual({ relation: "access" })
    const joinNotice = fixture.sqlite
      .prepare("SELECT type, content FROM community_message WHERE channel_id = 'ch_priv' ORDER BY seq DESC LIMIT 1")
      .get() as { type: string; content: string } | undefined
    expect(joinNotice?.type).toBe("system")
    expect(joinNotice?.content).toContain("OwnedBot")

    // Seed a bot follow row, then bot owner leaves ch_priv while switch is OFF -> bot is cascaded out + follow cleared + notice posted.
    fixture.sqlite.exec(`
      INSERT INTO community_bot_channel_follow (bot_id, channel_id, server_id, created_at, updated_at)
      VALUES ('b_owned', 'ch_priv', 's1', '2026-10-01T00:05:00.000Z', '2026-10-01T00:05:00.000Z');
    `)
    const leaveRes = await removeChannelMember(
      jsonReq("/api/community/channels/ch_priv/members/u_botowner", "DELETE"),
      { params: { id: "ch_priv", userId: "u_botowner" } } as any,
    )
    expect(leaveRes.status).toBe(204)
    expect(
      fixture.sqlite.prepare("SELECT 1 FROM community_channel_member WHERE channel_id = 'ch_priv' AND user_id = 'b_owned'").get(),
    ).toBeUndefined()
    expect(
      fixture.sqlite.prepare("SELECT 1 FROM community_bot_channel_follow WHERE channel_id = 'ch_priv' AND bot_id = 'b_owned'").get(),
    ).toBeUndefined()
    const leaveNotice = fixture.sqlite
      .prepare("SELECT type, content FROM community_message WHERE channel_id = 'ch_priv' ORDER BY seq DESC LIMIT 1")
      .get() as { type: string; content: string } | undefined
    expect(leaveNotice?.type).toBe("system")
    expect(leaveNotice?.content).toContain("Removed OwnedBot")
  })

  it("resolves server defaultNotificationLevel for humans and bots, supports clearing overrides via UI and bot CLI routes, and advances revisions for unconfigured humans only", async () => {
    // u_member sets an explicit personal server override ("all"); u_botowner has none; b_owned is a bot.
    asHuman("u_member")
    expect(
      (await putServerNotif(jsonReq("/api/community/users/me/notifications/server/s1", "PUT", { level: "all" }), { params: { id: "s1" } } as any)).status,
    ).toBe(200)

    // Admin switches server defaultNotificationLevel -> "mentions".
    asHuman("u_admin")
    state.broadcastDeliveries.mockClear()
    const patchRes = await patchServer(
      jsonReq("/api/community/servers/s1", "PATCH", { defaultNotificationLevel: "mentions" }),
      { params: { id: "s1" } } as any,
    )
    expect(patchRes.status).toBe(200)

    // READ_STATE_ADVANCED only sent to unconfigured humans (u_owner, u_admin, u_botowner) — excludes u_member (override) and b_owned (bot).
    expect(state.broadcastDeliveries).toHaveBeenCalledTimes(1)
    const deliveries = state.broadcastDeliveries.mock.calls[0]?.[0] as Array<{ userId: string }>
    expect(deliveries.map((d) => d.userId).sort()).toEqual(["u_admin", "u_botowner", "u_owner"])

    // SQL eligibility check: u_botowner -> mentions, u_member -> all (override), b_owned -> mentions (server default).
    const sqlState = await queries.communityNotificationEligibility.resolveNotificationEligibilityForUsers(
      fixture.db,
      ["u_botowner", "u_member", "b_owned"],
      "m_pub_1",
    )
    expect(sqlState.get("u_botowner")?.currentLevel).toBe("mentions")
    expect(sqlState.get("u_member")?.currentLevel).toBe("all")
    expect(sqlState.get("b_owned")?.currentLevel).toBe("mentions")

    // Lookup helper with includeServerDefaults=true matches SQL for both humans and bots.
    for (const userId of ["u_botowner", "b_owned"]) {
      const lookup = await queries.communityNotificationEligibility.loadUserNotificationSettingLookup(
        fixture.db,
        userId,
        { includeServerDefaults: true },
      )
      expect(
        queries.communityNotificationEligibility.resolveEffectiveNotificationLevel(lookup, {
          id: "ch_pub",
          serverId: "s1",
          parentChannelId: null,
        }),
      ).toBe("mentions")
    }

    // Bot inspects and mutates its own server & channel notification settings via ref-resolved routes.
    asBot("b_owned")
    const botInspect = await getNotifications(
      new NextRequest("http://local/api/community/users/me/notifications?ref=%2Falook%235620"),
    )
    expect(botInspect.status).toBe(200)
    expect(await botInspect.json()).toEqual({
      target: "/alook#5620",
      scope: "server",
      override: null,
      effective: "mentions",
      serverDefault: "mentions",
    })

    const botSetServer = await putServerNotif(
      jsonReq("/api/community/users/me/notifications/server/resolve?server=alook%235620", "PUT", { level: "all" }),
      { params: { id: "resolve" } } as any,
    )
    expect(botSetServer.status).toBe(200)
    expect(await botSetServer.json()).toEqual({
      target: "/alook#5620",
      scope: "server",
      override: "all",
      effective: "all",
      serverDefault: "mentions",
    })

    const botSetChannel = await putChannelNotif(
      jsonReq("/api/community/users/me/notifications/channel/resolve?ref=%2Falook%235620%2Fannouncements", "PUT", { level: "nothing" }),
      { params: { id: "resolve" } } as any,
    )
    expect(botSetChannel.status).toBe(200)
    expect(await botSetChannel.json()).toEqual({
      target: "/alook#5620/announcements",
      scope: "channel",
      override: "nothing",
      effective: "nothing",
      serverDefault: "mentions",
    })

    const botResetChannel = await deleteChannelNotif(
      jsonReq("/api/community/users/me/notifications/channel/resolve?ref=%2Falook%235620%2Fannouncements", "DELETE"),
      { params: { id: "resolve" } } as any,
    )
    expect(botResetChannel.status).toBe(200)
    expect(await botResetChannel.json()).toEqual({
      target: "/alook#5620/announcements",
      scope: "channel",
      override: null,
      effective: "all",
      serverDefault: "mentions",
    })

    // Owner clears the bot's server override so the bot inherits server default ("mentions") again.
    asHuman("u_botowner")
    const ownerClearBot = await deleteOwnerBotServerNotif(
      jsonReq("/api/community/bots/b_owned/notifications/server/s1", "DELETE"),
      { params: { id: "b_owned", scopeId: "s1" } } as any,
    )
    expect(ownerClearBot.status).toBe(204)
    const botAfterOwnerClear = await queries.communityNotificationEligibility.resolveNotificationEligibilityForUsers(
      fixture.db,
      ["b_owned"],
      "m_pub_1",
    )
    expect(botAfterOwnerClear.get("b_owned")?.currentLevel).toBe("mentions")

    // Clearing u_member's personal override falls back to server default ("mentions").
    asHuman("u_member")
    const delRes = await deleteServerNotif(
      jsonReq("/api/community/users/me/notifications/server/s1", "DELETE"),
      { params: { id: "s1" } } as any,
    )
    expect(delRes.status).toBe(200)
    const afterClear = await queries.communityNotificationEligibility.resolveNotificationEligibilityForUsers(
      fixture.db,
      ["u_member"],
      "m_pub_1",
    )
    expect(afterClear.get("u_member")?.currentLevel).toBe("mentions")
  })
})
