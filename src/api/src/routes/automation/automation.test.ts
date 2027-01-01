import { mockMessagingKernelFromLegacyQueries } from "../../../test/messaging-kernel-v2/legacy-route-mock"
import { BUSINESS_SCHEMA_VERSION, COMMUNITY_CONTRACT_HEADER, OnboardingSdkPermissionError } from "@alook/shared"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { ApiEnv } from "../../types"
import {
  makeHumanSession,
  makeMockDbServices,
  makeSignedSessionCookie,
  mockSharedDbQueries,
} from "../route-test-helpers"

const q = vi.hoisted(() => ({
  session: {
    getSessionWithUserByToken: vi.fn(),
  },
  automation: {
    listAccessCodes: vi.fn(),
    createAccessCode: vi.fn(),
    updateAccessCode: vi.fn(),
    deleteAccessCode: vi.fn(),
    expireAccessCode: vi.fn(),
    authenticateAccessCode: vi.fn(),
    listMachines: vi.fn(),
    listFriends: vi.fn(),
    getFriendByHandle: vi.fn(),
    getOwnedBotByHandle: vi.fn(),
  },
  communityChannel: {
    listChannelRefDirectoryForUser: vi.fn(),
    resolveChannelByNameForMember: vi.fn(),
    getChannel: vi.fn(),
    getChannelForMember: vi.fn(),
    canUserWriteChannel: vi.fn(),
  },
  communityServer: {
    resolveServerByNameForMember: vi.fn(),
    createServer: vi.fn(),
    getServer: vi.fn(),
  },
  communityMember: {
    listMembersPaginated: vi.fn(),
    addMember: vi.fn(),
    listMemberUserIds: vi.fn(),
    getMember: vi.fn(),
  },
  communityMachine: {
    getMachineByIdForUser: vi.fn(),
    isBotOnline: vi.fn(),
  },
  communityBot: {
    getMachineForOwner: vi.fn(),
    createBot: vi.fn(),
    getBotOwnedBy: vi.fn(),
    getBotBinding: vi.fn(),
    getBotWakeContext: vi.fn(),
  },
  productPlan: {
    getBotCapacitySummary: vi.fn(),
  },
  user: {
    getUserPublic: vi.fn(),
    getUserInternal: vi.fn(),
  },
  communityBan: {
    findBannedUserIdInServer: vi.fn(),
  },
  communityDeleteMedia: {
    deleteServerWithMedia: vi.fn(),
  },
  communityInvite: {
    listServerInvites: vi.fn(),
    createInvite: vi.fn(),
  },
  communityDm: {
    createOrGetDM: vi.fn(),
  },
  communityFriendship: {
    ensureNewSiblingBotFriendships: vi.fn(),
  },
  communityMessage: {
    createMessage: vi.fn(),
    getMessageByAuthorAndNonce: vi.fn(),
    getMessage: vi.fn(),
  },
  communityAttachment: {
    listByMessageIds: vi.fn(),
  },
}))

vi.mock("../../services/db", () => makeMockDbServices())
vi.mock("@alook/shared/messaging-kernel", () => mockMessagingKernelFromLegacyQueries(q))
vi.mock("@alook/shared/db", () => mockSharedDbQueries(q))

import { app } from "../../app"

const SECRET = "automation-routes-secret"
const ACCESS_CODE = "aac_" + "b".repeat(64)
const AUTO_BASE = "https://alook.ai/api/community/automation"
const CONTRACT_HEADER = { [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION) }

const HUMAN_HEADERS = {
  Cookie: makeSignedSessionCookie(SECRET, "tok_auto"),
  ...CONTRACT_HEADER,
}

const DEMO_SERVER = { id: "s1", name: "demo", discriminator: "0001" }
const OWNER_MEMBER = {
  id: "mem_owner",
  userId: "u_owner",
  userName: "Owner",
  userDiscriminator: "0001",
  userImage: null,
  userAvatarVersion: 0,
  joinedAt: "2026-01-01T00:00:00.000Z",
}
const TEXT_CHANNEL = {
  id: "ch_1",
  serverId: "s1",
  parentChannelId: null,
  type: "text",
  archived: false,
  postingPolicy: "everyone",
  botDefaultPermission: "write",
}

