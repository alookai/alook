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

  it("returns canonical lower_snake_case error codes across friend mutation error branches", async () => {
    const assertCode = async (res: Response, status: number, code: string) => {
      expect(res.status).toBe(status)
      const body = (await res.json()) as { code?: string; error?: { domainCode?: string } }
      expect(body.error?.domainCode ?? body.code).toBe(code)
    }

    // Human friend request error branches
    q.user.getUserByNameAndDiscriminator.mockResolvedValueOnce(null)
    await assertCode(
      await req.human("POST", "/api/community/friends/request", { body: { username: "Ghost#9999" } }),
      404,
      "user_not_found",
    )
    await assertCode(
      await req.human("POST", "/api/community/friends/request", { body: {} }),
      400,
      "friend_target_required",
    )
    await assertCode(
      await req.human("POST", "/api/community/friends/request", { body: { userId: "human_1" } }),
      400,
      "cannot_friend_self",
    )
    q.user.getUserInternal.mockResolvedValueOnce(null)
    await assertCode(
      await req.human("POST", "/api/community/friends/request", { body: { userId: "u_gone" } }),
      404,
      "user_not_found",
    )
    q.user.getUserInternal.mockResolvedValueOnce({
      id: "bot_own", isBot: true, ownerUserId: "human_1", deletedAt: null,
    })
    await assertCode(
      await req.human("POST", "/api/community/friends/request", { body: { userId: "bot_own" } }),
      409,
      "already_friends",
    )
    q.communityFriendship.isBlocked.mockResolvedValueOnce(true)
    await assertCode(
      await req.human("POST", "/api/community/friends/request", { body: { userId: "u_peer" } }),
      403,
      "blocked",
    )
    for (const [msg, status, code] of [
      ["blocked", 403, "blocked"],
      ["already friends", 409, "already_friends"],
      ["friend request already sent", 409, "friend_request_already_sent"],
    ] as const) {
      q.communityFriendship.sendRequest.mockRejectedValueOnce(new Error(msg))
      await assertCode(
        await req.human("POST", "/api/community/friends/request", { body: { userId: "u_peer" } }),
        status,
        code,
      )
    }

    // Bot friend request error branches
    await assertCode(
      await req.bot("POST", "/api/community/friends/request", { body: { username: "" } }),
      400,
      "invalid_payload",
    )
    await assertCode(
      await req.bot("POST", "/api/community/friends/request", { body: { username: "no-tag" } }),
      400,
      "invalid_username_format",
    )
    q.user.getUserByNameAndDiscriminator.mockResolvedValueOnce(null)
    await assertCode(
      await req.bot("POST", "/api/community/friends/request", { body: { username: "Ghost#0001" } }),
      404,
      "user_not_found",
    )
    q.user.getUserByNameAndDiscriminator.mockResolvedValueOnce({ id: "bot_1", name: "Bot", discriminator: "0001" })
    await assertCode(
      await req.bot("POST", "/api/community/friends/request", { body: { username: "Bot#0001" } }),
      400,
      "cannot_friend_self",
    )
    q.user.getUserByNameAndDiscriminator.mockResolvedValueOnce({ id: "human_1", name: "Owner", discriminator: "0001" })
    await assertCode(
      await req.bot("POST", "/api/community/friends/request", { body: { username: "Owner#0001" } }),
      409,
      "already_friends",
    )
    q.user.getUserByNameAndDiscriminator.mockResolvedValueOnce({ id: "u_del", name: "Del", discriminator: "0002" })
    q.user.getUserInternal.mockResolvedValueOnce(null)
    await assertCode(
      await req.bot("POST", "/api/community/friends/request", { body: { username: "Del#0002" } }),
      404,
      "user_not_found",
    )
    q.user.getUserByNameAndDiscriminator.mockResolvedValueOnce({ id: "bot_sib", name: "Sib", discriminator: "0003" })
    q.user.getUserInternal.mockResolvedValueOnce({
      id: "bot_sib", isBot: true, ownerUserId: "human_1", deletedAt: null,
    })
    q.communityFriendship.isBlocked.mockResolvedValueOnce(true)
    await assertCode(
      await req.bot("POST", "/api/community/friends/request", { body: { username: "Sib#0003" } }),
      403,
      "blocked",
    )
    q.user.getUserByNameAndDiscriminator.mockResolvedValueOnce({ id: "bot_sib", name: "Sib", discriminator: "0003" })
    q.user.getUserInternal.mockResolvedValueOnce({
      id: "bot_sib", isBot: true, ownerUserId: "human_1", deletedAt: null,
    })
    q.communityFriendship.ensureSiblingBotFriendship.mockResolvedValueOnce({ blocked: true, friendshipId: "" })
    await assertCode(
      await req.bot("POST", "/api/community/friends/request", { body: { username: "Sib#0003" } }),
      403,
      "blocked",
    )
    q.user.getUserByNameAndDiscriminator.mockResolvedValueOnce({ id: "u_peer", name: "Bob", discriminator: "0002" })
    q.communityFriendship.isBlocked.mockResolvedValueOnce(true)
    await assertCode(
      await req.bot("POST", "/api/community/friends/request", { body: { username: "Bob#0002" } }),
      403,
      "blocked",
    )
    q.user.getUserByNameAndDiscriminator.mockResolvedValueOnce({ id: "u_peer", name: "Bob", discriminator: "0002" })
    q.communityFriendship.sendRequest.mockRejectedValueOnce(new Error("already friends"))
    await assertCode(
      await req.bot("POST", "/api/community/friends/request", { body: { username: "Bob#0002" } }),
      409,
      "already_friends",
    )

    // Bot friend remove error branches
    await assertCode(await req.bot("DELETE", "/api/community/friends/f_direct"), 403, "bot_remove_requires_username")
    await assertCode(
      await req.bot("DELETE", "/api/community/friends/resolve?username=bad"),
      400,
      "invalid_username_format",
    )
    q.user.getUserByNameAndDiscriminator.mockResolvedValueOnce(null)
    await assertCode(
      await req.bot("DELETE", "/api/community/friends/resolve?username=Ghost%230001"),
      404,
      "user_not_found",
    )
    q.user.getUserByNameAndDiscriminator.mockResolvedValueOnce({ id: "u_del", name: "Del", discriminator: "0002" })
    q.user.getUserInternal.mockResolvedValueOnce(null)
    await assertCode(
      await req.bot("DELETE", "/api/community/friends/resolve?username=Del%230002"),
      404,
      "user_not_found",
    )
    q.user.getUserByNameAndDiscriminator.mockResolvedValueOnce({ id: "bot_1", name: "Bot", discriminator: "0001" })
    await assertCode(
      await req.bot("DELETE", "/api/community/friends/resolve?username=Bot%230001"),
      400,
      "cannot_remove_self",
    )
    q.user.getUserByNameAndDiscriminator.mockResolvedValueOnce({ id: "human_1", name: "Owner", discriminator: "0001" })
    await assertCode(
      await req.bot("DELETE", "/api/community/friends/resolve?username=Owner%230001"),
      403,
      "cannot_remove_owner",
    )
    q.user.getUserByNameAndDiscriminator.mockResolvedValueOnce({ id: "bot_sib", name: "Sib", discriminator: "0003" })
    q.user.getUserInternal.mockResolvedValueOnce({
      id: "bot_sib", isBot: true, ownerUserId: "human_1", deletedAt: null,
    })
    await assertCode(
      await req.bot("DELETE", "/api/community/friends/resolve?username=Sib%230003"),
      403,
      "cannot_remove_household_bot",
    )
    q.user.getUserByNameAndDiscriminator.mockResolvedValueOnce({ id: "u_peer", name: "Bob", discriminator: "0002" })
    q.communityFriendship.findActive.mockResolvedValueOnce(null)
    await assertCode(
      await req.bot("DELETE", "/api/community/friends/resolve?username=Bob%230002"),
      404,
      "friendship_not_found",
    )
    q.user.getUserByNameAndDiscriminator.mockResolvedValueOnce({ id: "u_peer", name: "Bob", discriminator: "0002" })
    q.communityFriendship.findActive.mockResolvedValueOnce({
      id: "f_in", requesterId: "u_peer", addresseeId: "bot_1", status: "pending", needsOwnerApproval: null,
    })
    await assertCode(
      await req.bot("DELETE", "/api/community/friends/resolve?username=Bob%230002"),
      403,
      "friend_cancel_forbidden",
    )

    // Human friend remove, accept, reject, owner-decision error branches
    q.communityFriendship.getFriendship.mockResolvedValueOnce(null)
    await assertCode(await req.human("DELETE", "/api/community/friends/f_none"), 404, "friendship_not_found")
    q.communityFriendship.getFriendship.mockResolvedValueOnce({
      id: "f_other", requesterId: "u_a", addresseeId: "u_b", status: "accepted", needsOwnerApproval: null,
    })
    await assertCode(await req.human("DELETE", "/api/community/friends/f_other"), 403, "friendship_not_participant")
    q.communityFriendship.getFriendship.mockResolvedValueOnce({
      id: "f_ownbot", requesterId: "human_1", addresseeId: "bot_own", status: "accepted", needsOwnerApproval: null,
    })
    q.user.getUserInternal.mockResolvedValueOnce({
      id: "bot_own", isBot: true, ownerUserId: "human_1", deletedAt: null,
    })
    await assertCode(await req.human("DELETE", "/api/community/friends/f_ownbot"), 403, "cannot_remove_household_bot")
    q.communityFriendship.getFriendship.mockResolvedValueOnce({
      id: "f_pend", requesterId: "u_other", addresseeId: "human_1", status: "pending", needsOwnerApproval: null,
    })
    await assertCode(await req.human("DELETE", "/api/community/friends/f_pend"), 403, "friend_cancel_forbidden")
    q.communityFriendship.getFriendship.mockResolvedValueOnce({
      id: "f_old", requesterId: "human_1", addresseeId: "u_peer", status: "rejected", needsOwnerApproval: null,
    })
    await assertCode(await req.human("DELETE", "/api/community/friends/f_old"), 400, "friendship_not_active")

    q.communityFriendship.getFriendship.mockResolvedValueOnce(null)
    await assertCode(await req.human("POST", "/api/community/friends/f_none/accept"), 404, "friendship_not_found")
    q.communityFriendship.getFriendship.mockResolvedValueOnce({
      id: "f_a", requesterId: "human_1", addresseeId: "u_peer", status: "pending", needsOwnerApproval: null,
    })
    await assertCode(await req.human("POST", "/api/community/friends/f_a/accept"), 403, "friend_accept_forbidden")
    q.communityFriendship.getFriendship.mockResolvedValueOnce({
      id: "f_b", requesterId: "u_peer", addresseeId: "human_1", status: "pending", needsOwnerApproval: null,
    })
    q.communityFriendship.acceptRequest.mockResolvedValueOnce({ ok: false })
    await assertCode(await req.human("POST", "/api/community/friends/f_b/accept"), 400, "friend_request_not_pending")

    q.communityFriendship.getFriendship.mockResolvedValueOnce(null)
    await assertCode(await req.human("POST", "/api/community/friends/f_none/reject"), 404, "friendship_not_found")
    q.communityFriendship.getFriendship.mockResolvedValueOnce({
      id: "f_c", requesterId: "u_a", addresseeId: "u_b", status: "pending", needsOwnerApproval: null,
    })
    await assertCode(await req.human("POST", "/api/community/friends/f_c/reject"), 403, "friendship_not_participant")
    q.communityFriendship.getFriendship.mockResolvedValueOnce({
      id: "f_d", requesterId: "bot_other", addresseeId: "human_1", status: "pending", needsOwnerApproval: "owner_2",
    })
    await assertCode(
      await req.human("POST", "/api/community/friends/f_d/reject"),
      403,
      "friend_owner_approval_required",
    )
    q.communityFriendship.getFriendship.mockResolvedValueOnce({
      id: "f_e", requesterId: "u_peer", addresseeId: "human_1", status: "pending", needsOwnerApproval: null,
    })
    q.communityFriendship.rejectRequest.mockResolvedValueOnce({ row: null, broadcasts: [] })
    await assertCode(await req.human("POST", "/api/community/friends/f_e/reject"), 400, "friend_request_not_pending")

    await assertCode(
      await req.human("POST", "/api/community/friends/f_x/owner-decision", { body: { decision: "maybe" } }),
      400,
      "invalid_owner_decision",
    )
    q.communityFriendship.ownerDecideOnRow.mockResolvedValueOnce({ ok: false, reason: "forbidden" })
    await assertCode(
      await req.human("POST", "/api/community/friends/f_x/owner-decision", { body: { decision: "approve" } }),
      403,
      "forbidden",
    )
    q.communityFriendship.ownerDecideOnRow.mockResolvedValueOnce({ ok: false, reason: "already_resolved" })
    await assertCode(
      await req.human("POST", "/api/community/friends/f_x/owner-decision", { body: { decision: "deny" } }),
      409,
      "already_resolved",
    )
  })
})
