import { BUSINESS_SCHEMA_VERSION, WS_EVENTS } from "@alook/shared"
import { beforeEach, describe, expect, it, vi } from "vitest"
import {
  createRouteRequester,
  makeApiEnv,
  makeHumanSession,
  makeMockDbServices,
  makeRunnerKeyAuth,
  mockSharedDbQueries,
} from "../route-test-helpers"

const q = vi.hoisted(() => ({
  session: {
    getSessionWithUserByToken: vi.fn(),
  },
  communityMachine: {
    findActiveAgentRunnerKeyByBearer: vi.fn(),
  },
  user: {
    getUserInternal: vi.fn(),
    getUserPublic: vi.fn(),
    getUserByNameAndDiscriminator: vi.fn(),
  },
  communityBot: {
    getBotBinding: vi.fn(),
  },
  communityFriendship: {
    listFriends: vi.fn(),
    listBlocked: vi.fn(),
    listPending: vi.fn(),
    listAgentFriends: vi.fn(),
    getFriendUserIds: vi.fn(),
    isBlocked: vi.fn(),
    sendRequest: vi.fn(),
    ensureSiblingBotFriendship: vi.fn(),
    getFriendship: vi.fn(),
    findActive: vi.fn(),
    removeFriend: vi.fn(),
    cancelPendingRequest: vi.fn(),
    acceptRequest: vi.fn(),
    rejectRequest: vi.fn(),
    ownerDecideOnRow: vi.fn(),
  },
  communityDm: {
    listDmPeerUserIds: vi.fn(),
    listGroupDmPeerUserIds: vi.fn(),
  },
  communityChannel: {
    listReadableMessageChannelsForUser: vi.fn(),
    listChannelMembershipsForUserInChannels: vi.fn(),
  },
  communityMessage: {
    getMessagesByIdsInChannels: vi.fn(),
  },
  communityUserProfile: {
    getResourceProfiles: vi.fn(),
  },
  reliability: {
    claimIdempotencyKey: vi.fn(),
    completeIdempotencyKey: vi.fn(),
  },
}))

vi.mock("../../services/db", () => makeMockDbServices())
vi.mock("@alook/shared/db", () => mockSharedDbQueries(q))

import { app } from "../../app"

const SECRET = "friends-routes-secret"
const wsCalls = vi.hoisted(() => [] as Array<{ url: string; body: unknown }>)
const req = createRouteRequester(app, SECRET, {
  token: "tok_fr",
  makeEnv: () =>
    makeApiEnv(SECRET, {
      wsFetch: vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
        const body = typeof init?.body === "string" ? JSON.parse(init.body) : null
        wsCalls.push({ url, body })
        if (url.includes("/presence/users")) {
          const ids = Array.isArray(body?.ids) ? (body.ids as string[]) : ["u_peer"]
          return Response.json({ online: ids, offline: [] })
        }
        return Response.json({ sent: 1 })
      }),
    }),
})

