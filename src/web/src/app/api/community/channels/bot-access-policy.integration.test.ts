import { createMigratedDb } from "../../../../../../shared/test/helpers/migrated-db"
import {
  communityBotChannelFollow,
  communityCategory,
  communityChannel,
  communityChannelMember,
  communityMessage,
  communityMessageMark,
  communityServer,
  communityServerMember,
} from "../../../../../../shared/src/db/community-schema"
import { user } from "../../../../../../shared/src/db/schema"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { NextRequest } from "next/server"
import { WS_EVENTS, type Database } from "@alook/shared"

const fixture = vi.hoisted(() => ({
  db: undefined as Database | undefined,
  actorKind: "human" as "human" | "bot",
  actorId: "u-owner",
  ownerUserId: "u-owner",
}))

const mockFanOutToChannel = vi.hoisted(() => vi.fn(async () => {}))
const mockFanOutToServerMembers = vi.hoisted(() => vi.fn(async () => {}))
const mockFanOutToUsers = vi.hoisted(() => vi.fn(async () => {}))
const mockBroadcastToUserSafe = vi.hoisted(() => vi.fn(async () => {}))
const mockBroadcastDeliveriesSafe = vi.hoisted(() => vi.fn(async () => {}))

vi.mock("@/lib/db", () => ({
  getDb: () => fixture.db,
  getPrimaryDb: () => fixture.db,
}))

vi.mock("@opennextjs/cloudflare", () => ({
  getCloudflareContext: async () => ({
    env: { DB: {} },
    ctx: { waitUntil: (_p: Promise<unknown>) => {} },
  }),
}))

vi.mock("@/lib/middleware/auth", () => ({
  humanAuthPolicy: {
    resolve: async () => ({
      context: {
        env: { DB: {} },
        userId: fixture.actorId,
        email: "actor@example.test",
      },
    }),
  },
}))

vi.mock("@/lib/middleware/community-actor", async () => {
  const actual = await vi.importActual<typeof import("@/lib/middleware/community-actor")>(
    "@/lib/middleware/community-actor",
  )
  return {
    ...actual,
    communityActorPolicy: () => ({
      resolve: async () => ({
        context: {
          env: { DB: {} },
          actor:
            fixture.actorKind === "bot"
              ? {
                  kind: "bot" as const,
                  userId: fixture.actorId,
                  ownerUserId: fixture.ownerUserId,
                  isActive: true,
                }
              : {
                  kind: "human" as const,
                  userId: fixture.actorId,
                  email: "actor@example.test",
                },
        },
      }),
    }),
  }
})

vi.mock("@/lib/community/server/fanout.server", () => ({
  fanOutToChannel: mockFanOutToChannel,
  fanOutToServerMembers: mockFanOutToServerMembers,
  fanOutToUsers: mockFanOutToUsers,
  broadcastToUserSafe: mockBroadcastToUserSafe,
  broadcastDeliveriesSafe: mockBroadcastDeliveriesSafe,
}))

import { PATCH as PATCH_CHANNEL } from "./[id]/route"
import { POST as POST_MEMBER } from "./[id]/members/route"
import { DELETE as DELETE_MEMBER } from "./[id]/members/[userId]/route"
import { POST as POST_PARTICIPANT } from "./[id]/participants/route"
import {
  GET as GET_PROPERTIES,
  PUT as PUT_PROPERTIES,
  DELETE as DELETE_PROPERTIES,
} from "../messages/[id]/properties/route"
import {
  BOT_ACCESS_RESTRICTED_ERROR,
  requireMessageSurfaceAccess,
  requireMessageSurfaceCommunicationAccess,
} from "@/lib/community/server/permissions.server"