function autoReq(
  path: string,
  env: ApiEnv,
  opts: {
    method?: string
    auth?: "human" | "bearer" | "none"
    headers?: Record<string, string>
    json?: unknown
    rawBody?: string
  } = {},
) {
  const headers: Record<string, string> = {}
  if (opts.auth === "human") Object.assign(headers, HUMAN_HEADERS)
  else if (opts.auth !== "none") headers.Authorization = `Bearer ${ACCESS_CODE}`
  if (opts.json !== undefined) headers["Content-Type"] = "application/json"
  Object.assign(headers, opts.headers)
  return app.request(
    `${AUTO_BASE}${path}`,
    {
      method: opts.method ?? "GET",
      headers,
      ...(opts.rawBody !== undefined
        ? { body: opts.rawBody }
        : opts.json !== undefined
          ? { body: JSON.stringify(opts.json) }
          : {}),
    },
    env,
  )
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
    q.session.getSessionWithUserByToken.mockResolvedValue(
      makeHumanSession({ userId: "u_owner", email: "owner@example.test" }),
    )
    q.automation.authenticateAccessCode.mockImplementation(
      async (_db: unknown, _hash: string, permission: string) => ({
        codeId: "code_1",
        ownerId: "u_owner",
        permission,
        limit: 32,
        period: "hour",
      }),
    )
    q.communityMember.listMemberUserIds.mockResolvedValue(["u_owner"])
    q.communityBan.findBannedUserIdInServer.mockResolvedValue(null)
    q.communityMachine.isBotOnline.mockResolvedValue(true)
    q.communityAttachment.listByMessageIds.mockResolvedValue([])
    q.communityMessage.getMessageByAuthorAndNonce.mockResolvedValue(null)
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
    q.automation.listAccessCodes.mockResolvedValueOnce([code])
    q.automation.createAccessCode.mockResolvedValueOnce(code)
    q.automation.updateAccessCode.mockResolvedValueOnce({ ...code, name: "Renamed" })
    q.automation.deleteAccessCode.mockResolvedValueOnce(true)

    const bearerCreate = await autoReq("/access-codes", env, { method: "POST", rawBody: "{bad-json" })
    expect(bearerCreate.status).toBe(401)
    expect(q.automation.createAccessCode).not.toHaveBeenCalled()

    const listRes = await autoReq("/access-codes", env, { auth: "human" })
    expect(listRes.status).toBe(200)
    await expect(listRes.json()).resolves.toEqual({ accessCodes: [code] })

    const createRes = await autoReq("/access-codes", env, {
      method: "POST",
      auth: "human",
      json: { name: "CLI", permissions: code.permissions },
    })
    expect(createRes.status).toBe(201)
    const created = (await createRes.json()) as { secret: string }
    expect(created.secret).toMatch(/^aac_[a-f0-9]{64}$/)

    const patchRes = await autoReq("/access-codes/code_1", env, {
      method: "PATCH",
      auth: "human",
      json: { name: "Renamed", expiresIn: "7d" },
    })
    expect(patchRes.status).toBe(200)

    const delRes = await autoReq("/access-codes/code_1", env, { method: "DELETE", auth: "human" })
    expect(delRes.status).toBe(200)
    await expect(delRes.json()).resolves.toEqual({ deleted: true })

    q.automation.expireAccessCode.mockResolvedValueOnce({ id: "code_1", ownerId: "u_owner" })
    const expireRes = await autoReq("/expire", env, { method: "POST" })
    expect(expireRes.status).toBe(200)
    await expect(expireRes.json()).resolves.toEqual({ expired: true })
  })

  it("revokes aac:<codeId> WS sessions on scope/expiry PATCH, DELETE, and POST /expire", async () => {
    const env = makeEnv()
    q.automation.updateAccessCode.mockResolvedValueOnce({
      id: "code_1",
      name: "SDK",
      createdAt: "2026-10-30T00:00:00.000Z",
      expiresAt: null,
      permissions: [{ permission: "sdk.read", limit: 64, period: "hour" }],
    })
    q.automation.deleteAccessCode.mockResolvedValueOnce(true)
    q.automation.expireAccessCode.mockResolvedValueOnce({ id: "code_1", ownerId: "u_owner" })

    expect(
      (await autoReq("/access-codes/code_1", env, {
        method: "PATCH",
        auth: "human",
        json: { expiresIn: "1h" },
      })).status,
    ).toBe(200)
    expect(
      (await autoReq("/access-codes/code_1", env, { method: "DELETE", auth: "human" })).status,
    ).toBe(200)
    expect((await autoReq("/expire", env, { method: "POST" })).status).toBe(200)

    const wsFetchMock = env.WS_DO_WORKER.fetch as ReturnType<typeof vi.fn>
    const revokeCalls = wsFetchMock.mock.calls.filter(([url]) =>
      String(url).includes("/user/u_owner/revoke-session"),
    )
    expect(revokeCalls).toHaveLength(3)
    for (const [, init] of revokeCalls) {
      expect(JSON.parse(String((init as RequestInit)?.body))).toEqual({ sessionId: "aac:code_1" })
    }
  })

  it("maps OnboardingSdkPermissionError on PATCH /access-codes/:codeId to 400 and rethrows unexpected errors", async () => {
    const env = makeEnv()
    q.automation.updateAccessCode.mockRejectedValueOnce(new OnboardingSdkPermissionError())
    const onboardingSdkPatch = await autoReq("/access-codes/code_1", env, {
      method: "PATCH",
      auth: "human",
      json: { permissions: [{ permission: "sdk.read", limit: 64, period: "hour" }] },
    })
    expect(onboardingSdkPatch.status).toBe(400)

    q.automation.updateAccessCode.mockRejectedValueOnce(new Error("d1 blip"))
    const unexpectedErr = await autoReq("/access-codes/code_1", env, {
      method: "PATCH",
      auth: "human",
      json: { name: "X" },
    })
    expect(unexpectedErr.status).toBe(500)
  })

  it("handles reads (machines, friends, servers, members) and discover-models", async () => {
    const env = makeEnv()
    q.automation.listMachines.mockResolvedValueOnce([
      { id: "m1", name: "Mac", status: "online", availableRuntimes: [{ id: "codex-cli", status: "healthy" }] },
    ])
    q.automation.listFriends.mockResolvedValueOnce([
      { id: "f1", name: "Alice", discriminator: "0001", isBot: false, ownerUserId: null },
    ])
    q.communityChannel.listChannelRefDirectoryForUser.mockResolvedValueOnce([
      { ...DEMO_SERVER, channels: [{ name: "general", type: "text" }] },
    ])
    q.communityServer.resolveServerByNameForMember.mockResolvedValueOnce([DEMO_SERVER])
    q.communityMember.listMembersPaginated.mockResolvedValueOnce({
      members: [{ userName: "Alice", discriminator: "0001", role: "owner" }],
      hasMore: false,
      cursor: null,
    })

    const mRes = await autoReq("/machines", env)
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

    const fRes = await autoReq("/friends", env)
    expect(fRes.status).toBe(200)
    await expect(fRes.json()).resolves.toEqual({
      friends: [{ name: "Alice", handle: "Alice#0001", is_my_bot: false }],
    })

    const sRes = await autoReq("/servers", env)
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

    const memRes = await autoReq("/servers/demo%230001/members", env)
    expect(memRes.status).toBe(200)
    await expect(memRes.json()).resolves.toEqual({
      server: "demo#0001",
      url: "https://alook.ai/c/channels/s1",
      members: [{ handle: "Alice#0001", role: "owner" }],
      hasMore: false,
    })

    q.communityMachine.getMachineByIdForUser.mockResolvedValueOnce({
      id: "m1",
      status: "online",
      availableRuntimes: [{ id: "codex", status: "healthy" }],
    })
    const discRes = await autoReq("/machines/m1/discover-models", env, {
      method: "POST",
      json: { requestId: "r1", runtimeId: "codex" },
    })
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

    q.communityServer.createServer.mockResolvedValue({
      server: DEMO_SERVER,
      ownerMember: OWNER_MEMBER,
    })
    const srvRes = await autoReq("/servers", env, { method: "POST", json: { name: "demo" } })
    expect(srvRes.status).toBe(201)
    await expect(srvRes.json()).resolves.toEqual({
      server: { handle: "demo#0001", url: "https://alook.ai/c/channels/s1" },
    })

    q.productPlan.getBotCapacitySummary.mockResolvedValueOnce({
      plan: { id: "pro", displayName: "Pro" },
      limit: 5,
      ownedCount: 0,
      activeCount: 0,
    })
    q.communityBot.getMachineForOwner.mockResolvedValueOnce({
      id: "m1",
      status: "online",
      availableRuntimes: [{ id: "claude", status: "healthy" }],
    })
    q.communityBot.createBot.mockResolvedValueOnce({
      botId: "b1",
      name: "Helper",
      discriminator: "0042",
      description: "",
      image: null,
    })
    q.user.getUserPublic.mockResolvedValueOnce({ name: "Owner", discriminator: "0001" })
    q.communityBot.getBotWakeContext.mockResolvedValueOnce({ state: "offline" })
    const botRes = await autoReq("/bots", env, {
      method: "POST",
      json: { name: "Helper", machineId: "m1", runtime: "claude", greet: false },
    })
    expect(botRes.status).toBe(201)
    await expect(botRes.json()).resolves.toEqual({ bot: { handle: "Helper#0042" } })

    q.communityServer.resolveServerByNameForMember.mockResolvedValueOnce([DEMO_SERVER])
    q.automation.getFriendByHandle.mockResolvedValueOnce({
      id: "b1",
      name: "Helper",
      discriminator: "0042",
      isBot: true,
      ownerUserId: "u_owner",
    })
    q.communityBot.getBotOwnedBy.mockResolvedValueOnce({
      id: "b1",
      name: "Helper",
      discriminator: "0042",
      image: null,
      avatarVersion: 0,
    })
    q.communityMember.addMember.mockResolvedValueOnce({
      id: "mem_b1",
      serverId: "s1",
      userId: "b1",
      role: "member",
      joinedAt: "2026-01-01T00:00:00.000Z",
    })
    const inviteBotRes = await autoReq("/servers/demo%230001/invites", env, {
      method: "POST",
      json: { friend: "Helper#0042" },
    })
    expect(inviteBotRes.status).toBe(201)
    await expect(inviteBotRes.json()).resolves.toEqual({
      invitation: { server: "demo#0001", friend: "Helper#0042", sent: true, joined: true },
    })

    q.communityServer.resolveServerByNameForMember.mockResolvedValueOnce([DEMO_SERVER])
    q.communityChannel.resolveChannelByNameForMember.mockResolvedValueOnce([
      { id: "ch_1", serverId: "s1", parentChannelId: null, type: "text" },
    ])
    q.communityChannel.getChannel.mockResolvedValueOnce(TEXT_CHANNEL)
    q.communityChannel.getChannelForMember.mockResolvedValueOnce(TEXT_CHANNEL)
    q.communityMessage.createMessage.mockResolvedValueOnce({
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
    const msgRes = await autoReq("/messages", env, {
      method: "POST",
      json: {
        target: "/demo#0001/general",
        as: "me",
        content: "Hello",
        nonce: "n1",
      },
    })
    expect(msgRes.status).toBe(201)
    await expect(msgRes.json()).resolves.toEqual({ state: "sent", seq: "#7", deduped: false })

    q.automation.getOwnedBotByHandle.mockResolvedValueOnce({ id: "b1" })
    q.communityBot.getBotOwnedBy.mockResolvedValueOnce(null)
    q.communityDeleteMedia.deleteServerWithMedia.mockResolvedValueOnce({
      deleted: true,
      readStateRevisions: [],
    })
    const rollbackRes = await autoReq("/onboard-setup", env, {
      method: "POST",
      json: {
        server: { name: "demo" },
        bots: ["Helper#0042"],
        firstTask: "Say hello",
      },
    })
    expect(rollbackRes.status).toBe(404)
    await expect(rollbackRes.json()).resolves.toMatchObject({
      error: "Owned bot not found",
      cleanup: "complete",
    })
    expect(q.communityDeleteMedia.deleteServerWithMedia).toHaveBeenCalledOnce()
  })

  it("bypasses community contract wrapping on bearer automation routes, preserves structured fields, and sets Cache-Control: no-store", async () => {
    const env = makeEnv()
    const onboardBody = {
      server: { name: "demo" },
      bots: ["Helper#0042"],
      firstTask: "Say hello",
    }

    const authRejectedAccessCodes = await autoReq("/access-codes", env, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...CONTRACT_HEADER },
      rawBody: "{bad-json",
    })
    expect(authRejectedAccessCodes.status).toBe(401)
    expect(authRejectedAccessCodes.headers.get(COMMUNITY_CONTRACT_HEADER)).toBeNull()
    expect(authRejectedAccessCodes.headers.get("Cache-Control")).toBeNull()
    await expect(authRejectedAccessCodes.json()).resolves.toEqual({
      error: "Sign in to manage access codes",
      code: "session_required",
    })

    const cookieAccessCodesValidation = await autoReq("/access-codes", env, {
      method: "POST",
      auth: "human",
      json: { name: "" },
    })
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

    const unauthenticatedMachines = await autoReq("/machines", env, {
      auth: "none",
      headers: CONTRACT_HEADER,
    })
    expect(unauthenticatedMachines.status).toBe(401)
    expect(unauthenticatedMachines.headers.get(COMMUNITY_CONTRACT_HEADER)).toBeNull()
    expect(unauthenticatedMachines.headers.get("Cache-Control")).toBeNull()
    await expect(unauthenticatedMachines.json()).resolves.toEqual({
      error: "Invalid or unauthorized access code",
    })

    q.automation.listMachines.mockResolvedValueOnce([])
    const okMachines = await autoReq("/machines", env, { headers: CONTRACT_HEADER })
    expect(okMachines.status).toBe(200)
    expect(okMachines.headers.get("Cache-Control")).toBe("no-store")
    expect(okMachines.headers.get(COMMUNITY_CONTRACT_HEADER)).toBeNull()

    q.communityMachine.getMachineByIdForUser.mockResolvedValueOnce({
      id: "m_offline",
      status: "offline",
      availableRuntimes: [],
    })
    const offlineDiscover = await autoReq("/machines/m_offline/discover-models", env, {
      method: "POST",
      headers: CONTRACT_HEADER,
      json: { runtimeId: "codex-cli", requestId: "req_off" },
    })
    expect(offlineDiscover.status).toBe(409)
    expect(offlineDiscover.headers.get("Cache-Control")).toBe("no-store")
    await expect(offlineDiscover.json()).resolves.toMatchObject({
      error: "Target machine is offline",
      code: "MACHINE_OFFLINE",
      machineId: "m_offline",
    })

    q.productPlan.getBotCapacitySummary.mockResolvedValueOnce({
      isFounder: false,
      plan: { id: "free", displayName: "Free" },
      limit: 2,
      ownedCount: 2,
      activeCount: 2,
    })
    const botLimitRes = await autoReq("/bots", env, {
      method: "POST",
      headers: CONTRACT_HEADER,
      json: {
        name: "Helper",
        machineId: "m1",
        runtime: "codex-cli",
      },
    })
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

    q.automation.getOwnedBotByHandle.mockResolvedValueOnce({ id: "b1" })
    q.user.getUserInternal.mockResolvedValueOnce({
      id: "b1",
      isBot: true,
      ownerUserId: "u_owner",
      deletedAt: null,
    })
    q.communityBot.getBotBinding.mockResolvedValueOnce({ machineId: "m1", isActive: true })
    const messageHintRes = await autoReq("/messages", env, {
      method: "POST",
      headers: CONTRACT_HEADER,
      json: {
        target: "general",
        as: "@Helper#0042",
        content: "Hello",
        nonce: "n_hint",
      },
    })
    expect(messageHintRes.status).toBe(400)
    expect(messageHintRes.headers.get("Cache-Control")).toBe("no-store")
    expect(messageHintRes.headers.get(COMMUNITY_CONTRACT_HEADER)).toBeNull()
    await expect(messageHintRes.json()).resolves.toMatchObject({
      error: "validation error",
      details: expect.any(Array),
    })

    q.automation.getOwnedBotByHandle.mockResolvedValueOnce({ id: "b1" })
    q.communityServer.createServer.mockResolvedValueOnce({
      server: { id: "s_rollback", name: "demo", discriminator: "0001" },
      ownerMember: OWNER_MEMBER,
      defaultChannel: { id: "ch_all", name: "all" },
    })
    q.communityBot.getBotOwnedBy.mockResolvedValueOnce(null)
    q.communityDeleteMedia.deleteServerWithMedia.mockRejectedValueOnce(new Error("cleanup failed"))
    const incompleteRollback = await autoReq("/onboard-setup", env, {
      method: "POST",
      headers: CONTRACT_HEADER,
      json: onboardBody,
    })
    expect(incompleteRollback.status).toBe(404)
    expect(incompleteRollback.headers.get("Cache-Control")).toBe("no-store")
    await expect(incompleteRollback.json()).resolves.toMatchObject({
      error: "Owned bot not found",
      cleanup: "incomplete",
      remaining: { server: "demo#0001" },
      hint: expect.any(String),
    })

    q.automation.getOwnedBotByHandle.mockResolvedValueOnce({ id: "b1" })
    q.communityServer.createServer.mockRejectedValueOnce(new Error("transient d1 error"))
    const unknownOutcome = await autoReq("/onboard-setup", env, {
      method: "POST",
      headers: CONTRACT_HEADER,
      json: onboardBody,
    })
    expect(unknownOutcome.status).toBe(503)
    expect(unknownOutcome.headers.get("Cache-Control")).toBe("no-store")
    await expect(unknownOutcome.json()).resolves.toMatchObject({
      code: "SETUP_OUTCOME_UNKNOWN",
      cleanup: "unknown",
      hint: expect.any(String),
    })

    q.automation.expireAccessCode.mockResolvedValueOnce(null)
    const expireUnauthorized = await autoReq("/expire", env, {
      method: "POST",
      headers: CONTRACT_HEADER,
    })
    expect(expireUnauthorized.status).toBe(401)
    expect(expireUnauthorized.headers.get("Cache-Control")).toBe("no-store")
    expect(expireUnauthorized.headers.get(COMMUNITY_CONTRACT_HEADER)).toBeNull()
    await expect(expireUnauthorized.json()).resolves.toEqual({
      error: "Invalid or unauthorized access code",
    })
  })

  it("rejects reserved srv: nonces with 400 and retired work_thread targets with 400 without inserting rows", async () => {
    const env = makeEnv()

    for (const badNonce of ["srv:work-turn:wt_1", "  SRV:work-turn:wt_1"]) {
      const res = await autoReq("/messages", env, {
        method: "POST",
        json: {
          target: "/demo#0001/general",
          as: "me",
          content: "Hello",
          nonce: badNonce,
        },
      })
      expect(res.status).toBe(400)
    }

    const wtRes = await autoReq("/messages", env, {
      method: "POST",
      json: {
        target: "/.work/wt_abcd1",
        as: "me",
        content: "Injected into work thread",
        nonce: "auto_ok_1",
      },
    })
    expect(wtRes.status).toBe(400)
    expect(q.communityMessage.createMessage).not.toHaveBeenCalled()

    // automation-invite.ts: invalid server handle 400 + message rate limit 429
    const badSrv = await autoReq("/servers/badhandle/invites", env, {
      method: "POST",
      json: { friend: "Bob#0002" },
    })
    expect(badSrv.status).toBe(400)
    await expect(badSrv.json()).resolves.toMatchObject({ code: "invalid_server_handle" })

    const rlEnv = makeEnv(
      vi.fn(async (_input: string, init?: RequestInit) =>
        String(init?.body ?? "").includes("msgSend")
          ? Response.json({ allowed: false, retryAfterSec: 15 })
          : Response.json({ allowed: true }),
      ),
    )
    const msgRl = await autoReq("/messages", rlEnv, {
      method: "POST",
      json: { target: "/demo#0001/general", as: "me", content: "Hi", nonce: "auto_rl_1" },
    })
    expect(msgRl.status).toBe(429)
    await expect(msgRl.json()).resolves.toMatchObject({ code: "rate_limited" })

    // automation-invite.ts: rate limited 429 & invite limit 409
    const humanFriend = { id: "friend_1", name: "Bob", discriminator: "0002", isBot: false, ownerUserId: null }
    q.communityServer.resolveServerByNameForMember.mockResolvedValueOnce([DEMO_SERVER])
    q.automation.getFriendByHandle.mockResolvedValueOnce(humanFriend)
    q.communityServer.getServer.mockResolvedValueOnce({ ...DEMO_SERVER, ownerId: "u_owner" })
    q.communityMember.getMember.mockResolvedValueOnce({ role: "owner", userId: "u_owner" })
    const invRl = await autoReq("/servers/demo%230001/invites", rlEnv, {
      method: "POST",
      json: { friend: "Bob#0002" },
    })
    expect(invRl.status).toBe(429)
    await expect(invRl.json()).resolves.toMatchObject({ code: "rate_limited" })

    q.communityServer.resolveServerByNameForMember.mockResolvedValueOnce([DEMO_SERVER])
    q.automation.getFriendByHandle.mockResolvedValueOnce(humanFriend)
    q.communityServer.getServer.mockResolvedValueOnce({ ...DEMO_SERVER, ownerId: "u_owner" })
    q.communityMember.getMember.mockResolvedValueOnce({ role: "owner", userId: "u_owner" })
    q.communityInvite.listServerInvites.mockResolvedValueOnce([])
    q.communityInvite.createInvite.mockResolvedValueOnce(null)
    const invLimit = await autoReq("/servers/demo%230001/invites", env, {
      method: "POST",
      json: { friend: "Bob#0002" },
    })
    expect(invLimit.status).toBe(409)
    await expect(invLimit.json()).resolves.toMatchObject({ code: "server_invite_limit_reached" })
  })
})
