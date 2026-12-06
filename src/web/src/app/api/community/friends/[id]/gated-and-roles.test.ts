import { describe, it, expect, vi, beforeEach } from "vitest"
import { NextRequest } from "next/server"

/**
 * Accept/reject gated-refusal + DELETE role behavior (human and bot CLI) for
 * the unified friendship flow.
 */

const getFriendship = vi.fn()
const findActive = vi.fn()
const acceptRequest = vi.fn()
const rejectRequest = vi.fn()
const removeFriend = vi.fn()
const cancelPendingRequest = vi.fn()
const getUserInternal = vi.fn()
const getUserByNameAndDiscriminator = vi.fn()
const broadcastToUserSafe = vi.fn()

vi.mock("@/lib/db", () => ({ getDb: vi.fn(() => ({})), getPrimaryDb: vi.fn(() => ({})) }))

vi.mock("@alook/shared", async () => {
  const actual = await vi.importActual<typeof import("@alook/shared")>("@alook/shared")
  return {
    ...actual,
    queries: {
      communityFriendship: {
        getFriendship: (...a: unknown[]) => getFriendship(...a),
        findActive: (...a: unknown[]) => findActive(...a),
        acceptRequest: (...a: unknown[]) => acceptRequest(...a),
        rejectRequest: (...a: unknown[]) => rejectRequest(...a),
        removeFriend: (...a: unknown[]) => removeFriend(...a),
        cancelPendingRequest: (...a: unknown[]) => cancelPendingRequest(...a),
      },
      user: {
        getUserInternal: (...a: unknown[]) => getUserInternal(...a),
        getUserByNameAndDiscriminator: (...a: unknown[]) => getUserByNameAndDiscriminator(...a),
      },
    },
  }
})

vi.mock("@/lib/middleware/auth", () => ({
  humanAuthPolicy: {
    resolve: async (req: NextRequest) => {
      const uid = req.headers?.get?.("x-test-uid") ?? "u_alice"
      return { context: { env: {}, userId: uid, email: "a@t.com", user: { isBot: false } } }
    },
  },
}))

vi.mock("@/lib/middleware/community-actor", () => ({
  communityActorPolicy: () => ({
    resolve: async (req: NextRequest) => {
      const botId = req.headers?.get?.("x-test-bot-id")
      if (botId) {
        const ownerId = req.headers?.get?.("x-test-bot-owner") ?? "owner_bob"
        return {
          context: {
            env: {},
            actor: { kind: "bot", userId: botId, ownerUserId: ownerId, machineId: "m_1", isActive: true },
          },
        }
      }
      const uid = req.headers?.get?.("x-test-uid") ?? "u_alice"
      return {
        context: {
          env: {},
          actor: { kind: "human", userId: uid, email: "a@t.com", isBot: false },
        },
      }
    },
  }),
}))

vi.mock("@/lib/middleware/helpers", async () => {
  const { NextResponse } = require("next/server")
  return {
    writeJSON: (data: unknown, status = 200) => NextResponse.json(data, { status }),
    writeError: (message: string, status: number) => NextResponse.json({ error: message }, { status }),
  }
})

vi.mock("@/lib/community/fanout", () => ({ broadcastToUserSafe: (...a: unknown[]) => broadcastToUserSafe(...a) }))

import { POST as acceptPost } from "./accept/route"
import { POST as rejectPost } from "./reject/route"
import { DELETE as deleteFriend } from "./route"

function reqAs(uid: string) {
  return new NextRequest("http://x/api/community/friends/fr_1", {
    method: "POST",
    headers: { "x-test-uid": uid },
  })
}

function botDeleteReq(username?: string, botId = "bot_bob", ownerId = "owner_bob") {
  const query = username !== undefined ? `?username=${encodeURIComponent(username)}` : ""
  return new NextRequest(`http://x/api/community/friends/resolve${query}`, {
    method: "DELETE",
    headers: { "x-test-bot-id": botId, "x-test-bot-owner": ownerId },
  })
}

const ctx = { params: { id: "fr_1" } } as any
const resolveCtx = { params: { id: "resolve" } } as any

describe("accept — gated refusal", () => {
  beforeEach(() => vi.clearAllMocks())

  it("403 when the incoming row is still owner-gated (needsOwnerApproval != null)", async () => {
    getFriendship.mockResolvedValue({
      id: "fr_1", requesterId: "u_zoe", addresseeId: "u_alice", status: "pending", needsOwnerApproval: "owner_bob",
    })
    const res = await acceptPost(reqAs("u_alice"), ctx)
    expect(res.status).toBe(403)
    expect(acceptRequest).not.toHaveBeenCalled()
  })

  it("accepts an ungated pending row and relays broadcasts", async () => {
    getFriendship.mockResolvedValue({
      id: "fr_1", requesterId: "u_zoe", addresseeId: "u_alice", status: "pending", needsOwnerApproval: null,
    })
    acceptRequest.mockResolvedValue({ ok: true, friendship: { id: "fr_1", status: "accepted" }, broadcasts: [] })
    const res = await acceptPost(reqAs("u_alice"), ctx)
    expect(res.status).toBe(200)
    expect(acceptRequest).toHaveBeenCalled()
  })
})

