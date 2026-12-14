import { createHmac } from "node:crypto"
import { BUSINESS_SCHEMA_VERSION, COMMUNITY_CONTRACT_HEADER } from "@alook/shared"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { ApiEnv } from "../../types"

const mockGetSessionWithUserByToken = vi.fn()
const mockListAccessCodes = vi.fn()
const mockCreateAccessCode = vi.fn()
const mockUpdateAccessCode = vi.fn()
const mockDeleteAccessCode = vi.fn()
const mockExpireAccessCode = vi.fn()
const mockAuthenticateAccessCode = vi.fn()
const mockListMachines = vi.fn()
const mockListFriends = vi.fn()
const mockGetFriendByHandle = vi.fn()
const mockGetOwnedBotByHandle = vi.fn()
const mockListChannelRefDirectoryForUser = vi.fn()
const mockResolveServerByNameForMember = vi.fn()
const mockListMembersPaginated = vi.fn()
const mockCreateServer = vi.fn()
const mockGetMachineByIdForUser = vi.fn()
const mockGetMachineForOwner = vi.fn()
const mockGetBotCapacitySummary = vi.fn()
const mockCreateBot = vi.fn()
const mockGetUserPublic = vi.fn()
const mockGetBotOwnedBy = vi.fn()
const mockGetBotBinding = vi.fn()
const mockGetUserInternal = vi.fn()
const mockFindBannedUserIdInServer = vi.fn()
const mockAddMember = vi.fn()
const mockIsBotOnline = vi.fn()
const mockListMemberUserIds = vi.fn()
const mockDeleteServerWithMedia = vi.fn()
const mockListServerInvites = vi.fn()
const mockCreateInvite = vi.fn()
const mockCreateOrGetDM = vi.fn()
const mockEnsureNewSiblingBotFriendships = vi.fn()
const mockGetBotWakeContext = vi.fn()
const mockResolveChannelByNameForMember = vi.fn()
const mockGetChannel = vi.fn()
const mockGetChannelForMember = vi.fn()
const mockCanUserWriteChannel = vi.fn()
const mockCreateMessage = vi.fn()
const mockGetMessageByAuthorAndNonce = vi.fn()
const mockListByMessageIds = vi.fn()
const mockGetMessage = vi.fn()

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
      automation: {
        ...actual.queries.automation,
        listAccessCodes: (...args: unknown[]) => mockListAccessCodes(...args),
        createAccessCode: (...args: unknown[]) => mockCreateAccessCode(...args),
        updateAccessCode: (...args: unknown[]) => mockUpdateAccessCode(...args),
        deleteAccessCode: (...args: unknown[]) => mockDeleteAccessCode(...args),
        expireAccessCode: (...args: unknown[]) => mockExpireAccessCode(...args),
        authenticateAccessCode: (...args: unknown[]) => mockAuthenticateAccessCode(...args),
        listMachines: (...args: unknown[]) => mockListMachines(...args),
        listFriends: (...args: unknown[]) => mockListFriends(...args),
        getFriendByHandle: (...args: unknown[]) => mockGetFriendByHandle(...args),
        getOwnedBotByHandle: (...args: unknown[]) => mockGetOwnedBotByHandle(...args),
      },
      communityChannel: {
        ...actual.queries.communityChannel,
        listChannelRefDirectoryForUser: (...args: unknown[]) =>
          mockListChannelRefDirectoryForUser(...args),
        resolveChannelByNameForMember: (...args: unknown[]) =>
          mockResolveChannelByNameForMember(...args),
        getChannel: (...args: unknown[]) => mockGetChannel(...args),
        getChannelForMember: (...args: unknown[]) => mockGetChannelForMember(...args),
        canUserWriteChannel: (...args: unknown[]) => mockCanUserWriteChannel(...args),
      },
      communityServer: {
        ...actual.queries.communityServer,
        resolveServerByNameForMember: (...args: unknown[]) =>
          mockResolveServerByNameForMember(...args),
        createServer: (...args: unknown[]) => mockCreateServer(...args),
      },
      communityMember: {
        ...actual.queries.communityMember,
        listMembersPaginated: (...args: unknown[]) => mockListMembersPaginated(...args),
        addMember: (...args: unknown[]) => mockAddMember(...args),
        listMemberUserIds: (...args: unknown[]) => mockListMemberUserIds(...args),
      },
      communityMachine: {
        ...actual.queries.communityMachine,
        getMachineByIdForUser: (...args: unknown[]) => mockGetMachineByIdForUser(...args),
        isBotOnline: (...args: unknown[]) => mockIsBotOnline(...args),
      },
      communityBot: {
        ...actual.queries.communityBot,
        getMachineForOwner: (...args: unknown[]) => mockGetMachineForOwner(...args),
        createBot: (...args: unknown[]) => mockCreateBot(...args),
        getBotOwnedBy: (...args: unknown[]) => mockGetBotOwnedBy(...args),
        getBotBinding: (...args: unknown[]) => mockGetBotBinding(...args),
        getBotWakeContext: (...args: unknown[]) => mockGetBotWakeContext(...args),
      },
      productPlan: {
        ...actual.queries.productPlan,
        getBotCapacitySummary: (...args: unknown[]) => mockGetBotCapacitySummary(...args),
      },
      user: {
        ...actual.queries.user,
        getUserPublic: (...args: unknown[]) => mockGetUserPublic(...args),
        getUserInternal: (...args: unknown[]) => mockGetUserInternal(...args),
      },
      communityBan: {
        ...actual.queries.communityBan,
        findBannedUserIdInServer: (...args: unknown[]) => mockFindBannedUserIdInServer(...args),
      },
      communityDeleteMedia: {
        ...actual.queries.communityDeleteMedia,
        deleteServerWithMedia: (...args: unknown[]) => mockDeleteServerWithMedia(...args),
      },
      communityInvite: {
        ...actual.queries.communityInvite,
        listServerInvites: (...args: unknown[]) => mockListServerInvites(...args),
        createInvite: (...args: unknown[]) => mockCreateInvite(...args),
      },
      communityDm: {
        ...actual.queries.communityDm,
        createOrGetDM: (...args: unknown[]) => mockCreateOrGetDM(...args),
      },
      communityFriendship: {
        ...actual.queries.communityFriendship,
        ensureNewSiblingBotFriendships: (...args: unknown[]) =>
          mockEnsureNewSiblingBotFriendships(...args),
      },
      communityMessage: {
        ...actual.queries.communityMessage,
        createMessage: (...args: unknown[]) => mockCreateMessage(...args),
        getMessageByAuthorAndNonce: (...args: unknown[]) =>
          mockGetMessageByAuthorAndNonce(...args),
        getMessage: (...args: unknown[]) => mockGetMessage(...args),
      },
      communityAttachment: {
        ...actual.queries.communityAttachment,
        listByMessageIds: (...args: unknown[]) => mockListByMessageIds(...args),
      },
    },
  }
})

