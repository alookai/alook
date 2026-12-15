import { createHmac } from "node:crypto"
import {
  BUSINESS_SCHEMA_VERSION,
  COMMUNITY_CONTRACT_HEADER,
  WORK_THREAD_HEADER,
} from "@alook/shared"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { ApiEnv } from "../../types"

const mockGetSessionWithUserByToken = vi.fn()
const mockFindActiveAgentRunnerKeyByBearer = vi.fn()
const mockFindActiveCredentialByBearer = vi.fn()
const mockGetWorkThreadByChannelId = vi.fn()
const mockGetUserInternal = vi.fn()
const mockGetUserPublic = vi.fn()
const mockGetUsersByIds = vi.fn()
const mockGetBotBinding = vi.fn()
const mockGetBotOwnedBy = vi.fn()
const mockGetBotWakeContext = vi.fn()
const mockGetBotPresenceStates = vi.fn()
const mockGetMember = vi.fn()
const mockListUnattendedPrivateChannels = vi.fn()
const mockListOwnedBotIdsInServer = vi.fn()
const mockSetAllowBotInPrivateWithoutOwner = vi.fn()
const mockGetServer = vi.fn()
const mockListServerChannels = vi.fn()
const mockListCategoriesByServer = vi.fn()
const mockSubmitServerSetupRequest = vi.fn()
const mockDecideServerSetupRequest = vi.fn()
const mockProjectServerSetupRequest = vi.fn()
const mockListMemberUserIds = vi.fn()

vi.mock("../../services/db", () => ({
  getDb: vi.fn(() => ({ kind: "read-db" })),
  getPrimaryDb: vi.fn(() => ({ kind: "primary-db" })),
}))

vi.mock("../../services/message-dispatcher", () => ({
  dispatchCommittedMessage: vi.fn(async () => undefined),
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
        findActiveCredentialByBearer: (...args: unknown[]) =>
          mockFindActiveCredentialByBearer(...args),
        getBotPresenceStates: (...args: unknown[]) => mockGetBotPresenceStates(...args),
      },
      communityWorkThread: {
        ...actual.queries.communityWorkThread,
        getWorkThreadByChannelId: (...args: unknown[]) => mockGetWorkThreadByChannelId(...args),
      },
      user: {
        ...actual.queries.user,
        getUserInternal: (...args: unknown[]) => mockGetUserInternal(...args),
        getUserPublic: (...args: unknown[]) => mockGetUserPublic(...args),
        getUsersByIds: (...args: unknown[]) => mockGetUsersByIds(...args),
      },
      communityBot: {
        ...actual.queries.communityBot,
        getBotBinding: (...args: unknown[]) => mockGetBotBinding(...args),
        getBotOwnedBy: (...args: unknown[]) => mockGetBotOwnedBy(...args),
        getBotWakeContext: (...args: unknown[]) => mockGetBotWakeContext(...args),
      },
      communityMember: {
        ...actual.queries.communityMember,
        getMember: (...args: unknown[]) => mockGetMember(...args),
        listMemberUserIds: (...args: unknown[]) => mockListMemberUserIds(...args),
        listUnattendedPrivateChannelsForOwnerBots: (...args: unknown[]) =>
          mockListUnattendedPrivateChannels(...args),
        listOwnedBotIdsInServer: (...args: unknown[]) => mockListOwnedBotIdsInServer(...args),
        setAllowBotInPrivateWithoutOwner: (...args: unknown[]) =>
          mockSetAllowBotInPrivateWithoutOwner(...args),
      },
      communityServer: {
        ...actual.queries.communityServer,
        getServer: (...args: unknown[]) => mockGetServer(...args),
      },
      communityChannel: {
        ...actual.queries.communityChannel,
        listServerChannels: (...args: unknown[]) => mockListServerChannels(...args),
      },
      communityCategory: {
        ...actual.queries.communityCategory,
        listCategoriesByServer: (...args: unknown[]) => mockListCategoriesByServer(...args),
      },
      communityServerSetup: {
        ...actual.queries.communityServerSetup,
        submitServerSetupRequest: (...args: unknown[]) => mockSubmitServerSetupRequest(...args),
        decideServerSetupRequest: (...args: unknown[]) => mockDecideServerSetupRequest(...args),
        projectServerSetupRequest: (...args: unknown[]) => mockProjectServerSetupRequest(...args),
      },
    },
  }
})