describe("reject — gated refusal (symmetric with accept)", () => {
  beforeEach(() => vi.clearAllMocks())

  it("403 when the incoming row is still owner-gated", async () => {
    getFriendship.mockResolvedValue({
      id: "fr_1", requesterId: "u_zoe", addresseeId: "u_alice", status: "pending", needsOwnerApproval: "owner_bob",
    })
    const res = await rejectPost(reqAs("u_alice"), ctx)
    expect(res.status).toBe(403)
    expect(rejectRequest).not.toHaveBeenCalled()
  })

  it("J2 reject rehydrates the owner's approve-card to Denied", async () => {
    getFriendship.mockResolvedValue({
      id: "fr_1", requesterId: "bot_bob", addresseeId: "u_alice", status: "pending", needsOwnerApproval: null,
    })
    rejectRequest.mockResolvedValue({
      row: { id: "fr_1", status: "denied" },
      broadcasts: [
        { userId: "owner_bob", event: { type: "community:dm.message_updated", dmConversationId: "dm_1", messageId: "m_1", approval: { status: "denied" } } },
      ],
    })
    const res = await rejectPost(reqAs("u_alice"), ctx)
    expect(res.status).toBe(200)
    expect(broadcastToUserSafe).toHaveBeenCalledWith("bot_bob", expect.objectContaining({ type: expect.any(String), friendshipId: "fr_1" }))
    expect(broadcastToUserSafe).toHaveBeenCalledWith("owner_bob", expect.objectContaining({ type: "community:dm.message_updated" }))
  })
})

describe("DELETE — human arm (one path per role)", () => {
  beforeEach(() => vi.clearAllMocks())

  it("requester cancels their own ungated pending outgoing → hard delete", async () => {
    getFriendship.mockResolvedValue({
      id: "fr_1", requesterId: "u_alice", addresseeId: "u_zoe", status: "pending", needsOwnerApproval: null,
    })
    removeFriend.mockResolvedValue({ id: "fr_1" })
    const res = await deleteFriend(reqAs("u_alice"), ctx)
    expect(res.status).toBe(204)
    expect(removeFriend).toHaveBeenCalled()
    expect(cancelPendingRequest).not.toHaveBeenCalled()
  })

  it("requester cancels a gated pending request → soft-cancel + rehydrate owner's card", async () => {
    getFriendship.mockResolvedValue({
      id: "fr_1", requesterId: "u_alice", addresseeId: "bot_yara", status: "pending", needsOwnerApproval: "owner_carol",
    })
    cancelPendingRequest.mockResolvedValue({
      row: { id: "fr_1", status: "cancelled" },
      broadcasts: [
        { userId: "owner_carol", event: { type: "community:dm.message_updated", dmConversationId: "dm_1", messageId: "m_1", approval: { status: "cancelled" } } },
      ],
    })
    const res = await deleteFriend(reqAs("u_alice"), ctx)
    expect(res.status).toBe(204)
    expect(cancelPendingRequest).toHaveBeenCalledWith(expect.anything(), "fr_1")
    expect(removeFriend).not.toHaveBeenCalled()
    expect(broadcastToUserSafe).toHaveBeenCalledWith("owner_carol", expect.objectContaining({ type: "community:dm.message_updated" }))
  })

  it("the bot's owner cancels a pending row their bot created → soft-cancel", async () => {
    getFriendship.mockResolvedValue({
      id: "fr_1", requesterId: "bot_zoe", addresseeId: "u_alice", status: "pending", needsOwnerApproval: "owner_bob",
    })
    getUserInternal.mockResolvedValue({ id: "bot_zoe", isBot: true, ownerUserId: "owner_bob" })
    cancelPendingRequest.mockResolvedValue({ row: { id: "fr_1", status: "cancelled" }, broadcasts: [] })
    const res = await deleteFriend(reqAs("owner_bob"), ctx)
    expect(res.status).toBe(204)
    expect(cancelPendingRequest).toHaveBeenCalled()
    expect(removeFriend).not.toHaveBeenCalled()
  })

  it("either party removes an accepted friendship → hard delete + friend.remove", async () => {
    getFriendship.mockResolvedValue({
      id: "fr_1", requesterId: "u_alice", addresseeId: "u_zoe", status: "accepted", needsOwnerApproval: null,
    })
    getUserInternal.mockResolvedValue({ id: "u_zoe", isBot: false, ownerUserId: null })
    removeFriend.mockResolvedValue({ id: "fr_1" })
    const res = await deleteFriend(reqAs("u_alice"), ctx)
    expect(res.status).toBe(204)
    expect(removeFriend).toHaveBeenCalled()
    expect(cancelPendingRequest).not.toHaveBeenCalled()
    expect(broadcastToUserSafe).toHaveBeenCalledWith("u_zoe", expect.objectContaining({ friendshipId: "fr_1" }))
  })

  it("refuses human removing household owner ↔ own-bot accepted friendship → 403", async () => {
    getFriendship.mockResolvedValue({
      id: "fr_self_bot", requesterId: "owner_bob", addresseeId: "bot_bob", status: "accepted", needsOwnerApproval: null,
    })
    getUserInternal.mockResolvedValue({ id: "bot_bob", isBot: true, ownerUserId: "owner_bob" })
    const res = await deleteFriend(reqAs("owner_bob"), { params: { id: "fr_self_bot" } } as any)
    expect(res.status).toBe(403)
    expect(removeFriend).not.toHaveBeenCalled()
    expect(broadcastToUserSafe).not.toHaveBeenCalled()
  })

  it("cancelPendingRequest no-ops (row already gone) → still 204 with no broadcast", async () => {
    getFriendship.mockResolvedValue({
      id: "fr_1", requesterId: "u_alice", addresseeId: "bot_yara", status: "pending", needsOwnerApproval: "owner_carol",
    })
    cancelPendingRequest.mockResolvedValue({ row: null, broadcasts: [] })
    const res = await deleteFriend(reqAs("u_alice"), ctx)
    expect(res.status).toBe(204)
    expect(broadcastToUserSafe).not.toHaveBeenCalled()
  })

  it("target-owner may NOT DELETE an inbound pending (uses owner-decision) → 403", async () => {
    getFriendship.mockResolvedValue({
      id: "fr_1", requesterId: "u_alice", addresseeId: "bot_yara", status: "pending", needsOwnerApproval: "owner_carol",
    })
    getUserInternal.mockResolvedValue({ id: "u_alice", isBot: false, ownerUserId: null })
    const res = await deleteFriend(reqAs("owner_carol"), ctx)
    expect(res.status).toBe(403)
    expect(removeFriend).not.toHaveBeenCalled()
    expect(cancelPendingRequest).not.toHaveBeenCalled()
  })
})

