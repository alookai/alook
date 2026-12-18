import { BUSINESS_SCHEMA_VERSION } from "@alook/shared"
import { beforeEach, describe, expect, it, vi } from "vitest"
import {
  createRouteRequester,
  makeApiEnv,
  makeHumanSession,
  makeRunnerKeyAuth,
} from "../route-test-helpers"

const mockGetSessionWithUserByToken = vi.fn()
const mockFindActiveAgentRunnerKeyByBearer = vi.fn()
const mockGetUserInternal = vi.fn()
const mockGetUserPublic = vi.fn()
const mockGetUserByNameAndDiscriminator = vi.fn()
const mockGetBotBinding = vi.fn()
const mockListFriends = vi.fn()
const mockListBlocked = vi.fn()
const mockListPending = vi.fn()
const mockListAgentFriends = vi.fn()
const mockGetFriendUserIds = vi.fn()
const mockListDmPeerUserIds = vi.fn()
const mockIsBlocked = vi.fn()
const mockSendRequest = vi.fn()
const mockEnsureSiblingBotFriendship = vi.fn()
const mockGetFriendship = vi.fn()
const mockFindActive = vi.fn()
const mockRemoveFriend = vi.fn()
const mockCancelPendingRequest = vi.fn()
const mockAcceptRequest = vi.fn()
const mockRejectRequest = vi.fn()
const mockOwnerDecideOnRow = vi.fn()
const mockListReadableMessageChannelsForUser = vi.fn()
const mockGetMessagesByIdsInChannels = vi.fn()
const mockListChannelMembershipsForUserInChannels = vi.fn()
const mockGetResourceProfiles = vi.fn()
const mockClaimIdempotencyKey = vi.fn()
const mockCompleteIdempotencyKey = vi.fn()

vi.mock("../../services/db", () => ({
  getDb: vi.fn(() => ({ kind: "read-db" })),
  getPrimaryDb: vi.fn(() => ({ kind: "primary-db" })),
}))

vi.mock("@alook/shared/db", async () => {
  const actual = await vi.importActual<typeof import("@alook/shared/db")>("@alook/shared/db")
  return {
    ...actual,
    withD1Retry: (op: () => unknown) => op(),
    queries: {
      ...actual.queries,
      session: {
        ...actual.queries.session,
        getSessionWithUserByToken: (...args: unknown[]) => mockGetSessionWithUserByToken(...args),
      },
      communityMachine: {
        ...actual.queries.communityMachine,
        findActiveAgentRunnerKeyByBearer: (...args: unknown[]) =>
          mockFindActiveAgentRunnerKeyByBearer(...args),
      },
      user: {
        ...actual.queries.user,
        getUserInternal: (...args: unknown[]) => mockGetUserInternal(...args),
        getUserPublic: (...args: unknown[]) => mockGetUserPublic(...args),
        getUserByNameAndDiscriminator: (...args: unknown[]) =>
          mockGetUserByNameAndDiscriminator(...args),
      },
      communityBot: {
        ...actual.queries.communityBot,
        getBotBinding: (...args: unknown[]) => mockGetBotBinding(...args),
      },
      communityFriendship: {
        ...actual.queries.communityFriendship,
        listFriends: (...args: unknown[]) => mockListFriends(...args),
        listBlocked: (...args: unknown[]) => mockListBlocked(...args),
        listPending: (...args: unknown[]) => mockListPending(...args),
        listAgentFriends: (...args: unknown[]) => mockListAgentFriends(...args),
        getFriendUserIds: (...args: unknown[]) => mockGetFriendUserIds(...args),
        isBlocked: (...args: unknown[]) => mockIsBlocked(...args),
        sendRequest: (...args: unknown[]) => mockSendRequest(...args),
        ensureSiblingBotFriendship: (...args: unknown[]) => mockEnsureSiblingBotFriendship(...args),
        getFriendship: (...args: unknown[]) => mockGetFriendship(...args),
        findActive: (...args: unknown[]) => mockFindActive(...args),
        removeFriend: (...args: unknown[]) => mockRemoveFriend(...args),
        cancelPendingRequest: (...args: unknown[]) => mockCancelPendingRequest(...args),
        acceptRequest: (...args: unknown[]) => mockAcceptRequest(...args),
        rejectRequest: (...args: unknown[]) => mockRejectRequest(...args),
        ownerDecideOnRow: (...args: unknown[]) => mockOwnerDecideOnRow(...args),
      },
      communityDm: {
        ...actual.queries.communityDm,
        listDmPeerUserIds: (...args: unknown[]) => mockListDmPeerUserIds(...args),
      },
      communityChannel: {
        ...actual.queries.communityChannel,
        listReadableMessageChannelsForUser: (...args: unknown[]) =>
          mockListReadableMessageChannelsForUser(...args),
        listChannelMembershipsForUserInChannels: (...args: unknown[]) =>
          mockListChannelMembershipsForUserInChannels(...args),
      },
      communityMessage: {
        ...actual.queries.communityMessage,
        getMessagesByIdsInChannels: (...args: unknown[]) => mockGetMessagesByIdsInChannels(...args),
      },
      communityUserProfile: {
        ...actual.queries.communityUserProfile,
        getResourceProfiles: (...args: unknown[]) => mockGetResourceProfiles(...args),
      },
      reliability: {
        ...actual.queries.reliability,
        claimIdempotencyKey: (...args: unknown[]) => mockClaimIdempotencyKey(...args),
        completeIdempotencyKey: (...args: unknown[]) => mockCompleteIdempotencyKey(...args),
      },
    },
  }
})

