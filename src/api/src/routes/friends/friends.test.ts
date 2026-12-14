import { createHmac } from "node:crypto"
import { BUSINESS_SCHEMA_VERSION, COMMUNITY_CONTRACT_HEADER } from "@alook/shared"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { ApiEnv } from "../../types"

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

function makeCookie(token = "tok_fr"): string {
  const sig = createHmac("sha256", SECRET).update(token).digest("base64")
  return `__Secure-better-auth.session_token=${encodeURIComponent(`${token}.${sig}`)}`
}

function makeEnv(): ApiEnv {
  return {
    DB: {} as D1Database,
    WS_DO_WORKER: {
      fetch: vi.fn(async (input: string) =>
        input.includes("/presence/users")
          ? Response.json({ online: ["u_peer"], offline: [] })
          : Response.json({ sent: 1 }),
      ),
    } as unknown as Fetcher,
    BETTER_AUTH_SECRET: SECRET,
  } as ApiEnv
}

describe("community/friends routes", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockGetSessionWithUserByToken.mockResolvedValue({
      sessionId: "sess_1",
      userId: "human_1",
      email: "human@example.test",
      expiresAt: "2099-01-01T00:00:00.000Z",
      isBot: false,
      deletedAt: null,
    })
    mockFindActiveAgentRunnerKeyByBearer.mockResolvedValue({
      userId: "human_1",
      machineId: "m_1",
      agentId: "bot_1",
      botUser: { isBot: true, deletedAt: null },
      binding: { machineId: "m_1", isActive: true },
    })
    mockGetUserInternal.mockResolvedValue({
      id: "u_peer",
      isBot: false,
      ownerUserId: null,
      deletedAt: null,
    })
    mockGetBotBinding.mockResolvedValue({ machineId: "m_1", isActive: true })
    mockListReadableMessageChannelsForUser.mockResolvedValue([])
    mockGetMessagesByIdsInChannels.mockResolvedValue([])
    mockListChannelMembershipsForUserInChannels.mockResolvedValue([])
    mockGetResourceProfiles.mockResolvedValue([
      {
        id: "human_1",
        name: "Alice",
        discriminator: "0001",
        avatar: null,
        avatarVersion: 0,
        statusEmoji: null,
        statusText: null,
      },
      {
        id: "u_peer",
        name: "Bob",
        discriminator: "0002",
        avatar: null,
        avatarVersion: 0,
        statusEmoji: null,
        statusText: null,
      },
    ])
    mockIsBlocked.mockResolvedValue(false)
  })

  it("serves accepted, blocked (denying bots before query), pending, and presence reads", async () => {
    mockListFriends.mockResolvedValueOnce([{ id: "f_1", friendUserId: "u_peer" }])
    const acceptedRes = await app.request(
      "https://alook.ai/api/community/friends/accepted",
      {
        headers: {
          Cookie: makeCookie(),
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
      },
      makeEnv(),
    )
    expect(acceptedRes.status).toBe(200)
    await expect(acceptedRes.json()).resolves.toMatchObject({
      contractVersion: BUSINESS_SCHEMA_VERSION,
      friends: [{ id: "f_1", userId: "u_peer", sub: "" }],
    })

    mockGetUserInternal.mockResolvedValueOnce({ id: "bot_1", isBot: true, deletedAt: null })
    const botBlocked = await app.request(
      "https://alook.ai/api/community/friends/blocked",
      { headers: { Authorization: "Bearer crk_bot" } },
      makeEnv(),
    )
    expect(botBlocked.status).toBe(403)
    expect(mockListBlocked).not.toHaveBeenCalled()

    mockListBlocked.mockResolvedValueOnce([{ id: "b_1", blockedUserId: "u_peer" }])
    const blockedRes = await app.request(
      "https://alook.ai/api/community/friends/blocked",
      {
        headers: {
          Cookie: makeCookie(),
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
      },
      makeEnv(),
    )
    expect(blockedRes.status).toBe(200)

    mockListPending.mockResolvedValueOnce([
      { id: "p_1", userId: "u_peer", kind: "incoming", needsOwnerApproval: null },
    ])
    const pendingRes = await app.request(
      "https://alook.ai/api/community/friends/pending",
      {
        headers: {
          Cookie: makeCookie(),
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
      },
      makeEnv(),
    )
    expect(pendingRes.status).toBe(200)

    mockGetFriendUserIds.mockResolvedValueOnce(["u_peer"])
    mockListDmPeerUserIds.mockResolvedValueOnce([])
    const presenceRes = await app.request(
      "https://alook.ai/api/community/friends/presence",
      {
        headers: {
          Cookie: makeCookie(),
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
      },
      makeEnv(),
    )
    expect(presenceRes.status).toBe(200)
    await expect(presenceRes.json()).resolves.toEqual({ online: ["u_peer"], offline: [] })
  })

  it("handles human and bot friend requests, remove/cancel, accept/reject guardrails, and owner decisions", async () => {
    mockClaimIdempotencyKey.mockResolvedValueOnce({ kind: "claimed" })
    mockSendRequest.mockResolvedValueOnce({
      kind: "pending",
      friendship: { id: "f_1", status: "pending" },
      broadcasts: [],
    })
    const reqRes = await app.request(
      "https://alook.ai/api/community/friends/request",
      {
        method: "POST",
        headers: {
          Cookie: makeCookie(),
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
          "Content-Type": "application/json",
          "Idempotency-Key": "fr-k1",
        },
        body: JSON.stringify({ userId: "u_peer" }),
      },
      makeEnv(),
    )
    expect(reqRes.status).toBe(201)
    expect(mockCompleteIdempotencyKey).toHaveBeenCalledOnce()

    mockGetUserInternal.mockResolvedValueOnce({
      id: "bot_sib",
      isBot: true,
      ownerUserId: "human_1",
      deletedAt: null,
    })
    mockGetUserByNameAndDiscriminator.mockResolvedValueOnce({
      id: "bot_sib",
      name: "Sibling",
      discriminator: "0003",
    })
    mockEnsureSiblingBotFriendship.mockResolvedValueOnce({
      blocked: false,
      friendshipId: "f_sib",
    })
    const botReq = await app.request(
      "https://alook.ai/api/community/friends/request",
      {
        method: "POST",
        headers: { Authorization: "Bearer crk_bot", "Content-Type": "application/json" },
        body: JSON.stringify({ username: "Sibling#0003" }),
      },
      makeEnv(),
    )
    expect(botReq.status).toBe(200)
    await expect(botReq.json()).resolves.toEqual({
      friendshipId: "f_sib",
      status: "accepted",
      hint: null,
    })

    mockGetFriendship.mockResolvedValueOnce({
      id: "f_gated",
      requesterId: "bot_other",
      addresseeId: "human_1",
      status: "pending",
      needsOwnerApproval: "owner_2",
    })
    const gatedAccept = await app.request(
      "https://alook.ai/api/community/friends/f_gated/accept",
      {
        method: "POST",
        headers: {
          Cookie: makeCookie(),
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
      },
      makeEnv(),
    )
    expect(gatedAccept.status).toBe(403)

    mockGetFriendship.mockResolvedValueOnce({
      id: "f_open",
      requesterId: "u_peer",
      addresseeId: "human_1",
      status: "pending",
      needsOwnerApproval: null,
    })
    mockAcceptRequest.mockResolvedValueOnce({
      ok: true,
      friendship: { id: "f_open", status: "accepted" },
      broadcasts: [],
    })
    const okAccept = await app.request(
      "https://alook.ai/api/community/friends/f_open/accept",
      {
        method: "POST",
        headers: {
          Cookie: makeCookie(),
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
      },
      makeEnv(),
    )
    expect(okAccept.status).toBe(200)

    mockGetFriendship.mockResolvedValueOnce({
      id: "f_rej",
      requesterId: "u_peer",
      addresseeId: "human_1",
      status: "pending",
      needsOwnerApproval: null,
    })
    mockRejectRequest.mockResolvedValueOnce({ row: { id: "f_rej" }, broadcasts: [] })
    const okReject = await app.request(
      "https://alook.ai/api/community/friends/f_rej/reject",
      {
        method: "POST",
        headers: {
          Cookie: makeCookie(),
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
      },
      makeEnv(),
    )
    expect(okReject.status).toBe(200)

    mockOwnerDecideOnRow.mockResolvedValueOnce({
      ok: true,
      friendship: { id: "f_gated", status: "pending" },
      broadcasts: [],
    })
    const ownerDecision = await app.request(
      "https://alook.ai/api/community/friends/f_gated/owner-decision",
      {
        method: "POST",
        headers: {
          Cookie: makeCookie(),
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ decision: "approve" }),
      },
      makeEnv(),
    )
    expect(ownerDecision.status).toBe(200)
    await expect(ownerDecision.json()).resolves.toEqual({
      status: "pending",
      friendshipId: "f_gated",
    })

    mockGetFriendship.mockResolvedValueOnce({
      id: "f_del",
      requesterId: "human_1",
      addresseeId: "u_peer",
      status: "accepted",
      needsOwnerApproval: null,
    })
    mockRemoveFriend.mockResolvedValueOnce(undefined)
    const delRes = await app.request(
      "https://alook.ai/api/community/friends/f_del",
      {
        method: "DELETE",
        headers: {
          Cookie: makeCookie(),
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
      },
      makeEnv(),
    )
    expect(delRes.status).toBe(204)
  })
})