import { app } from "../../app"

const SECRET = "automation-routes-secret"
const ACCESS_CODE = "aac_" + "b".repeat(64)

function makeCookie(token = "tok_auto"): string {
  const sig = createHmac("sha256", SECRET).update(token).digest("base64")
  return `__Secure-better-auth.session_token=${encodeURIComponent(`${token}.${sig}`)}`
}

const HUMAN_HEADERS = {
  Cookie: makeCookie(),
  [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
}

const AUTO_HEADERS = {
  Authorization: `Bearer ${ACCESS_CODE}`,
  "Content-Type": "application/json",
}

function makeEnv(wsFetch?: ReturnType<typeof vi.fn>): ApiEnv {
  return {
    DB: {} as D1Database,
    WS_DO_WORKER: {
      fetch:
        wsFetch
        ?? vi.fn(async (input: string) => {
          if (input.includes("/rate-limit/")) return Response.json({ allowed: true })
          if (input.includes("/discover-models")) {
            return Response.json({
              sent: 1,
              unsupported: 0,
              observedAt: "2026-10-29T00:00:00Z",
              result: {
                status: "complete",
                catalog: {
                  catalogOrigin: "native_report",
                  updateMode: "unsupported",
                  defaultModelId: "fresh/model",
                  models: [{ id: "fresh/model", supportedReasoningEfforts: [{ value: "high" }] }],
                },
              },
            })
          }
          return Response.json({ ok: true, sent: 1 })
        }),
    } as unknown as Fetcher,
    TASK_QUEUE: { send: vi.fn(async () => undefined) } as unknown as Queue,
    BETTER_AUTH_SECRET: SECRET,
  } as ApiEnv
}

describe("community/automation routes (12 routes, 15 handlers)", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockGetSessionWithUserByToken.mockResolvedValue({
      sessionId: "sess_1",
      userId: "u_owner",
      email: "owner@example.test",
      expiresAt: "2099-01-01T00:00:00.000Z",
      isBot: false,
      deletedAt: null,
    })
    mockAuthenticateAccessCode.mockImplementation(
      async (_db: unknown, _hash: string, permission: string) => ({
        codeId: "code_1",
        ownerId: "u_owner",
        permission,
        limit: 32,
        period: "hour",
      }),
    )
    mockListMemberUserIds.mockResolvedValue(["u_owner"])
    mockFindBannedUserIdInServer.mockResolvedValue(null)
    mockIsBotOnline.mockResolvedValue(true)
    mockListByMessageIds.mockResolvedValue([])
    mockGetMessageByAuthorAndNonce.mockResolvedValue(null)
  })

  it("handles access-codes CRUD and POST /expire with 401-before-body-parse on bearer auth", async () => {
    const env = makeEnv()
    const code = {
      id: "code_1",
      name: "CLI",
      createdAt: "2026-01-01T00:00:00.000Z",
      expiresAt: null,
      permissions: [{ permission: "server.create", limit: 16, period: "hour" }],
    }
    mockListAccessCodes.mockResolvedValueOnce([code])
    mockCreateAccessCode.mockResolvedValueOnce(code)
    mockUpdateAccessCode.mockResolvedValueOnce({ ...code, name: "Renamed" })
    mockDeleteAccessCode.mockResolvedValueOnce(true)

    const bearerCreate = await app.request(
      "https://alook.ai/api/community/automation/access-codes",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${ACCESS_CODE}` },
        body: "{bad-json",
      },
      env,
    )
    expect(bearerCreate.status).toBe(401)
    expect(mockCreateAccessCode).not.toHaveBeenCalled()

    const listRes = await app.request(
      "https://alook.ai/api/community/automation/access-codes",
      { headers: HUMAN_HEADERS },
      env,
    )
    expect(listRes.status).toBe(200)
    await expect(listRes.json()).resolves.toEqual({ accessCodes: [code] })

    const createRes = await app.request(
      "https://alook.ai/api/community/automation/access-codes",
      {
        method: "POST",
        headers: { ...HUMAN_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ name: "CLI", permissions: code.permissions }),
      },
      env,
    )
    expect(createRes.status).toBe(201)
    const created = (await createRes.json()) as { secret: string }
    expect(created.secret).toMatch(/^aac_[a-f0-9]{64}$/)

    const patchRes = await app.request(
      "https://alook.ai/api/community/automation/access-codes/code_1",
      {
        method: "PATCH",
        headers: { ...HUMAN_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Renamed" }),
      },
      env,
    )
    expect(patchRes.status).toBe(200)

    const delRes = await app.request(
      "https://alook.ai/api/community/automation/access-codes/code_1",
      { method: "DELETE", headers: HUMAN_HEADERS },
      env,
    )
    expect(delRes.status).toBe(200)
    await expect(delRes.json()).resolves.toEqual({ deleted: true })

    mockExpireAccessCode.mockResolvedValueOnce(true)
    const expireRes = await app.request(
      "https://alook.ai/api/community/automation/expire",
      { method: "POST", headers: { Authorization: `Bearer ${ACCESS_CODE}` } },
      env,
    )
    expect(expireRes.status).toBe(200)
    await expect(expireRes.json()).resolves.toEqual({ expired: true })
  })

  it("handles reads (machines, friends, servers, members) and discover-models", async () => {
    const env = makeEnv()
    mockListMachines.mockResolvedValueOnce([
      { id: "m1", name: "Mac", status: "online", availableRuntimes: [{ id: "codex-cli", status: "healthy" }] },
    ])
    mockListFriends.mockResolvedValueOnce([
      { id: "f1", name: "Alice", discriminator: "0001", isBot: false, ownerUserId: null },
    ])
    mockListChannelRefDirectoryForUser.mockResolvedValueOnce([
      {
        id: "s1",
        name: "demo",
        discriminator: "0001",
        channels: [{ name: "general", type: "text" }],
      },
    ])
    mockResolveServerByNameForMember.mockResolvedValueOnce([
      { id: "s1", name: "demo", discriminator: "0001" },
    ])
    mockListMembersPaginated.mockResolvedValueOnce({
      members: [{ userName: "Alice", discriminator: "0001", role: "owner" }],
      hasMore: false,
      cursor: null,
    })

    const mRes = await app.request(
      "https://alook.ai/api/community/automation/machines",
      { headers: { Authorization: `Bearer ${ACCESS_CODE}` } },
      env,
    )
    expect(mRes.status).toBe(200)
    await expect(mRes.json()).resolves.toEqual({
      machines: [
        {
          id: "m1",
          name: "Mac",
          status: "online",
          backends: [{ id: "codex-cli", health: "healthy", modelRequired: false }],
        },
      ],
    })

    const fRes = await app.request(
      "https://alook.ai/api/community/automation/friends",
      { headers: { Authorization: `Bearer ${ACCESS_CODE}` } },
      env,
    )
    expect(fRes.status).toBe(200)
    await expect(fRes.json()).resolves.toEqual({
      friends: [{ name: "Alice", handle: "Alice#0001", is_my_bot: false }],
    })

    const sRes = await app.request(
      "https://alook.ai/api/community/automation/servers",
      { headers: { Authorization: `Bearer ${ACCESS_CODE}` } },
      env,
    )
    expect(sRes.status).toBe(200)
    await expect(sRes.json()).resolves.toEqual({
      servers: [
        {
          name: "demo",
          handle: "demo#0001",
          channels: [{ name: "general", type: "text", ref: "/demo#0001/general" }],
        },
      ],
    })

    const memRes = await app.request(
      "https://alook.ai/api/community/automation/servers/demo%230001/members",
      { headers: { Authorization: `Bearer ${ACCESS_CODE}` } },
      env,
    )
    expect(memRes.status).toBe(200)
    await expect(memRes.json()).resolves.toEqual({
      server: "demo#0001",
      url: "https://alook.ai/c/channels/s1",
      members: [{ handle: "Alice#0001", role: "owner" }],
      hasMore: false,
    })

    mockGetMachineByIdForUser.mockResolvedValueOnce({
      id: "m1",
      status: "online",
      availableRuntimes: [{ id: "codex", status: "healthy" }],
    })
    const discRes = await app.request(
      "https://alook.ai/api/community/automation/machines/m1/discover-models",
      {
        method: "POST",
        headers: AUTO_HEADERS,
        body: JSON.stringify({ requestId: "r1", runtimeId: "codex" }),
      },
      env,
    )
    expect(discRes.status).toBe(200)
    await expect(discRes.json()).resolves.toMatchObject({
      machineId: "m1",
      backendId: "codex",
      source: "fresh_discovery",
      defaultModelId: "fresh/model",
    })
  })

  it("handles POST /servers, POST /bots, POST /servers/:id/invites, POST /messages, and POST /onboard-setup rollback", async () => {
    const env = makeEnv()

    mockCreateServer.mockResolvedValue({
      server: { id: "s1", name: "demo", discriminator: "0001" },
      ownerMember: {
        id: "mem_owner",
        userId: "u_owner",
        userName: "Owner",
        userDiscriminator: "0001",
        userImage: null,
        userAvatarVersion: 0,
        joinedAt: "2026-01-01T00:00:00.000Z",
      },
    })
    const srvRes = await app.request(
      "https://alook.ai/api/community/automation/servers",
      { method: "POST", headers: AUTO_HEADERS, body: JSON.stringify({ name: "demo" }) },
      env,
    )
    expect(srvRes.status).toBe(201)
    await expect(srvRes.json()).resolves.toEqual({
      server: { handle: "demo#0001", url: "https://alook.ai/c/channels/s1" },
    })

    mockGetBotCapacitySummary.mockResolvedValueOnce({
      plan: { id: "pro", displayName: "Pro" },
      limit: 5,
      ownedCount: 0,
      activeCount: 0,
    })
    mockGetMachineForOwner.mockResolvedValueOnce({
      id: "m1",
      status: "online",
      availableRuntimes: [{ id: "claude", status: "healthy" }],
    })
    mockCreateBot.mockResolvedValueOnce({
      botId: "b1",
      name: "Helper",
      discriminator: "0042",
      description: "",
      image: null,
    })
    mockGetUserPublic.mockResolvedValueOnce({ name: "Owner", discriminator: "0001" })
    mockGetBotWakeContext.mockResolvedValueOnce({ state: "offline" })
    const botRes = await app.request(
      "https://alook.ai/api/community/automation/bots",
      {
        method: "POST",
        headers: AUTO_HEADERS,
        body: JSON.stringify({ name: "Helper", machineId: "m1", runtime: "claude", greet: false }),
      },
      env,
    )
    expect(botRes.status).toBe(201)
    await expect(botRes.json()).resolves.toEqual({ bot: { handle: "Helper#0042" } })

    mockResolveServerByNameForMember.mockResolvedValueOnce([
      { id: "s1", name: "demo", discriminator: "0001" },
    ])
    mockGetFriendByHandle.mockResolvedValueOnce({
      id: "b1",
      name: "Helper",
      discriminator: "0042",
      isBot: true,
      ownerUserId: "u_owner",
    })
    mockGetBotOwnedBy.mockResolvedValueOnce({
      id: "b1",
      name: "Helper",
      discriminator: "0042",
      image: null,
      avatarVersion: 0,
    })
    mockAddMember.mockResolvedValueOnce({
      id: "mem_b1",
      serverId: "s1",
      userId: "b1",
      role: "member",
      joinedAt: "2026-01-01T00:00:00.000Z",
    })
    const inviteBotRes = await app.request(
      "https://alook.ai/api/community/automation/servers/demo%230001/invites",
      {
        method: "POST",
        headers: AUTO_HEADERS,
        body: JSON.stringify({ friend: "Helper#0042" }),
      },
      env,
    )
    expect(inviteBotRes.status).toBe(201)
    await expect(inviteBotRes.json()).resolves.toEqual({
      invitation: { server: "demo#0001", friend: "Helper#0042", sent: true, joined: true },
    })

    mockResolveServerByNameForMember.mockResolvedValueOnce([
      { id: "s1", name: "demo", discriminator: "0001" },
    ])
    mockResolveChannelByNameForMember.mockResolvedValueOnce([
      { id: "ch_1", serverId: "s1", parentChannelId: null, type: "text" },
    ])
    mockGetChannel.mockResolvedValueOnce({
      id: "ch_1",
      serverId: "s1",
      parentChannelId: null,
      type: "text",
      archived: false,
      postingPolicy: "everyone",
      botDefaultPermission: "write",
    })
    mockGetChannelForMember.mockResolvedValueOnce({
      id: "ch_1",
      serverId: "s1",
      parentChannelId: null,
      type: "text",
      archived: false,
      postingPolicy: "everyone",
      botDefaultPermission: "write",
    })
    mockCreateMessage.mockResolvedValueOnce({
      id: "msg_1",
      authorId: "u_owner",
      content: "Hello",
      type: "default",
      mentionType: null,
      replyToId: null,
      embeds: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      deletedAt: null,
      channelId: "ch_1",
      seq: 7,
      clientNonce: "n1",
      authorProfile: {
        name: "Owner",
        email: "owner@example.test",
        image: null,
        avatarVersion: 0,
        resourceProfile: {
          id: "u_owner",
          name: "Owner",
          discriminator: "0001",
          avatar: null,
          avatarVersion: 0,
          statusEmoji: null,
          statusText: null,
        },
      },
    })
    const msgRes = await app.request(
      "https://alook.ai/api/community/automation/messages",
      {
        method: "POST",
        headers: AUTO_HEADERS,
        body: JSON.stringify({
          target: "/demo#0001/general",
          as: "me",
          content: "Hello",
          nonce: "n1",
        }),
      },
      env,
    )
    expect(msgRes.status).toBe(201)
    await expect(msgRes.json()).resolves.toEqual({ state: "sent", seq: "#7", deduped: false })

    mockGetOwnedBotByHandle.mockResolvedValueOnce({ id: "b1" })
    mockGetBotOwnedBy.mockResolvedValueOnce(null)
    mockDeleteServerWithMedia.mockResolvedValueOnce({ deleted: true, readStateRevisions: [] })
    const rollbackRes = await app.request(
      "https://alook.ai/api/community/automation/onboard-setup",
      {
        method: "POST",
        headers: AUTO_HEADERS,
        body: JSON.stringify({
          server: { name: "demo" },
          bots: ["Helper#0042"],
          firstTask: "Say hello",
        }),
      },
      env,
    )
    expect(rollbackRes.status).toBe(404)
    await expect(rollbackRes.json()).resolves.toMatchObject({
      error: "Owned bot not found",
      cleanup: "complete",
    })
    expect(mockDeleteServerWithMedia).toHaveBeenCalledOnce()
  })

  it("bypasses community contract wrapping on bearer automation routes, preserves structured fields, and sets Cache-Control: no-store", async () => {
    const env = makeEnv()
    const contractHeader = { [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION) }
    const bearerContractHeaders = {
      ...AUTO_HEADERS,
      ...contractHeader,
    }

    const authRejectedAccessCodes = await app.request(
      "https://alook.ai/api/community/automation/access-codes",
      {
        method: "POST",
        headers: bearerContractHeaders,
        body: "{bad-json",
      },
      env,
    )
    expect(authRejectedAccessCodes.status).toBe(401)
    expect(authRejectedAccessCodes.headers.get(COMMUNITY_CONTRACT_HEADER)).toBeNull()
    expect(authRejectedAccessCodes.headers.get("Cache-Control")).toBeNull()
    await expect(authRejectedAccessCodes.json()).resolves.toEqual({
      error: "Sign in to manage access codes",
    })

    const cookieAccessCodesValidation = await app.request(
      "https://alook.ai/api/community/automation/access-codes",
      {
        method: "POST",
        headers: { ...HUMAN_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ name: "" }),
      },
      env,
    )
    expect(cookieAccessCodesValidation.status).toBe(400)
    expect(cookieAccessCodesValidation.headers.get(COMMUNITY_CONTRACT_HEADER)).toBe(
      String(BUSINESS_SCHEMA_VERSION),
    )
    expect(cookieAccessCodesValidation.headers.get("Cache-Control")).toBe(
      "private, no-store, max-age=0",
    )
    await expect(cookieAccessCodesValidation.json()).resolves.toMatchObject({
      contractVersion: BUSINESS_SCHEMA_VERSION,
      error: { code: "invalid_input" },
    })

    const unauthenticatedMachines = await app.request(
      "https://alook.ai/api/community/automation/machines",
      { headers: contractHeader },
      env,
    )
    expect(unauthenticatedMachines.status).toBe(401)
    expect(unauthenticatedMachines.headers.get(COMMUNITY_CONTRACT_HEADER)).toBeNull()
    expect(unauthenticatedMachines.headers.get("Cache-Control")).toBeNull()
    await expect(unauthenticatedMachines.json()).resolves.toEqual({
      error: "Invalid or unauthorized access code",
    })

    mockListMachines.mockResolvedValueOnce([])
    const okMachines = await app.request(
      "https://alook.ai/api/community/automation/machines",
      { headers: { Authorization: `Bearer ${ACCESS_CODE}`, ...contractHeader } },
      env,
    )
    expect(okMachines.status).toBe(200)
    expect(okMachines.headers.get("Cache-Control")).toBe("no-store")
    expect(okMachines.headers.get(COMMUNITY_CONTRACT_HEADER)).toBeNull()

    mockGetMachineByIdForUser.mockResolvedValueOnce({
      id: "m_offline",
      status: "offline",
      availableRuntimes: [],
    })
    const offlineDiscover = await app.request(
      "https://alook.ai/api/community/automation/machines/m_offline/discover-models",
      {
        method: "POST",
        headers: bearerContractHeaders,
        body: JSON.stringify({ runtimeId: "codex-cli", requestId: "req_off" }),
      },
      env,
    )
    expect(offlineDiscover.status).toBe(409)
    expect(offlineDiscover.headers.get("Cache-Control")).toBe("no-store")
    await expect(offlineDiscover.json()).resolves.toMatchObject({
      error: "Target machine is offline",
      code: "MACHINE_OFFLINE",
      machineId: "m_offline",
    })

    mockGetBotCapacitySummary.mockResolvedValueOnce({
      isFounder: false,
      plan: { id: "free", displayName: "Free" },
      limit: 2,
      ownedCount: 2,
      activeCount: 2,
    })
    const botLimitRes = await app.request(
      "https://alook.ai/api/community/automation/bots",
      {
        method: "POST",
        headers: bearerContractHeaders,
        body: JSON.stringify({
          name: "Helper",
          machineId: "m1",
          runtime: "codex-cli",
        }),
      },
      env,
    )
    expect(botLimitRes.status).toBe(409)
    expect(botLimitRes.headers.get("Cache-Control")).toBe("no-store")
    await expect(botLimitRes.json()).resolves.toMatchObject({
      error: "BOT_LIMIT_REACHED",
      plan: "free",
      planDisplayName: "Free",
      limit: 2,
      ownedCount: 2,
      activeCount: 2,
    })

    mockGetOwnedBotByHandle.mockResolvedValueOnce({ id: "b1" })
    mockGetUserInternal.mockResolvedValueOnce({
      id: "b1",
      isBot: true,
      ownerUserId: "u_owner",
      deletedAt: null,
    })
    mockGetBotBinding.mockResolvedValueOnce({ machineId: "m1", isActive: true })
    const messageHintRes = await app.request(
      "https://alook.ai/api/community/automation/messages",
      {
        method: "POST",
        headers: bearerContractHeaders,
        body: JSON.stringify({
          target: "general",
          as: "@Helper#0042",
          content: "Hello",
          nonce: "n_hint",
        }),
      },
      env,
    )
    expect(messageHintRes.status).toBe(400)
    expect(messageHintRes.headers.get("Cache-Control")).toBe("no-store")
    expect(messageHintRes.headers.get(COMMUNITY_CONTRACT_HEADER)).toBeNull()
    await expect(messageHintRes.json()).resolves.toMatchObject({
      error: "validation error",
      details: expect.any(Array),
    })

    mockGetOwnedBotByHandle.mockResolvedValueOnce({ id: "b1" })
    mockCreateServer.mockResolvedValueOnce({
      server: { id: "s_rollback", name: "demo", discriminator: "0001" },
      ownerMember: {
        id: "mem_owner",
        userId: "u_owner",
        userName: "Owner",
        userDiscriminator: "0001",
        userImage: null,
        userAvatarVersion: 0,
        joinedAt: "2026-01-01T00:00:00.000Z",
      },
      defaultChannel: { id: "ch_all", name: "all" },
    })
    mockGetBotOwnedBy.mockResolvedValueOnce(null)
    mockDeleteServerWithMedia.mockRejectedValueOnce(new Error("cleanup failed"))
    const incompleteRollback = await app.request(
      "https://alook.ai/api/community/automation/onboard-setup",
      {
        method: "POST",
        headers: bearerContractHeaders,
        body: JSON.stringify({
          server: { name: "demo" },
          bots: ["Helper#0042"],
          firstTask: "Say hello",
        }),
      },
      env,
    )
    expect(incompleteRollback.status).toBe(404)
    expect(incompleteRollback.headers.get("Cache-Control")).toBe("no-store")
    await expect(incompleteRollback.json()).resolves.toMatchObject({
      error: "Owned bot not found",
      cleanup: "incomplete",
      remaining: { server: "demo#0001" },
      hint: expect.any(String),
    })

    mockGetOwnedBotByHandle.mockResolvedValueOnce({ id: "b1" })
    mockCreateServer.mockRejectedValueOnce(new Error("transient d1 error"))
    const unknownOutcome = await app.request(
      "https://alook.ai/api/community/automation/onboard-setup",
      {
        method: "POST",
        headers: bearerContractHeaders,
        body: JSON.stringify({
          server: { name: "demo" },
          bots: ["Helper#0042"],
          firstTask: "Say hello",
        }),
      },
      env,
    )
    expect(unknownOutcome.status).toBe(503)
    expect(unknownOutcome.headers.get("Cache-Control")).toBe("no-store")
    await expect(unknownOutcome.json()).resolves.toMatchObject({
      code: "SETUP_OUTCOME_UNKNOWN",
      cleanup: "unknown",
      hint: expect.any(String),
    })

    mockExpireAccessCode.mockResolvedValueOnce(false)
    const expireUnauthorized = await app.request(
      "https://alook.ai/api/community/automation/expire",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${ACCESS_CODE}`, ...contractHeader },
      },
      env,
    )
    expect(expireUnauthorized.status).toBe(401)
    expect(expireUnauthorized.headers.get("Cache-Control")).toBe("no-store")
    expect(expireUnauthorized.headers.get(COMMUNITY_CONTRACT_HEADER)).toBeNull()
    await expect(expireUnauthorized.json()).resolves.toEqual({
      error: "Invalid or unauthorized access code",
    })
  })
})