function seedServer() {
  const { sqlite, db } = createMigratedDb()
  fixture.db = db
  const now = "2026-01-01T00:00:00.000Z"

  db.insert(user)
    .values([
      { id: "u-owner", name: "Owner", email: "owner@t.local", discriminator: "0001", isBot: false },
      { id: "u-member", name: "Alice", email: "alice@t.local", discriminator: "0002", isBot: false },
      { id: "u-other", name: "Bob", email: "bob@t.local", discriminator: "0003", isBot: false },
      { id: "b-owner", name: "OwnerBot", email: "b-owner@t.local", discriminator: "1001", isBot: true, ownerUserId: "u-owner" },
      { id: "b-alice", name: "AliceBot", email: "b-alice@t.local", discriminator: "1002", isBot: true, ownerUserId: "u-member" },
      { id: "b-bob", name: "BobBot", email: "b-bob@t.local", discriminator: "1003", isBot: true, ownerUserId: "u-other" },
    ])
    .run()

  db.insert(communityServer)
    .values({ id: "srv-1", name: "demo", discriminator: "1234", ownerId: "u-owner", createdAt: now })
    .run()

  db.insert(communityServerMember)
    .values([
      { id: "sm-1", serverId: "srv-1", userId: "u-owner", role: "owner", joinedAt: now, allowBotInPrivateWithoutOwner: false },
      { id: "sm-2", serverId: "srv-1", userId: "u-member", role: "member", joinedAt: now, allowBotInPrivateWithoutOwner: false },
      { id: "sm-3", serverId: "srv-1", userId: "u-other", role: "member", joinedAt: now, allowBotInPrivateWithoutOwner: false },
      { id: "sm-4", serverId: "srv-1", userId: "b-owner", role: "member", joinedAt: now },
      { id: "sm-5", serverId: "srv-1", userId: "b-alice", role: "member", joinedAt: now },
      { id: "sm-6", serverId: "srv-1", userId: "b-bob", role: "member", joinedAt: now },
    ])
    .run()

  db.insert(communityCategory)
    .values([
      { id: "cat-pub", serverId: "srv-1", name: "Public", private: 0 },
      { id: "cat-priv", serverId: "srv-1", name: "Private", private: 1, creatorId: "u-owner" },
    ])
    .run()

  db.insert(communityChannel)
    .values([
      { id: "ch-pub", serverId: "srv-1", categoryId: "cat-pub", name: "general", type: "text", botAccessPolicy: "all", postingPolicy: "everyone", creatorId: "u-owner", createdAt: now },
      { id: "ch-forum", serverId: "srv-1", categoryId: "cat-pub", name: "board", type: "forum", botAccessPolicy: "admins_only", postingPolicy: "everyone", creatorId: "u-owner", createdAt: now },
      { id: "ch-priv", serverId: "srv-1", categoryId: "cat-priv", name: "secret", type: "text", botAccessPolicy: "all", postingPolicy: "everyone", creatorId: "u-owner", createdAt: now },
    ])
    .run()

  db.insert(communityChannelMember)
    .values({ id: "cm-priv-owner", channelId: "ch-priv", userId: "u-owner", relation: "access", source: "added", addedAt: now, hasUnread: 0 })
    .run()

  db.insert(communityMessage)
    .values([
      { id: "msg-pub-1", channelId: "ch-pub", authorId: "u-owner", content: "Welcome", seq: 1, createdAt: "2026-01-02T00:00:00.000Z" },
      { id: "msg-forum-1", channelId: "ch-forum", authorId: "b-alice", content: "Topic", seq: 1, createdAt: "2026-01-02T00:00:00.000Z" },
    ])
    .run()

  db.insert(communityChannel)
    .values([
      { id: "th-pub", serverId: "srv-1", categoryId: null, name: "Thread", type: "thread", parentChannelId: "ch-pub", parentMessageId: "msg-pub-1", creatorId: "u-owner", createdAt: "2026-01-02T00:00:00.000Z" },
      { id: "th-forum", serverId: "srv-1", categoryId: null, name: "Topic", type: "thread", parentChannelId: "ch-forum", parentMessageId: "msg-forum-1", creatorId: "b-alice", createdAt: "2026-01-02T00:00:00.000Z" },
    ])
    .run()

  return { sqlite, db }
}