import { app } from "../../app"

const SECRET = "servers-ps-secret"

function makeCookie(token = "tok_ps"): string {
  const sig = createHmac("sha256", SECRET).update(token).digest("base64")
  return `__Secure-better-auth.session_token=${encodeURIComponent(`${token}.${sig}`)}`
}

function makeEnv(wsFetch = vi.fn(async () => Response.json({ sent: 1 }))): ApiEnv {
  return {
    DB: {} as D1Database,
    WS_DO_WORKER: { fetch: wsFetch } as unknown as Fetcher,
    BETTER_AUTH_SECRET: SECRET,
  } as ApiEnv
}

describe("community/servers preferences, onboard, and setup-requests routes", () => {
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
    mockGetUserInternal.mockResolvedValue({ id: "bot_1", isBot: true, deletedAt: null })
    mockGetBotBinding.mockResolvedValue({ machineId: "m_1", isActive: true })
    mockGetMember.mockResolvedValue({
      id: "mem_1",
      userId: "human_1",
      role: "owner",
      allowBotInPrivateWithoutOwner: 0,
    })
    mockListMemberUserIds.mockResolvedValue(["human_1"])
  })

  it("reads and updates server my-preferences", async () => {
    mockListUnattendedPrivateChannels.mockResolvedValueOnce([])
    mockListOwnedBotIdsInServer.mockResolvedValueOnce(["bot_1"])

    const getRes = await app.request(
      "https://alook.ai/api/community/servers/srv_1/my-preferences",
      {
        headers: {
          Cookie: makeCookie(),
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
      },
      makeEnv(),
    )
    expect(getRes.status).toBe(200)
    await expect(getRes.json()).resolves.toEqual({
      serverId: "srv_1",
      allowBotInPrivateWithoutOwner: false,
      unattendedPrivateChannels: [],
      memberOwnedBotIds: ["bot_1"],
    })

    mockSetAllowBotInPrivateWithoutOwner.mockResolvedValueOnce({
      allowBotInPrivateWithoutOwner: true,
      joinedChannels: [],
    })
    const patchRes = await app.request(
      "https://alook.ai/api/community/servers/srv_1/my-preferences",
      {
        method: "PATCH",
        headers: {
          Cookie: makeCookie(),
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ allowBotInPrivateWithoutOwner: true }),
      },
      makeEnv(),
    )
    expect(patchRes.status).toBe(200)
    await expect(patchRes.json()).resolves.toEqual({
      serverId: "srv_1",
      allowBotInPrivateWithoutOwner: true,
      joinedChannels: [],
    })
  })

  it("wakes an onboarding bot and reports 409 when its machine is offline", async () => {
    mockGetServer.mockResolvedValue({ id: "srv_1", name: "studio", discriminator: "0042" })
    mockGetBotOwnedBy.mockResolvedValue({
      id: "bot_1",
      name: "Helper",
      discriminator: "0001",
      image: null,
      avatarVersion: 0,
    })
    mockGetBotWakeContext.mockResolvedValue({
      state: "ready",
      machineId: "m_1",
      runtime: "claude",
      modelName: "claude-sonnet-4-6",
      reasoningEffort: null,
      runtimeConfigRevision: 1,
      name: "Helper",
      discriminator: "0001",
    })
    mockListServerChannels.mockResolvedValue([
      { id: "ch_all", name: "all", type: "text", categoryId: null },
      { id: "ch_tasks", name: "tasks", type: "forum", categoryId: null },
    ])
    mockGetBotPresenceStates.mockResolvedValue({ onlineBotUserIds: new Set(["bot_1"]) })

    const payload = {
      leadBotId: "bot_1",
      bots: [{ id: "bot_1", wakePrompt: "Welcome to the team" }],
      action: { type: "wake", botId: "bot_1" },
    }
    const onlineRes = await app.request(
      "https://alook.ai/api/community/servers/srv_1/onboard",
      {
        method: "POST",
        headers: {
          Cookie: makeCookie(),
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
          "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
      },
      makeEnv(vi.fn(async () => Response.json({ sent: 1 }))),
    )
    expect(onlineRes.status).toBe(200)
    await expect(onlineRes.json()).resolves.toEqual({ onboarded: 1, finalized: false })

    const offlineRes = await app.request(
      "https://alook.ai/api/community/servers/srv_1/onboard",
      {
        method: "POST",
        headers: {
          Cookie: makeCookie(),
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
          "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
      },
      makeEnv(vi.fn(async () => Response.json({ sent: 0 }))),
    )
    expect(offlineRes.status).toBe(409)
  })

  it("handles bot server setup-requests submission and human owner approval decision", async () => {
    const humanDenied = await app.request(
      "https://alook.ai/api/community/servers/setup-requests",
      {
        method: "POST",
        headers: {
          Cookie: makeCookie(),
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
          "Content-Type": "application/json",
        },
        body: JSON.stringify({}),
      },
      makeEnv(),
    )
    expect(humanDenied.status).toBe(403)

    mockSubmitServerSetupRequest.mockResolvedValueOnce({
      isNew: true,
      row: {
        id: "req_1",
        status: "pending",
        messageId: "msg_card_1",
        spec: {
          name: "ops",
          categories: [{ name: "Core", channels: [{ name: "general", type: "text" }] }],
          members: [{ handle: "Helper#0001" }],
        },
      },
    })
    mockGetUserPublic.mockResolvedValueOnce({ id: "human_1", name: "Alice", discriminator: "0001" })

    const submitRes = await app.request(
      "https://alook.ai/api/community/servers/setup-requests",
      {
        method: "POST",
        headers: { Authorization: "Bearer crk_bot", "Content-Type": "application/json" },
        body: JSON.stringify({
          requestId: "req_1",
          name: "ops",
          reason: "Create a workspace for ops automation",
          categories: [{ name: "Core", channels: [{ name: "general", type: "text" }] }],
          bots: [],
        }),
      },
      makeEnv(),
    )
    expect(submitRes.status).toBe(201)
    await expect(submitRes.json()).resolves.toMatchObject({
      kind: "server_setup_request",
      requestId: "req_1",
      dmRef: "/.dm/Alice#0001",
    })

    const botDecideDenied = await app.request(
      "https://alook.ai/api/community/servers/setup-requests/req_1",
      {
        method: "PATCH",
        headers: { Authorization: "Bearer crk_bot", "Content-Type": "application/json" },
        body: JSON.stringify({ decision: "approve" }),
      },
      makeEnv(),
    )
    expect(botDecideDenied.status).toBe(403)
    await expect(botDecideDenied.json()).resolves.toEqual({
      error: "Only the human owner can decide",
    })

    const botMalformedDenied = await app.request(
      "https://alook.ai/api/community/servers/setup-requests/req_1",
      {
        method: "PATCH",
        headers: { Authorization: "Bearer crk_bot", "Content-Type": "application/json" },
        body: "{not-json",
      },
      makeEnv(),
    )
    expect(botMalformedDenied.status).toBe(403)
    await expect(botMalformedDenied.json()).resolves.toEqual({
      error: "Only the human owner can decide",
    })

    const botEmptyBodyDenied = await app.request(
      "https://alook.ai/api/community/servers/setup-requests/req_1",
      {
        method: "PATCH",
        headers: { Authorization: "Bearer crk_bot", "Content-Type": "application/json" },
        body: JSON.stringify({}),
      },
      makeEnv(),
    )
    expect(botEmptyBodyDenied.status).toBe(403)
    await expect(botEmptyBodyDenied.json()).resolves.toEqual({
      error: "Only the human owner can decide",
    })

    mockDecideServerSetupRequest.mockResolvedValueOnce({
      changed: true,
      row: {
        id: "req_1",
        status: "approved",
        channelId: "dm_1",
        messageId: "msg_card_1",
        requesterId: "bot_1",
        result: {
          id: "srv_created",
          handle: "ops#0042",
          channels: [{ ref: "/ops#0042/general", type: "text", visibility: "public" }],
        },
      },
      joinedMembers: [],
    })
    mockProjectServerSetupRequest.mockReturnValueOnce({ id: "req_1", status: "approved" })
    mockGetBotWakeContext.mockResolvedValueOnce({ state: "offline" })

    const approveRes = await app.request(
      "https://alook.ai/api/community/servers/setup-requests/req_1",
      {
        method: "PATCH",
        headers: {
          Cookie: makeCookie(),
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ decision: "approve" }),
      },
      makeEnv(),
    )
    expect(approveRes.status).toBe(200)
    await expect(approveRes.json()).resolves.toEqual({
      serverSetup: { id: "req_1", status: "approved" },
    })
  })

  it("allows work-thread machine actors on POST /setup-requests and fails closed on GET /servers", async () => {
    mockFindActiveCredentialByBearer.mockResolvedValue({
      userId: "human_1",
      machineId: "mach_1",
    })
    mockGetWorkThreadByChannelId.mockResolvedValue({
      channelId: "wt_srv_1",
      ownerUserId: "human_1",
      machineId: "mach_1",
    })
    mockSubmitServerSetupRequest.mockResolvedValueOnce({
      isNew: true,
      row: {
        id: "req_wt_1",
        status: "pending",
        messageId: "msg_wt_card_1",
        spec: {
          name: "Ops Space",
          categories: [{ name: "Core", channels: [{ name: "general", type: "text" }] }],
          members: [],
        },
      },
    })

    const setupRes = await app.request(
      "https://alook.ai/api/community/servers/setup-requests",
      {
        method: "POST",
        headers: {
          Authorization: "Bearer cmk_valid",
          [WORK_THREAD_HEADER]: "wt_srv_1",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          requestId: "req_wt_1",
          reason: "Create an ops workspace",
          name: "Ops Space",
          categories: [{ name: "Core", channels: [{ name: "general", type: "text" }] }],
          bots: [],
        }),
      },
      makeEnv(),
    )
    expect(setupRes.status).toBe(201)
    expect(mockSubmitServerSetupRequest).toHaveBeenCalledWith(
      expect.anything(),
      "human_1",
      "human_1",
      expect.objectContaining({ name: "Ops Space" }),
      { targetChannelId: "wt_srv_1" },
    )
    expect(mockGetUserPublic).not.toHaveBeenCalled()
    await expect(setupRes.json()).resolves.toEqual({
      kind: "server_setup_request",
      requestId: "req_wt_1",
      status: "pending",
      serverName: "Ops Space",
      channelCount: 1,
      memberCount: 0,
      cardMessageId: "msg_wt_card_1",
      dmRef: null,
      hint: "Your owner must approve this request in the work thread before the server is created.",
    })

    const serversWriteBlocked = await app.request(
      "https://alook.ai/api/community/servers",
      {
        method: "POST",
        headers: {
          Authorization: "Bearer cmk_invalid_probe",
          Cookie: makeCookie(),
          "Content-Type": "application/json",
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
        body: JSON.stringify({ name: "Unauthorized" }),
      },
      makeEnv(),
    )
    expect(serversWriteBlocked.status).toBe(403)
    expect(mockGetSessionWithUserByToken).not.toHaveBeenCalled()
  })
})