describe("DELETE — bot CLI arm (resolve?username=name#0042)", () => {
  beforeEach(() => vi.clearAllMocks())

  it("403 when a bot passes a raw friendship id instead of resolve", async () => {
    const res = await deleteFriend(botDeleteReq("Alice#0042"), ctx)
    expect(res.status).toBe(403)
    expect(removeFriend).not.toHaveBeenCalled()
  })

  it("400 when --username is missing or not in name#0042 format", async () => {
    expect((await deleteFriend(botDeleteReq(""), resolveCtx)).status).toBe(400)
    expect((await deleteFriend(botDeleteReq("AliceNoTag"), resolveCtx)).status).toBe(400)
  })

  it("bot removes an accepted external human friend → 200 + hard delete + friend.remove to peer", async () => {
    getUserByNameAndDiscriminator.mockResolvedValue({ id: "u_alice", name: "Alice", discriminator: "0042" })
    getUserInternal.mockResolvedValue({ id: "u_alice", isBot: false, ownerUserId: null, deletedAt: null })
    findActive.mockResolvedValue({ id: "fr_ext_1", requesterId: "bot_bob", addresseeId: "u_alice", status: "accepted", needsOwnerApproval: null })
    removeFriend.mockResolvedValue({ id: "fr_ext_1" })

    const res = await deleteFriend(botDeleteReq("Alice#0042"), resolveCtx)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      removed: true,
      friendshipId: "fr_ext_1",
      username: "Alice#0042",
      previousStatus: "accepted",
    })
    expect(removeFriend).toHaveBeenCalledWith(expect.anything(), "fr_ext_1")
    expect(broadcastToUserSafe).toHaveBeenCalledTimes(1)
    expect(broadcastToUserSafe).toHaveBeenCalledWith("u_alice", expect.objectContaining({ friendshipId: "fr_ext_1" }))
  })

  it("bot removes an accepted external bot friend → 200 + broadcasts to external bot AND its owner", async () => {
    getUserByNameAndDiscriminator.mockResolvedValue({ id: "bot_carol", name: "CarolBot", discriminator: "9999" })
    getUserInternal.mockResolvedValue({ id: "bot_carol", isBot: true, ownerUserId: "owner_carol", deletedAt: null })
    findActive.mockResolvedValue({ id: "fr_b2b", requesterId: "bot_carol", addresseeId: "bot_bob", status: "accepted", needsOwnerApproval: null })
    removeFriend.mockResolvedValue({ id: "fr_b2b" })

    const res = await deleteFriend(botDeleteReq("CarolBot#9999"), resolveCtx)
    expect(res.status).toBe(200)
    expect(broadcastToUserSafe).toHaveBeenCalledTimes(2)
    expect(broadcastToUserSafe).toHaveBeenCalledWith("bot_carol", expect.objectContaining({ friendshipId: "fr_b2b" }))
    expect(broadcastToUserSafe).toHaveBeenCalledWith("owner_carol", expect.objectContaining({ friendshipId: "fr_b2b" }))
  })

  it("bot cancels its own gated outgoing pending request → 200 + soft-cancel + owner card rehydration", async () => {
    getUserByNameAndDiscriminator.mockResolvedValue({ id: "u_alice", name: "Alice", discriminator: "0042" })
    getUserInternal.mockResolvedValue({ id: "u_alice", isBot: false, ownerUserId: null, deletedAt: null })
    findActive.mockResolvedValue({ id: "fr_pend", requesterId: "bot_bob", addresseeId: "u_alice", status: "pending", needsOwnerApproval: "owner_bob" })
    cancelPendingRequest.mockResolvedValue({
      row: { id: "fr_pend", status: "cancelled" },
      broadcasts: [{ userId: "owner_bob", event: { type: "community:dm.message_updated", approval: { status: "cancelled" } } }],
    })

    const res = await deleteFriend(botDeleteReq("Alice#0042"), resolveCtx)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      removed: true,
      friendshipId: "fr_pend",
      username: "Alice#0042",
      previousStatus: "pending",
    })
    expect(cancelPendingRequest).toHaveBeenCalledWith(expect.anything(), "fr_pend")
    expect(removeFriend).not.toHaveBeenCalled()
    expect(broadcastToUserSafe).toHaveBeenCalledWith("owner_bob", expect.objectContaining({ type: "community:dm.message_updated" }))
  })

  it("403 when a bot tries to cancel an incoming pending request addressed to it", async () => {
    getUserByNameAndDiscriminator.mockResolvedValue({ id: "u_alice", name: "Alice", discriminator: "0042" })
    getUserInternal.mockResolvedValue({ id: "u_alice", isBot: false, ownerUserId: null, deletedAt: null })
    findActive.mockResolvedValue({ id: "fr_in", requesterId: "u_alice", addresseeId: "bot_bob", status: "pending", needsOwnerApproval: "owner_bob" })

    const res = await deleteFriend(botDeleteReq("Alice#0042"), resolveCtx)
    expect(res.status).toBe(403)
    expect(removeFriend).not.toHaveBeenCalled()
    expect(cancelPendingRequest).not.toHaveBeenCalled()
  })

  it("refuses removing self (400), owner (403), or same-owner sibling bot (403)", async () => {
    // Self
    getUserByNameAndDiscriminator.mockResolvedValue({ id: "bot_bob", name: "BobBot", discriminator: "0001" })
    getUserInternal.mockResolvedValue({ id: "bot_bob", isBot: true, ownerUserId: "owner_bob", deletedAt: null })
    expect((await deleteFriend(botDeleteReq("BobBot#0001"), resolveCtx)).status).toBe(400)

    // Owner
    getUserByNameAndDiscriminator.mockResolvedValue({ id: "owner_bob", name: "Bob", discriminator: "0001" })
    getUserInternal.mockResolvedValue({ id: "owner_bob", isBot: false, ownerUserId: null, deletedAt: null })
    expect((await deleteFriend(botDeleteReq("Bob#0001"), resolveCtx)).status).toBe(403)

    // Same-owner sibling bot
    getUserByNameAndDiscriminator.mockResolvedValue({ id: "bot_sib", name: "SibBot", discriminator: "0002" })
    getUserInternal.mockResolvedValue({ id: "bot_sib", isBot: true, ownerUserId: "owner_bob", deletedAt: null })
    expect((await deleteFriend(botDeleteReq("SibBot#0002"), resolveCtx)).status).toBe(403)

    expect(findActive).not.toHaveBeenCalled()
    expect(removeFriend).not.toHaveBeenCalled()
  })

  it("404 when no active friendship exists with the target", async () => {
    getUserByNameAndDiscriminator.mockResolvedValue({ id: "u_stranger", name: "Stranger", discriminator: "1234" })
    getUserInternal.mockResolvedValue({ id: "u_stranger", isBot: false, ownerUserId: null, deletedAt: null })
    findActive.mockResolvedValue(null)

    const res = await deleteFriend(botDeleteReq("Stranger#1234"), resolveCtx)
    expect(res.status).toBe(404)
  })
})