describe("public channel botAccessPolicy API integration (real migrated SQLite)", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    fixture.actorKind = "human"
    fixture.actorId = "u-owner"
    fixture.ownerUserId = "u-owner"
  })

  it("enforces PATCH transitions, POST/DELETE bot membership, self-leave, and participant guards", async () => {
    const { sqlite, db } = seedServer()
    try {
      // Seed follow + mark + child notify for AliceBot before tightening `ch-pub`.
      db.insert(communityBotChannelFollow)
        .values({ botId: "b-alice", channelId: "ch-pub", serverId: "srv-1" })
        .run()
      db.insert(communityMessageMark)
        .values({ id: "mk-1", userId: "b-alice", channelId: "ch-pub", messageId: "msg-pub-1", following: 1 })
        .run()
      db.insert(communityChannelMember)
        .values({ id: "cm-th-alice", channelId: "th-pub", userId: "b-alice", relation: "notify", source: "spoke", hasUnread: 1 })
        .run()

      // Reject setting botAccessPolicy on private channel (400).
      const privPatch = await PATCH_CHANNEL(
        new NextRequest("http://localhost/api/community/channels/ch-priv", {
          method: "PATCH",
          body: JSON.stringify({ botAccessPolicy: "admins_only" }),
        }),
        { params: Promise.resolve({ id: "ch-priv" }) },
      )
      expect(privPatch.status).toBe(400)

      // Reject adding/removing bots while policy is `all` (400).
      const addAllRes = await POST_MEMBER(
        new NextRequest("http://localhost/api/community/channels/ch-pub/members", {
          method: "POST",
          body: JSON.stringify({ userId: "b-alice" }),
        }),
        { params: Promise.resolve({ id: "ch-pub" }) },
      )
      expect(addAllRes.status).toBe(400)

      // Owner tightens `ch-pub` all -> members_can_add.
      const patchRes = await PATCH_CHANNEL(
        new NextRequest("http://localhost/api/community/channels/ch-pub", {
          method: "PATCH",
          body: JSON.stringify({ botAccessPolicy: "members_can_add" }),
        }),
        { params: Promise.resolve({ id: "ch-pub" }) },
      )
      expect(patchRes.status).toBe(200)
      expect(mockFanOutToServerMembers).toHaveBeenCalledWith(
        "srv-1",
        expect.objectContaining({ type: WS_EVENTS.CHANNEL_UPDATE, channelId: "ch-pub", changes: { botAccessPolicy: "members_can_add" } }),
      )
      expect(mockFanOutToServerMembers).toHaveBeenCalledWith(
        "srv-1",
        expect.objectContaining({ type: WS_EVENTS.BOT_FOLLOW_UPDATE, channelId: "ch-pub", botId: "b-alice", state: "unfollowed" }),
      )

      // Humans cannot be added to a restricted public channel (400).
      const addHumanRes = await POST_MEMBER(
        new NextRequest("http://localhost/api/community/channels/ch-pub/members", {
          method: "POST",
          body: JSON.stringify({ userId: "u-member" }),
        }),
        { params: Promise.resolve({ id: "ch-pub" }) },
      )
      expect(addHumanRes.status).toBe(400)

      // Regular member Alice cannot add BobBot (403), but CAN add AliceBot (201) even with allowBotInPrivateWithoutOwner=false.
      fixture.actorId = "u-member"
      const addOtherBotRes = await POST_MEMBER(
        new NextRequest("http://localhost/api/community/channels/ch-pub/members", {
          method: "POST",
          body: JSON.stringify({ userId: "b-bob" }),
        }),
        { params: Promise.resolve({ id: "ch-pub" }) },
      )
      expect(addOtherBotRes.status).toBe(403)

      const addOwnBotRes = await POST_MEMBER(
        new NextRequest("http://localhost/api/community/channels/ch-pub/members", {
          method: "POST",
          body: JSON.stringify({ userId: "b-alice" }),
        }),
        { params: Promise.resolve({ id: "ch-pub" }) },
      )
      expect(addOwnBotRes.status).toBe(201)

      // BobBot is NOT in `ch-pub`, so adding BobBot as thread participant of `th-pub` fails (400), while AliceBot succeeds (201).
      const badPart = await POST_PARTICIPANT(
        new NextRequest("http://localhost/api/community/channels/th-pub/participants", {
          method: "POST",
          body: JSON.stringify({ userId: "b-bob" }),
        }),
        { params: Promise.resolve({ id: "th-pub" }) },
      )
      expect(badPart.status).toBe(400)
      const okPart = await POST_PARTICIPANT(
        new NextRequest("http://localhost/api/community/channels/th-pub/participants", {
          method: "POST",
          body: JSON.stringify({ userId: "b-alice" }),
        }),
        { params: Promise.resolve({ id: "th-pub" }) },
      )
      expect(okPart.status).toBe(201)

      // Bob cannot remove AliceBot (403); AliceBot CAN self-leave via `DELETE /channels/resolve/members/self?ref=/demo#1234/general` (204).
      fixture.actorId = "u-other"
      const bobRemoveRes = await DELETE_MEMBER(
        new NextRequest("http://localhost/api/community/channels/ch-pub/members/b-alice", { method: "DELETE" }),
        { params: Promise.resolve({ id: "ch-pub", userId: "b-alice" }) },
      )
      expect(bobRemoveRes.status).toBe(403)

      fixture.actorKind = "bot"
      fixture.actorId = "b-alice"
      fixture.ownerUserId = "u-member"
      const selfLeaveRes = await DELETE_MEMBER(
        new NextRequest("http://localhost/api/community/channels/resolve/members/self?ref=/demo%231234/general", { method: "DELETE" }),
        { params: Promise.resolve({ id: "resolve", userId: "self" }) },
      )
      expect(selfLeaveRes.status).toBe(204)
    } finally {
      sqlite.close()
    }
  })

  it("blocks non-added bots with 403 on write/react/mark/tag while preserving read-only access and postingPolicy orthogonality", async () => {
    const { sqlite, db } = seedServer()
    try {
      // Tighten `ch-pub` to admins_only and set postingPolicy=admins_only (orthogonal intersection test).
      await PATCH_CHANNEL(
        new NextRequest("http://localhost/api/community/channels/ch-pub", {
          method: "PATCH",
          body: JSON.stringify({ botAccessPolicy: "admins_only", postingPolicy: "admins_only" }),
        }),
        { params: Promise.resolve({ id: "ch-pub" }) },
      )

      // Non-added bot `b-alice`: explicit read allowed; post & react (enforcePostingPolicy=false) blocked with 403 on channel + child thread.
      expect((await requireMessageSurfaceAccess(db, "ch-pub", "b-alice")).ok).toBe(true)
      expect((await requireMessageSurfaceAccess(db, "th-pub", "b-alice")).ok).toBe(true)
      expect(await requireMessageSurfaceCommunicationAccess(db, "ch-pub", "b-alice")).toEqual({
        ok: false, status: 403, error: BOT_ACCESS_RESTRICTED_ERROR,
      })
      expect(await requireMessageSurfaceCommunicationAccess(db, "th-pub", "b-alice", { enforcePostingPolicy: false })).toEqual({
        ok: false, status: 403, error: BOT_ACCESS_RESTRICTED_ERROR,
      })

      // Added non-admin bot `b-owner`: react allowed (enforcePostingPolicy=false), post blocked by orthogonal postingPolicy ("This channel is read-only").
      expect((await requireMessageSurfaceCommunicationAccess(db, "ch-pub", "b-owner", { enforcePostingPolicy: false })).ok).toBe(true)
      expect(await requireMessageSurfaceCommunicationAccess(db, "ch-pub", "b-owner")).toEqual({
        ok: false, status: 403, error: "This channel is read-only",
      })

      // Non-added bot `b-alice` on `messages/resolve/properties`: GET allowed (200), PUT/DELETE emoji/mark/tag all 403.
      fixture.actorKind = "bot"
      fixture.actorId = "b-alice"
      fixture.ownerUserId = "u-member"

      const getPropsRes = await GET_PROPERTIES(
        new NextRequest("http://localhost/api/community/messages/resolve/properties?ref=/demo%231234/general&seq=1"),
        { params: Promise.resolve({ id: "resolve" }) },
      )
      expect(getPropsRes.status).toBe(200)

      for (const [channelRef, property] of [
        ["/demo#1234/general", { type: "emoji", value: "👍" }],
        ["/demo#1234/general", { type: "mark", value: true, follow: true }],
        ["/demo#1234/board", { type: "tag", value: ["bug"] }],
      ] as const) {
        const putRes = await PUT_PROPERTIES(
          new NextRequest("http://localhost/api/community/messages/resolve/properties", {
            method: "PUT",
            body: JSON.stringify({ channel: channelRef, seq: 1, property }),
          }),
          { params: Promise.resolve({ id: "resolve" }) },
        )
        expect(putRes.status).toBe(403)
        expect(await putRes.json()).toMatchObject({ error: BOT_ACCESS_RESTRICTED_ERROR })

        const delRes = await DELETE_PROPERTIES(
          new NextRequest("http://localhost/api/community/messages/resolve/properties", {
            method: "DELETE",
            body: JSON.stringify({ channel: channelRef, seq: 1, property: property.type === "mark" ? { type: "mark", value: true } : property }),
          }),
          { params: Promise.resolve({ id: "resolve" }) },
        )
        expect(delRes.status).toBe(403)
      }
    } finally {
      sqlite.close()
    }
  })
})
