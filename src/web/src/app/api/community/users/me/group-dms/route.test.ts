import { beforeEach, describe, expect, it, vi } from "vitest"
import { NextRequest } from "next/server"
import { createMigratedDb } from "../../../../../../../../shared/test/helpers/migrated-db"
import { WS_EVENTS } from "@alook/shared"
import type { Database } from "@alook/shared/db"

const state = vi.hoisted(() => ({
  db: null as unknown as Database,
  actor: { kind: "human" as "human" | "bot", userId: "u_owner" },
  fanOutEvents: [] as Array<{ users: string[]; event: unknown }>,
  userEvents: [] as Array<{ userId: string; event: unknown }>,
}))

vi.mock("@/lib/db", () => ({
  getDb: () => state.db,
  getPrimaryDb: () => state.db,
}))

vi.mock("@/lib/middleware/auth", () => ({
  humanAuthPolicy: {
    resolve: async () => ({
      context: { env: { DB: {} } as Env, userId: state.actor.userId, email: "test@example.test" },
    }),
  },
}))

vi.mock("@/lib/middleware/community-actor", () => ({
  communityActorPolicy: () => ({
    resolve: async () => ({
      context: {
        env: { DB: {} } as Env,
        actor: state.actor.kind === "bot"
          ? { kind: "bot" as const, userId: state.actor.userId, botId: state.actor.userId, ownerId: "u_owner" }
          : { kind: "human" as const, userId: state.actor.userId, email: "test@example.test" },
      },
    }),
  }),
  rejectBot: (actor: { kind: string }) =>
    actor.kind === "bot" ? Response.json({ error: "bots cannot perform this action" }, { status: 403 }) : null,
}))

vi.mock("@/lib/community/server/fanout.server", () => ({
  broadcastDeliveriesSafe: vi.fn(async () => {}),
  broadcastToUserSafe: vi.fn(async (userId: string, event: unknown) => {
    state.userEvents.push({ userId, event })
  }),
  fanOutToChannel: vi.fn(async () => {}),
  fanOutToServerMembers: vi.fn(async () => {}),
  fanOutToUsers: vi.fn(async (users: string[], event: unknown) => {
    state.fanOutEvents.push({ users, event })
  }),
}))

vi.mock("@/lib/community/server/message-dispatcher.server", () => ({
  dispatchCommittedMessage: vi.fn(async () => {}),
}))

vi.mock("@/lib/community/social/member-presence", () => ({
  fetchOnlineUserIds: vi.fn(async () => new Set(["u_owner", "u_bot"])),
  toMemberStatus: () => ({ emoji: null, text: "" }),
}))

import { POST as createGroupDm } from "./route"
import { GET as getChannel, PATCH as patchChannel, DELETE as deleteChannel } from "@/app/api/community/channels/[id]/route"
import { GET as getMembers, POST as addMembers } from "@/app/api/community/channels/[id]/members/route"
import { DELETE as removeMember } from "@/app/api/community/channels/[id]/members/[userId]/route"
import { resolveTargetForMember } from "@/lib/community/server/resolve-ref.server"
import { resolveChannelRefTarget, resolveChannelRefTargetsBatch } from "@/lib/community/server/channel-ref-target.server"

const NOW = "2026-12-02T14:00:00.000Z"