describe("community/friends routes", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    wsCalls.length = 0
    q.communityDm.listGroupDmPeerUserIds.mockResolvedValue([])
    q.session.getSessionWithUserByToken.mockResolvedValue(makeHumanSession())
    q.communityMachine.findActiveAgentRunnerKeyByBearer.mockResolvedValue(makeRunnerKeyAuth({ userId: "human_1" }))
    q.user.getUserInternal.mockResolvedValue({ id: "u_peer", isBot: false, ownerUserId: null, deletedAt: null })
    q.communityBot.getBotBinding.mockResolvedValue({ machineId: "m_1", isActive: true })
    q.communityChannel.listReadableMessageChannelsForUser.mockResolvedValue([])
    q.communityMessage.getMessagesByIdsInChannels.mockResolvedValue([])
    q.communityChannel.listChannelMembershipsForUserInChannels.mockResolvedValue([])
    q.communityUserProfile.getResourceProfiles.mockResolvedValue([
      { id: "human_1", name: "Alice", discriminator: "0001", avatar: null, avatarVersion: 0, statusEmoji: null, statusText: null },
      { id: "u_peer", name: "Bob", discriminator: "0002", avatar: null, avatarVersion: 0, statusEmoji: null, statusText: null },
    ])
    q.communityFriendship.isBlocked.mockResolvedValue(false)
  })

  it("serves accepted, blocked (denying bots before query), pending, and presence reads", async () => {
    q.communityFriendship.listFriends.mockResolvedValueOnce([{ id: "f_1", friendUserId: "u_peer" }])
    const acceptedRes = await req.human("GET", "/api/community/friends/accepted")
    expect(acceptedRes.status).toBe(200)
    await expect(acceptedRes.json()).resolves.toMatchObject({
      contractVersion: BUSINESS_SCHEMA_VERSION,
      friends: [{ id: "f_1", userId: "u_peer", sub: "" }],
    })

    q.user.getUserInternal.mockResolvedValueOnce({ id: "bot_1", isBot: true, deletedAt: null })
    expect((await req.bot("GET", "/api/community/friends/blocked")).status).toBe(403)
    expect(q.communityFriendship.listBlocked).not.toHaveBeenCalled()

    q.communityFriendship.listBlocked.mockResolvedValueOnce([{ id: "b_1", blockedUserId: "u_peer" }])
    expect((await req.human("GET", "/api/community/friends/blocked")).status).toBe(200)

    q.communityFriendship.listPending.mockResolvedValueOnce([{ id: "p_1", userId: "u_peer", kind: "incoming", needsOwnerApproval: null }])
    expect((await req.human("GET", "/api/community/friends/pending")).status).toBe(200)

    q.communityFriendship.getFriendUserIds.mockResolvedValueOnce(["u_peer"])
    q.communityDm.listDmPeerUserIds.mockResolvedValueOnce(["u_dm"])
    q.communityDm.listGroupDmPeerUserIds.mockResolvedValueOnce(["u_gdm"])
    const presenceRes = await req.human("GET", "/api/community/friends/presence")
    expect(presenceRes.status).toBe(200)
    expect(q.communityDm.listGroupDmPeerUserIds).toHaveBeenCalledWith(expect.anything(), "human_1", {
      excludeBlocked: true,
    })
    await expect(presenceRes.json()).resolves.toEqual({
      online: ["u_peer", "u_dm", "u_gdm"],
      offline: [],
    })
  })

  it("handles human and bot friend requests, remove/cancel, accept/reject guardrails, and owner decisions", async () => {
    q.reliability.claimIdempotencyKey.mockResolvedValueOnce({ kind: "claimed" })
    q.communityFriendship.sendRequest.mockResolvedValueOnce({ kind: "pending", friendship: { id: "f_1", status: "pending" }, broadcasts: [] })
    const reqRes = await req.human("POST", "/api/community/friends/request", {
      headers: { "Idempotency-Key": "fr-k1" },
      body: { userId: "u_peer" },
    })
    expect(reqRes.status).toBe(201)
    expect(q.reliability.completeIdempotencyKey).toHaveBeenCalledOnce()

    q.user.getUserInternal.mockResolvedValueOnce({ id: "bot_sib", isBot: true, ownerUserId: "human_1", deletedAt: null })
    q.user.getUserByNameAndDiscriminator.mockResolvedValueOnce({ id: "bot_sib", name: "Sibling", discriminator: "0003" })
    q.communityFriendship.ensureSiblingBotFriendship.mockResolvedValueOnce({ blocked: false, friendshipId: "f_sib" })
    const botReq = await req.bot("POST", "/api/community/friends/request", { body: { username: "Sibling#0003" } })
    expect(botReq.status).toBe(200)
    await expect(botReq.json()).resolves.toEqual({ friendshipId: "f_sib", status: "accepted", hint: null })

    q.communityFriendship.getFriendship.mockResolvedValueOnce({
      id: "f_gated",
      requesterId: "bot_other",
      addresseeId: "human_1",
      status: "pending",
      needsOwnerApproval: "owner_2",
    })
    expect((await req.human("POST", "/api/community/friends/f_gated/accept")).status).toBe(403)

    q.communityFriendship.getFriendship.mockResolvedValueOnce({
      id: "f_open",
      requesterId: "u_peer",
      addresseeId: "human_1",
      status: "pending",
      needsOwnerApproval: null,
    })
    q.communityFriendship.acceptRequest.mockResolvedValueOnce({ ok: true, friendship: { id: "f_open", status: "accepted" }, broadcasts: [] })
    expect((await req.human("POST", "/api/community/friends/f_open/accept")).status).toBe(200)

    wsCalls.length = 0
    q.communityFriendship.getFriendship.mockResolvedValueOnce({
      id: "f_rej",
      requesterId: "u_peer",
      addresseeId: "human_1",
      status: "pending",
      needsOwnerApproval: null,
    })
    q.communityFriendship.rejectRequest.mockResolvedValueOnce({ row: { id: "f_rej" }, broadcasts: [] })
    expect((await req.human("POST", "/api/community/friends/f_rej/reject")).status).toBe(200)
    const rejectTargets = wsCalls
      .filter((call) => (call.body as { type?: string } | null)?.type === WS_EVENTS.FRIEND_REJECT)
      .map((call) => call.url)
    expect(rejectTargets.some((url) => url.includes("u_peer"))).toBe(true)
    expect(rejectTargets.some((url) => url.includes("human_1"))).toBe(true)

    q.communityFriendship.ownerDecideOnRow.mockResolvedValueOnce({ ok: true, friendship: { id: "f_gated", status: "pending" }, broadcasts: [] })
    const ownerDecision = await req.human("POST", "/api/community/friends/f_gated/owner-decision", {
      body: { decision: "approve" },
    })
    expect(ownerDecision.status).toBe(200)
    await expect(ownerDecision.json()).resolves.toEqual({ status: "pending", friendshipId: "f_gated" })

    wsCalls.length = 0
    q.communityFriendship.getFriendship.mockResolvedValueOnce({
      id: "f_del",
      requesterId: "human_1",
      addresseeId: "u_peer",
      status: "accepted",
      needsOwnerApproval: null,
    })
    q.communityFriendship.removeFriend.mockResolvedValueOnce(undefined)
    expect((await req.human("DELETE", "/api/community/friends/f_del")).status).toBe(204)
    const removeTargets = wsCalls
      .filter((call) => (call.body as { type?: string } | null)?.type === WS_EVENTS.FRIEND_REMOVE)
      .map((call) => call.url)
    expect(removeTargets.some((url) => url.includes("u_peer"))).toBe(true)
    expect(removeTargets.some((url) => url.includes("human_1"))).toBe(true)
  })

  it("routes approved pending cancellations through cancelPendingRequest and notifies true parties", async () => {
    const cancelledCardBroadcast = {
      userId: "human_1",
      event: {
        type: WS_EVENTS.MESSAGE_UPDATED,
        channelId: "dm_owner_bot",
        messageId: "card_1",
        approval: {
          friendshipId: "f_bot_approved",
          status: "cancelled" as const,
          botProfile: {
            id: "bot_1",
            name: "Bot",
            discriminator: "0001",
            image: null,
            avatarVersion: 0,
          },
          otherProfile: {
            id: "u_peer",
            name: "Bob",
            discriminator: "0002",
            image: null,
            avatarVersion: 0,
          },
          waitingOn: null,
          waitingOnProfile: null,
        },
      },
    }

    // 1. Owner cancels bot's outgoing pending request after owner approval (needsOwnerApproval === null).
    wsCalls.length = 0
    q.communityFriendship.removeFriend.mockClear()
    q.communityFriendship.cancelPendingRequest.mockClear()
    q.communityFriendship.getFriendship.mockResolvedValueOnce({
      id: "f_bot_approved",
      requesterId: "bot_1",
      addresseeId: "u_peer",
      status: "pending",
      needsOwnerApproval: null,
    })
    q.user.getUserInternal.mockResolvedValueOnce({
      id: "bot_1",
      isBot: true,
      ownerUserId: "human_1",
      deletedAt: null,
    })
    q.communityFriendship.cancelPendingRequest.mockResolvedValueOnce({
      row: { id: "f_bot_approved", status: "cancelled" },
      broadcasts: [cancelledCardBroadcast],
    })
    expect((await req.human("DELETE", "/api/community/friends/f_bot_approved")).status).toBe(204)
    expect(q.communityFriendship.cancelPendingRequest).toHaveBeenCalledWith(
      expect.anything(),
      "f_bot_approved",
    )
    expect(q.communityFriendship.removeFriend).not.toHaveBeenCalled()
    const ownerCancelRemoves = wsCalls
      .filter((call) => (call.body as { type?: string } | null)?.type === WS_EVENTS.FRIEND_REMOVE)
      .map((call) => call.url)
    expect(ownerCancelRemoves.some((url) => url.includes("human_1"))).toBe(true)
    expect(ownerCancelRemoves.some((url) => url.includes("u_peer"))).toBe(true)
    expect(ownerCancelRemoves.some((url) => url.includes("bot_1"))).toBe(false)
    expect(
      wsCalls.some(
        (call) => (call.body as { type?: string } | null)?.type === WS_EVENTS.MESSAGE_UPDATED,
      ),
    ).toBe(true)

    // 2. Bot cancels its own outgoing pending request after owner approval (needsOwnerApproval === null).
    wsCalls.length = 0
    q.communityFriendship.removeFriend.mockClear()
    q.communityFriendship.cancelPendingRequest.mockClear()
    q.user.getUserByNameAndDiscriminator.mockResolvedValueOnce({
      id: "u_peer",
      name: "Bob",
      discriminator: "0002",
    })
    q.user.getUserInternal.mockResolvedValueOnce({
      id: "u_peer",
      isBot: false,
      ownerUserId: null,
      deletedAt: null,
    })
    q.communityFriendship.findActive.mockResolvedValueOnce({
      id: "f_bot_self_cancel",
      requesterId: "bot_1",
      addresseeId: "u_peer",
      status: "pending",
      needsOwnerApproval: null,
    })
    q.communityFriendship.cancelPendingRequest.mockResolvedValueOnce({
      row: { id: "f_bot_self_cancel", status: "cancelled" },
      broadcasts: [cancelledCardBroadcast],
    })
    const botCancelRes = await req.bot(
      "DELETE",
      "/api/community/friends/resolve?username=Bob%230002",
    )
    expect(botCancelRes.status).toBe(200)
    expect(q.communityFriendship.cancelPendingRequest).toHaveBeenCalledWith(
      expect.anything(),
      "f_bot_self_cancel",
    )
    expect(q.communityFriendship.removeFriend).not.toHaveBeenCalled()
    const botCancelRemoves = wsCalls
      .filter((call) => (call.body as { type?: string } | null)?.type === WS_EVENTS.FRIEND_REMOVE)
      .map((call) => call.url)
    expect(botCancelRemoves.some((url) => url.includes("human_1"))).toBe(true)
    expect(botCancelRemoves.some((url) => url.includes("u_peer"))).toBe(true)
    expect(
      wsCalls.some(
        (call) => (call.body as { type?: string } | null)?.type === WS_EVENTS.MESSAGE_UPDATED,
      ),
    ).toBe(true)

    // 3. Bot cancels approved pending request to a foreign bot -> notifies foreign bot's owner too.
    wsCalls.length = 0
    q.user.getUserByNameAndDiscriminator.mockResolvedValueOnce({
      id: "bot_foreign",
      name: "ForeignBot",
      discriminator: "0099",
    })
    q.user.getUserInternal.mockResolvedValueOnce({
      id: "bot_foreign",
      isBot: true,
      ownerUserId: "owner_foreign",
      deletedAt: null,
    })
    q.communityFriendship.findActive.mockResolvedValueOnce({
      id: "f_bot_foreign",
      requesterId: "bot_1",
      addresseeId: "bot_foreign",
      status: "pending",
      needsOwnerApproval: null,
    })
    q.communityFriendship.cancelPendingRequest.mockResolvedValueOnce({
      row: { id: "f_bot_foreign", status: "cancelled" },
      broadcasts: [],
    })
    const foreignCancelRes = await req.bot(
      "DELETE",
      "/api/community/friends/resolve?username=ForeignBot%230099",
    )
    expect(foreignCancelRes.status).toBe(200)
    const foreignRemoveUrls = wsCalls
      .filter((call) => (call.body as { type?: string } | null)?.type === WS_EVENTS.FRIEND_REMOVE)
      .map((call) => call.url)
    expect(foreignRemoveUrls.some((url) => url.includes("human_1"))).toBe(true)
    expect(foreignRemoveUrls.some((url) => url.includes("bot_foreign"))).toBe(true)
    expect(foreignRemoveUrls.some((url) => url.includes("owner_foreign"))).toBe(true)
  })
})