import { app } from "../../app"

const SECRET = "friends-routes-secret"
const req = createRouteRequester(app, SECRET, {
  token: "tok_fr",
  makeEnv: () =>
    makeApiEnv(SECRET, {
      wsFetch: vi.fn(async (input: string | URL | Request) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
        return url.includes("/presence/users")
          ? Response.json({ online: ["u_peer"], offline: [] })
          : Response.json({ sent: 1 })
      }),
    }),
})

describe("community/friends routes", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockGetSessionWithUserByToken.mockResolvedValue(makeHumanSession())
    mockFindActiveAgentRunnerKeyByBearer.mockResolvedValue(makeRunnerKeyAuth({ userId: "human_1" }))
    mockGetUserInternal.mockResolvedValue({ id: "u_peer", isBot: false, ownerUserId: null, deletedAt: null })
    mockGetBotBinding.mockResolvedValue({ machineId: "m_1", isActive: true })
    mockListReadableMessageChannelsForUser.mockResolvedValue([])
    mockGetMessagesByIdsInChannels.mockResolvedValue([])
    mockListChannelMembershipsForUserInChannels.mockResolvedValue([])
    mockGetResourceProfiles.mockResolvedValue([
      { id: "human_1", name: "Alice", discriminator: "0001", avatar: null, avatarVersion: 0, statusEmoji: null, statusText: null },
      { id: "u_peer", name: "Bob", discriminator: "0002", avatar: null, avatarVersion: 0, statusEmoji: null, statusText: null },
    ])
    mockIsBlocked.mockResolvedValue(false)
  })

  it("serves accepted, blocked (denying bots before query), pending, and presence reads", async () => {
    mockListFriends.mockResolvedValueOnce([{ id: "f_1", friendUserId: "u_peer" }])
    const acceptedRes = await req.human("GET", "/api/community/friends/accepted")
    expect(acceptedRes.status).toBe(200)
    await expect(acceptedRes.json()).resolves.toMatchObject({
      contractVersion: BUSINESS_SCHEMA_VERSION,
      friends: [{ id: "f_1", userId: "u_peer", sub: "" }],
    })

    mockGetUserInternal.mockResolvedValueOnce({ id: "bot_1", isBot: true, deletedAt: null })
    expect((await req.bot("GET", "/api/community/friends/blocked")).status).toBe(403)
    expect(mockListBlocked).not.toHaveBeenCalled()

    mockListBlocked.mockResolvedValueOnce([{ id: "b_1", blockedUserId: "u_peer" }])
    expect((await req.human("GET", "/api/community/friends/blocked")).status).toBe(200)

    mockListPending.mockResolvedValueOnce([{ id: "p_1", userId: "u_peer", kind: "incoming", needsOwnerApproval: null }])
    expect((await req.human("GET", "/api/community/friends/pending")).status).toBe(200)

    mockGetFriendUserIds.mockResolvedValueOnce(["u_peer"])
    mockListDmPeerUserIds.mockResolvedValueOnce([])
    const presenceRes = await req.human("GET", "/api/community/friends/presence")
    expect(presenceRes.status).toBe(200)
    await expect(presenceRes.json()).resolves.toEqual({ online: ["u_peer"], offline: [] })
  })

  it("handles human and bot friend requests, remove/cancel, accept/reject guardrails, and owner decisions", async () => {
    mockClaimIdempotencyKey.mockResolvedValueOnce({ kind: "claimed" })
    mockSendRequest.mockResolvedValueOnce({ kind: "pending", friendship: { id: "f_1", status: "pending" }, broadcasts: [] })
    const reqRes = await req.human("POST", "/api/community/friends/request", {
      headers: { "Idempotency-Key": "fr-k1" },
      body: { userId: "u_peer" },
    })
    expect(reqRes.status).toBe(201)
    expect(mockCompleteIdempotencyKey).toHaveBeenCalledOnce()

    mockGetUserInternal.mockResolvedValueOnce({ id: "bot_sib", isBot: true, ownerUserId: "human_1", deletedAt: null })
    mockGetUserByNameAndDiscriminator.mockResolvedValueOnce({ id: "bot_sib", name: "Sibling", discriminator: "0003" })
    mockEnsureSiblingBotFriendship.mockResolvedValueOnce({ blocked: false, friendshipId: "f_sib" })
    const botReq = await req.bot("POST", "/api/community/friends/request", { body: { username: "Sibling#0003" } })
    expect(botReq.status).toBe(200)
    await expect(botReq.json()).resolves.toEqual({ friendshipId: "f_sib", status: "accepted", hint: null })

    mockGetFriendship.mockResolvedValueOnce({
      id: "f_gated",
      requesterId: "bot_other",
      addresseeId: "human_1",
      status: "pending",
      needsOwnerApproval: "owner_2",
    })
    expect((await req.human("POST", "/api/community/friends/f_gated/accept")).status).toBe(403)

    mockGetFriendship.mockResolvedValueOnce({
      id: "f_open",
      requesterId: "u_peer",
      addresseeId: "human_1",
      status: "pending",
      needsOwnerApproval: null,
    })
    mockAcceptRequest.mockResolvedValueOnce({ ok: true, friendship: { id: "f_open", status: "accepted" }, broadcasts: [] })
    expect((await req.human("POST", "/api/community/friends/f_open/accept")).status).toBe(200)

    mockGetFriendship.mockResolvedValueOnce({
      id: "f_rej",
      requesterId: "u_peer",
      addresseeId: "human_1",
      status: "pending",
      needsOwnerApproval: null,
    })
    mockRejectRequest.mockResolvedValueOnce({ row: { id: "f_rej" }, broadcasts: [] })
    expect((await req.human("POST", "/api/community/friends/f_rej/reject")).status).toBe(200)

    mockOwnerDecideOnRow.mockResolvedValueOnce({ ok: true, friendship: { id: "f_gated", status: "pending" }, broadcasts: [] })
    const ownerDecision = await req.human("POST", "/api/community/friends/f_gated/owner-decision", {
      body: { decision: "approve" },
    })
    expect(ownerDecision.status).toBe(200)
    await expect(ownerDecision.json()).resolves.toEqual({ status: "pending", friendshipId: "f_gated" })

    mockGetFriendship.mockResolvedValueOnce({
      id: "f_del",
      requesterId: "human_1",
      addresseeId: "u_peer",
      status: "accepted",
      needsOwnerApproval: null,
    })
    mockRemoveFriend.mockResolvedValueOnce(undefined)
    expect((await req.human("DELETE", "/api/community/friends/f_del")).status).toBe(204)
  })
})