describe("Home temporary group chat (group_dm) full backend lifecycle", () => {
  let sqlite: ReturnType<typeof createMigratedDb>["sqlite"]

  function insertUser(
    id: string,
    name: string,
    disc: string,
    opts: { isBot?: boolean; ownerUserId?: string | null } = {},
  ) {
    sqlite
      .prepare(
        `INSERT INTO user (id, email, name, discriminator, "avatarVersion", "isBot", "ownerUserId", "createdAt", "updatedAt")
         VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?)`,
      )
      .run(id, `${id}@example.test`, name, disc, opts.isBot ? 1 : 0, opts.ownerUserId ?? null, NOW, NOW)
  }

  function insertFriendship(id: string, requesterId: string, addresseeId: string, status: "accepted" | "blocked") {
    sqlite
      .prepare(
        `INSERT INTO community_friendship (id, requester_id, addressee_id, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(id, requesterId, addresseeId, status, NOW, NOW)
  }

  beforeEach(() => {
    const migrated = createMigratedDb()
    sqlite = migrated.sqlite
    state.db = migrated.db
    state.actor = { kind: "human", userId: "u_owner" }
    state.fanOutEvents = []
    state.userEvents = []

    insertUser("u_owner", "Alice", "0001")
    insertUser("u_bob", "Bob", "0002")
    insertUser("u_carol", "Carol", "0003")
    insertUser("u_stranger", "Stranger", "0004")
    insertUser("u_blocked", "Blocked", "0005")
    insertUser("u_bot", "HelperBot", "9001", { isBot: true, ownerUserId: "u_owner" })

    // Alice <-> Bob accepted; Bob <-> Carol accepted (Alice & Carol are NOT friends!)
    insertFriendship("f1", "u_owner", "u_bob", "accepted")
    insertFriendship("f2", "u_bob", "u_carol", "accepted")
    insertFriendship("f3", "u_owner", "u_blocked", "blocked")
  })

  it("supports create -> friend-of-member invite -> 32 cap -> rename -> bot ref/member/leave -> handoff -> last-human guard -> hard dissolve", async () => {
    // 1. Bots cannot create groups
    state.actor = { kind: "bot", userId: "u_bot" }
    const botCreate = await createGroupDm(
      new NextRequest("http://localhost/api/community/users/me/group-dms", {
        method: "POST",
        body: JSON.stringify({ memberIds: ["u_bob"] }),
      }),
      {} as never,
    )
    expect(botCreate.status).toBe(403)

    // 2. Rejects stranger and blocked invitees
    state.actor = { kind: "human", userId: "u_owner" }
    const strangerCreate = await createGroupDm(
      new NextRequest("http://localhost/api/community/users/me/group-dms", {
        method: "POST",
        body: JSON.stringify({ memberIds: ["u_stranger"] }),
      }),
      {} as never,
    )
    expect(strangerCreate.status).toBe(403)

    const blockedCreate = await createGroupDm(
      new NextRequest("http://localhost/api/community/users/me/group-dms", {
        method: "POST",
        body: JSON.stringify({ memberIds: ["u_blocked"] }),
      }),
      {} as never,
    )
    expect(blockedCreate.status).toBe(403)

    // 3. Alice creates group with her friend Bob + her own bot HelperBot
    const createdRes = await createGroupDm(
      new NextRequest("http://localhost/api/community/users/me/group-dms", {
        method: "POST",
        body: JSON.stringify({ memberIds: ["u_bob", "u_bot"], name: "周末 聚餐 🎉" }),
      }),
      {} as never,
    )
    expect(createdRes.status).toBe(201)
    const { conversation } = (await createdRes.json()) as {
      conversation: {
        kind: string
        id: string
        name: string
        creatorId: string
        memberCount: number
        preview: string
        activityAt: string
        channel: { lastMessageAt: string | null; messageCount: number | null }
      }
    }
    expect(conversation).toMatchObject({
      kind: "group_dm",
      name: "周末 聚餐 🎉",
      creatorId: "u_owner",
      memberCount: 3,
      preview: "Created the group and added Bob, HelperBot",
    })
    expect(conversation.channel.lastMessageAt).toBeTruthy()
    expect(conversation.activityAt).toBe(conversation.channel.lastMessageAt)
    expect(conversation.channel.messageCount).toBe(1)
    expect(state.fanOutEvents).toHaveLength(0)
    const membershipEvents = state.userEvents.filter(
      (e) => (e.event as { type?: string }).type === WS_EVENTS.CHANNEL_MEMBERSHIP_CHANGE,
    )
    expect(membershipEvents).toHaveLength(3)
    expect(membershipEvents.map((e) => e.userId).sort()).toEqual(["u_bob", "u_bot", "u_owner"])
    expect(conversation.id).toMatch(/^[0-9a-z]{8}$/)
    const groupId = conversation.id

    // 4. GET /channels/[id] works for member and returns opaque 404 for outsider
    state.actor = { kind: "human", userId: "u_bob" }
    const bobGet = await getChannel(
      new NextRequest(`http://localhost/api/community/channels/${groupId}`),
      { params: Promise.resolve({ id: groupId }) } as never,
    )
    expect(bobGet.status).toBe(200)
    expect((await bobGet.json()).access).toMatchObject({ canRead: true, canSend: true, canCreateDiscussion: true })

    state.actor = { kind: "human", userId: "u_stranger" }
    const strangerGet = await getChannel(
      new NextRequest(`http://localhost/api/community/channels/${groupId}`),
      { params: Promise.resolve({ id: groupId }) } as never,
    )
    expect(strangerGet.status).toBe(404)

    // 5. Bob (non-creator human member) invites his friend Carol (even though Alice & Carol are NOT friends!)
    state.actor = { kind: "human", userId: "u_bob" }
    const bobInvite = await addMembers(
      new NextRequest(`http://localhost/api/community/channels/${groupId}/members`, {
        method: "POST",
        body: JSON.stringify({ userIds: ["u_carol"] }),
      }),
      { params: Promise.resolve({ id: groupId }) } as never,
    )
    expect(bobInvite.status).toBe(201)
    expect(await bobInvite.json()).toMatchObject({ ok: true, addedUserIds: ["u_carol"], memberCount: 4 })

    // 6. Ref resolution & Pill batch resolution for /.group/<id>
    const resolved = await resolveTargetForMember(state.db, "u_carol", `/.group/${groupId}`)
    expect(resolved).toEqual({ kind: "channel", channelId: groupId })
    const outsiderResolved = await resolveTargetForMember(state.db, "u_stranger", `/.group/${groupId}`)
    expect(outsiderResolved).toEqual({ error: 404, message: "group not found" })
    const pillTarget = await resolveChannelRefTarget(state.db, "u_carol", `/.group/${groupId}`)
    expect(pillTarget).toMatchObject({
      target: { server: null, channel: { id: groupId, name: "周末 聚餐 🎉" } },
    })
    const batchPills = await resolveChannelRefTargetsBatch(state.db, "u_carol", [`/.group/${groupId}`])
    expect(batchPills.resolvedRefs).toEqual([{ ref: `/.group/${groupId}`, status: "ready", serverId: null, channelId: groupId }])

    // 7. Rename: Bob (non-creator) gets 403; Alice (creator) renames cleanly
    state.actor = { kind: "human", userId: "u_bob" }
    const bobRename = await patchChannel(
      new NextRequest(`http://localhost/api/community/channels/${groupId}`, {
        method: "PATCH",
        body: JSON.stringify({ name: "Hijack" }),
      }),
      { params: Promise.resolve({ id: groupId }) } as never,
    )
    expect(bobRename.status).toBe(403)

    state.actor = { kind: "human", userId: "u_owner" }
    const ownerRename = await patchChannel(
      new NextRequest(`http://localhost/api/community/channels/${groupId}`, {
        method: "PATCH",
        body: JSON.stringify({ name: "新群名 🚀" }),
      }),
      { params: Promise.resolve({ id: groupId }) } as never,
    )
    expect(ownerRename.status).toBe(200)
    expect((await ownerRename.json()).name).toBe("新群名 🚀")

    // 8. Bot reads members via ?ref=/.group/<id> and self-leaves via ?ref=/.group/<id> + userId=self
    state.actor = { kind: "bot", userId: "u_bot" }
    const botMembersRes = await getMembers(
      new NextRequest(`http://localhost/api/community/channels/resolve/members?ref=${encodeURIComponent(`/.group/${groupId}`)}`),
      { params: Promise.resolve({ id: "resolve" }) } as never,
    )
    expect(botMembersRes.status).toBe(200)
    const botMembersBody = (await botMembersRes.json()) as { visibility: string; members: Array<{ handle: string }> }
    expect(botMembersBody.visibility).toBe("private")
    expect(botMembersBody.members).toHaveLength(4)

    const botLeave = await removeMember(
      new NextRequest(`http://localhost/api/community/channels/resolve/members/self?ref=${encodeURIComponent(`/.group/${groupId}`)}`, {
        method: "DELETE",
      }),
      { params: Promise.resolve({ id: "resolve", userId: "self" }) } as never,
    )
    expect(botLeave.status).toBe(204)

    // 9. Creator self-leave hands off to Bob, then Bob kicks Carol, then Bob (last human) gets 400 and dissolves
    sqlite.prepare("UPDATE community_channel_member SET added_at = '2026-12-02T14:00:01.000Z' WHERE channel_id = ? AND user_id = 'u_bob'").run(groupId)
    sqlite.prepare("UPDATE community_channel_member SET added_at = '2026-12-02T14:00:02.000Z' WHERE channel_id = ? AND user_id = 'u_carol'").run(groupId)

    state.actor = { kind: "human", userId: "u_owner" }
    const ownerLeave = await removeMember(
      new NextRequest(`http://localhost/api/community/channels/${groupId}/members/u_owner`, { method: "DELETE" }),
      { params: Promise.resolve({ id: groupId, userId: "u_owner" }) } as never,
    )
    expect(ownerLeave.status).toBe(204)
    expect(state.userEvents.some((e) => (e.event as { type?: string; changes?: { creatorId?: string } }).type === "community:channel.update" && (e.event as { changes?: { creatorId?: string } }).changes?.creatorId === "u_bob")).toBe(true)

    state.actor = { kind: "human", userId: "u_bob" }
    const kickCarol = await removeMember(
      new NextRequest(`http://localhost/api/community/channels/${groupId}/members/u_carol`, { method: "DELETE" }),
      { params: Promise.resolve({ id: groupId, userId: "u_carol" }) } as never,
    )
    expect(kickCarol.status).toBe(204)

    // Bob is now the last active human -> 400
    const lastHumanLeave = await removeMember(
      new NextRequest(`http://localhost/api/community/channels/${groupId}/members/u_bob`, { method: "DELETE" }),
      { params: Promise.resolve({ id: groupId, userId: "u_bob" }) } as never,
    )
    expect(lastHumanLeave.status).toBe(400)

    // Bob dissolves the group -> 204 hard delete
    const dissolve = await deleteChannel(
      new NextRequest(`http://localhost/api/community/channels/${groupId}`, { method: "DELETE" }),
      { params: Promise.resolve({ id: groupId }) } as never,
    )
    expect(dissolve.status).toBe(204)
    expect(state.fanOutEvents.some((e) => (e.event as { type?: string; channelId?: string }).type === "community:channel.delete" && (e.event as { channelId?: string }).channelId === groupId)).toBe(true)
  })

  it("returns 409 group_full when inviting past the 32-member cap", async () => {
    const memberIds: string[] = []
    for (let i = 1; i <= 31; i++) {
      const uid = `u_m_${i}`
      insertUser(uid, `Member${i}`, String(2000 + i))
      insertFriendship(`fm_${i}`, "u_owner", uid, "accepted")
      memberIds.push(uid)
    }
    insertUser("u_overflow", "Overflow", "3000")
    insertFriendship("fm_overflow", "u_owner", "u_overflow", "accepted")

    const createdRes = await createGroupDm(
      new NextRequest("http://localhost/api/community/users/me/group-dms", {
        method: "POST",
        body: JSON.stringify({ memberIds }),
      }),
      {} as never,
    )
    expect(createdRes.status).toBe(201)
    const { conversation } = (await createdRes.json()) as { conversation: { id: string; memberCount: number } }
    expect(conversation.memberCount).toBe(32)

    const overflowRes = await addMembers(
      new NextRequest(`http://localhost/api/community/channels/${conversation.id}/members`, {
        method: "POST",
        body: JSON.stringify({ userId: "u_overflow" }),
      }),
      { params: Promise.resolve({ id: conversation.id }) } as never,
    )
    expect(overflowRes.status).toBe(409)
    expect(await overflowRes.json()).toMatchObject({ error: "group_full", maxMembers: 32 })
  })
})
