const WORK_THREAD_HEADER = "X-Work-Thread-Id"
import {
  BUSINESS_SCHEMA_VERSION,
  COMMUNITY_BOT_ACTOR_HEADER,
  COMMUNITY_CONTRACT_HEADER,
} from "@alook/shared"
import { beforeEach, describe, expect, it, vi } from "vitest"
import {
  createRouteRequester,
  makeApiEnv,
  makeHumanSession,
  makeMockDbServices,
  makeRunnerKeyAuth,
  mockSharedDbQueries,
} from "../route-test-helpers"

vi.mock("../../services/db", () => makeMockDbServices())

vi.mock("../../services/message-dispatcher", () => ({
  dispatchCommittedMessage: vi.fn(async () => undefined),
}))

const q = vi.hoisted(() => ({
  session: {
    getSessionWithUserByToken: vi.fn(),
  },
  communityMachine: {
    findActiveAgentRunnerKeyByBearer: vi.fn(),
    findActiveCredentialByBearer: vi.fn(),
    getBotPresenceStates: vi.fn(),
  },
  user: {
    getUserInternal: vi.fn(),
    getUserPublic: vi.fn(),
    getUsersByIds: vi.fn(),
    getUsersByIdsInternal: vi.fn(),
  },
  communityBot: {
    getBotBinding: vi.fn(),
    getBotOwnedBy: vi.fn(),
    getBotWakeContext: vi.fn(),
  },
  communityMember: {
    getMember: vi.fn(),
    listMemberUserIds: vi.fn(),
    listOwnedBotPreferencesInServer: vi.fn(),
    listServerPreferencesForUser: vi.fn(),
    setServerBotPreferences: vi.fn(),
    cleanupTightenedServerBotPreferences: vi.fn(),
  },
  communityServer: {
    getServer: vi.fn(),
  },
  communityChannel: {
    listServerChannels: vi.fn(),
  },
  communityCategory: {
    listCategoriesByServer: vi.fn(),
  },
  communityServerSetup: {
    submitServerSetupRequest: vi.fn(),
    decideServerSetupRequest: vi.fn(),
    projectServerSetupRequest: vi.fn(),
  },
}))

vi.mock("@alook/shared/db", () => mockSharedDbQueries(q))

import { app } from "../../app"

const SECRET = "servers-ps-secret"
const req = createRouteRequester(app, SECRET, { token: "tok_ps" })

describe("community/servers preferences, onboard, and setup-requests routes", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    q.session.getSessionWithUserByToken.mockResolvedValue(makeHumanSession())
    q.communityMachine.findActiveAgentRunnerKeyByBearer.mockResolvedValue(makeRunnerKeyAuth({ userId: "human_1" }))
    q.user.getUserInternal.mockResolvedValue({ id: "bot_1", isBot: true, deletedAt: null })
    q.communityBot.getBotBinding.mockResolvedValue({ machineId: "m_1", isActive: true })
    q.communityMember.getMember.mockResolvedValue({
      id: "mem_1",
      userId: "human_1",
      role: "owner",
      allowBotInPrivateWithoutOwner: 0,
    })
    q.communityMember.listMemberUserIds.mockResolvedValue(["human_1"])
    q.communityMember.cleanupTightenedServerBotPreferences.mockResolvedValue({
      removedFollows: [],
      removedMarks: [],
    })
    q.user.getUsersByIdsInternal.mockResolvedValue([])
  })

  it("lists all joined servers' my-preferences in one batch for humans and rejects bots", async () => {
    q.communityMember.listServerPreferencesForUser.mockResolvedValueOnce([
      {
        serverId: "srv_1",
        allowBotInPrivateWithoutOwner: false,
        hideMyBots: true,
        botAccessMode: "read_only",
        memberOwnedBotIds: ["bot_1"],
        botPreferences: [
          {
            botId: "bot_1",
            hideMyBots: true,
            allowBotInPrivateWithoutOwner: false,
            botAccessMode: "read_only",
          },
        ],
      },
      {
        serverId: "srv_2",
        allowBotInPrivateWithoutOwner: true,
        hideMyBots: false,
        botAccessMode: "read_write",
        memberOwnedBotIds: [],
        botPreferences: [],
      },
    ])

    const batchRes = await req.human("GET", "/api/community/servers/my-preferences")
    expect(batchRes.status).toBe(200)
    await expect(batchRes.json()).resolves.toEqual({
      preferences: [
        {
          serverId: "srv_1",
          allowBotInPrivateWithoutOwner: false,
          hideMyBots: true,
          botAccessMode: "read_only",
          unattendedPrivateChannels: [],
          memberOwnedBotIds: ["bot_1"],
          botPreferences: [
            {
              botId: "bot_1",
              hideMyBots: true,
              allowBotInPrivateWithoutOwner: false,
              botAccessMode: "read_only",
            },
          ],
        },
        {
          serverId: "srv_2",
          allowBotInPrivateWithoutOwner: true,
          hideMyBots: false,
          botAccessMode: "read_write",
          unattendedPrivateChannels: [],
          memberOwnedBotIds: [],
          botPreferences: [],
        },
      ],
    })
    expect(q.communityMember.listServerPreferencesForUser).toHaveBeenCalledWith(expect.anything(), "human_1")

    const contractHeaders = { [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION) }
    const unauthRes = await req.raw("GET", "/api/community/servers/my-preferences", {
      headers: contractHeaders,
    })
    expect(unauthRes.status).toBe(401)

    const botRes = await req.bot("GET", "/api/community/servers/my-preferences", {
      headers: contractHeaders,
    })
    expect(botRes.status).toBe(401)

    const delegatedRes = await req.human("GET", "/api/community/servers/my-preferences", {
      headers: { [COMMUNITY_BOT_ACTOR_HEADER]: "bot_1" },
    })
    expect(delegatedRes.status).toBe(403)
  })

  it("reads and updates server and per-bot my-preferences", async () => {
    const initialBotPrefs = [
      {
        botId: "bot_1",
        hideMyBots: false,
        allowBotInPrivateWithoutOwner: false,
        botAccessMode: "read_write",
      },
    ]
    q.communityMember.listOwnedBotPreferencesInServer.mockResolvedValueOnce(initialBotPrefs)

    const getRes = await req.human("GET", "/api/community/servers/srv_1/my-preferences")
    expect(getRes.status).toBe(200)
    await expect(getRes.json()).resolves.toEqual({
      serverId: "srv_1",
      allowBotInPrivateWithoutOwner: false,
      hideMyBots: false,
      botAccessMode: "read_write",
      unattendedPrivateChannels: [],
      memberOwnedBotIds: ["bot_1"],
      botPreferences: initialBotPrefs,
    })

    const updatedBotPrefs = [
      {
        botId: "bot_1",
        hideMyBots: false,
        allowBotInPrivateWithoutOwner: true,
        botAccessMode: "read_write",
      },
    ]
    q.communityMember.listOwnedBotPreferencesInServer.mockResolvedValueOnce(initialBotPrefs)
    q.communityMember.setServerBotPreferences.mockResolvedValueOnce({
      allowBotInPrivateWithoutOwner: true,
      hideMyBots: false,
      botAccessMode: "read_write",
      botPreferences: updatedBotPrefs,
    })
    const patchRes = await req.human("PATCH", "/api/community/servers/srv_1/my-preferences", {
      body: { allowBotInPrivateWithoutOwner: true },
    })
    expect(patchRes.status).toBe(200)
    await expect(patchRes.json()).resolves.toEqual({
      serverId: "srv_1",
      allowBotInPrivateWithoutOwner: true,
      hideMyBots: false,
      botAccessMode: "read_write",
      unattendedPrivateChannels: [],
      memberOwnedBotIds: ["bot_1"],
      joinedChannels: [],
      botPreferences: updatedBotPrefs,
    })

    // Per-bot PATCH via unified endpoint (optional botId) + botAccessMode validation
    const badBotRes = await req.human("PATCH", "/api/community/servers/srv_1/my-preferences", {
      body: { botId: "   ", hideMyBots: true },
    })
    expect(badBotRes.status).toBe(400)

    const badModeRes = await req.human("PATCH", "/api/community/servers/srv_1/my-preferences", {
      body: { botAccessMode: "write_only" },
    })
    expect(badModeRes.status).toBe(400)

    q.communityMember.listOwnedBotPreferencesInServer.mockResolvedValueOnce(initialBotPrefs)
    q.communityMember.setServerBotPreferences.mockResolvedValueOnce(null)
    const missingBotRes = await req.human("PATCH", "/api/community/servers/srv_1/my-preferences", {
      body: { botId: "bot_x", hideMyBots: true },
    })
    expect(missingBotRes.status).toBe(404)

    const readOnlyBotPrefs = [
      {
        botId: "bot_1",
        hideMyBots: false,
        allowBotInPrivateWithoutOwner: true,
        botAccessMode: "read_only",
      },
    ]
    q.communityMember.listOwnedBotPreferencesInServer.mockResolvedValueOnce(updatedBotPrefs)
    q.communityMember.setServerBotPreferences.mockResolvedValueOnce({
      hideMyBots: false,
      allowBotInPrivateWithoutOwner: false,
      botAccessMode: "read_write",
      botPreferences: readOnlyBotPrefs,
    })
    const botPatchRes = await req.human("PATCH", "/api/community/servers/srv_1/my-preferences", {
      body: { botId: "bot_1", allowBotInPrivateWithoutOwner: true, botAccessMode: "read_only" },
    })
    expect(botPatchRes.status).toBe(200)
    await expect(botPatchRes.json()).resolves.toEqual({
      serverId: "srv_1",
      hideMyBots: false,
      allowBotInPrivateWithoutOwner: false,
      botAccessMode: "read_write",
      unattendedPrivateChannels: [],
      memberOwnedBotIds: ["bot_1"],
      joinedChannels: [],
      botPreferences: readOnlyBotPrefs,
    })
  })

  it("wakes an onboarding bot and reports 409 when its machine is offline", async () => {
    q.communityServer.getServer.mockResolvedValue({ id: "srv_1", name: "studio", discriminator: "0042" })
    q.communityBot.getBotOwnedBy.mockResolvedValue({ id: "bot_1", name: "Helper", discriminator: "0001", image: null, avatarVersion: 0 })
    q.communityBot.getBotWakeContext.mockResolvedValue({
      state: "ready",
      machineId: "m_1",
      runtime: "claude",
      modelName: "claude-sonnet-4-6",
      reasoningEffort: null,
      runtimeConfigRevision: 1,
      name: "Helper",
      discriminator: "0001",
    })
    q.communityChannel.listServerChannels.mockResolvedValue([
      { id: "ch_all", name: "all", type: "text", categoryId: null },
      { id: "ch_tasks", name: "tasks", type: "forum", categoryId: null },
    ])
    q.communityMachine.getBotPresenceStates.mockResolvedValue({ onlineBotUserIds: new Set(["bot_1"]) })

    const payload = {
      leadBotId: "bot_1",
      bots: [{ id: "bot_1", wakePrompt: "Welcome to the team" }],
      action: { type: "wake", botId: "bot_1" },
    }
    const onlineRes = await req.human("POST", "/api/community/servers/srv_1/onboard", {
      body: payload,
      env: makeApiEnv(SECRET, { wsFetch: vi.fn(async () => Response.json({ sent: 1 })) }),
    })
    expect(onlineRes.status).toBe(200)
    await expect(onlineRes.json()).resolves.toEqual({ onboarded: 1, finalized: false })

    const offlineRes = await req.human("POST", "/api/community/servers/srv_1/onboard", {
      body: payload,
      env: makeApiEnv(SECRET, { wsFetch: vi.fn(async () => Response.json({ sent: 0 })) }),
    })
    expect(offlineRes.status).toBe(409)
  })

  it("handles bot server setup-requests submission and human owner approval decision", async () => {
    expect((await req.human("POST", "/api/community/servers/setup-requests", { body: {} })).status).toBe(403)

    q.communityServerSetup.submitServerSetupRequest.mockResolvedValueOnce({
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
    q.user.getUserPublic.mockResolvedValueOnce({ id: "human_1", name: "Alice", discriminator: "0001" })

    const submitRes = await req.bot("POST", "/api/community/servers/setup-requests", {
      body: {
        requestId: "req_1",
        name: "ops",
        reason: "Create a workspace for ops automation",
        categories: [{ name: "Core", channels: [{ name: "general", type: "text" }] }],
        bots: [],
      },
    })
    expect(submitRes.status).toBe(201)
    await expect(submitRes.json()).resolves.toMatchObject({
      kind: "server_setup_request",
      requestId: "req_1",
      dmRef: "/.dm/Alice#0001",
    })

    for (const opts of [
      { body: { decision: "approve" } },
      { headers: { "Content-Type": "application/json" }, rawBody: "{not-json" },
      { body: {} },
    ]) {
      const denied = await req.bot("PATCH", "/api/community/servers/setup-requests/req_1", opts)
      expect(denied.status).toBe(403)
      await expect(denied.json()).resolves.toEqual({
        error: "Only the human owner can decide",
        code: "owner_decision_forbidden",
      })
    }

    q.communityServerSetup.decideServerSetupRequest.mockResolvedValueOnce({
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
    q.communityServerSetup.projectServerSetupRequest.mockReturnValueOnce({ id: "req_1", status: "approved" })
    q.communityBot.getBotWakeContext.mockResolvedValueOnce({ state: "offline" })

    const approveRes = await req.human("PATCH", "/api/community/servers/setup-requests/req_1", {
      body: { decision: "approve" },
    })
    expect(approveRes.status).toBe(200)
    await expect(approveRes.json()).resolves.toEqual({ serverSetup: { id: "req_1", status: "approved" } })
  })

  it("fails closed with 403 for machine credentials on POST /setup-requests and POST /servers", async () => {
    const setupRes = await req.raw("POST", "/api/community/servers/setup-requests", {
      headers: { Authorization: "Bearer cmk_valid", [WORK_THREAD_HEADER]: "wt_srv_1" },
      body: {
        requestId: "req_wt_1",
        reason: "Create an ops workspace",
        name: "Ops Space",
        categories: [{ name: "Core", channels: [{ name: "general", type: "text" }] }],
        bots: [],
      },
    })
    expect(setupRes.status).toBe(403)
    expect(q.communityServerSetup.submitServerSetupRequest).not.toHaveBeenCalled()

    const serversWriteBlocked = await req.human("POST", "/api/community/servers", {
      headers: { Authorization: "Bearer cmk_invalid_probe" },
      body: { name: "Unauthorized" },
    })
    expect(serversWriteBlocked.status).toBe(403)
    expect(q.session.getSessionWithUserByToken).not.toHaveBeenCalled()
  })

  it(
    "cleans up dropped state and fans out updates on PATCH /my-preferences 1->0 tighten",
    async () => {
    const wsCalls: Array<{ url: string; body: Record<string, unknown> }> = []
    const wsFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
      const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : {}
      wsCalls.push({ url, body })
      return Response.json({ sent: 1 })
    })
    const env = makeApiEnv(SECRET, { wsFetch })
    const waitUntilPromises: Promise<unknown>[] = []
    const execCtx = { waitUntil: (p: Promise<unknown>) => { waitUntilPromises.push(p) } } as ExecutionContext

    q.communityMember.getMember.mockResolvedValue({
      id: "mem_1",
      userId: "human_1",
      role: "owner",
      hideMyBots: true,
      allowBotInPrivateWithoutOwner: true,
      botAccessMode: "read_write",
    })
    q.communityMember.listOwnedBotPreferencesInServer.mockResolvedValueOnce([
      {
        botId: "bot_1",
        hideMyBots: true,
        allowBotInPrivateWithoutOwner: true,
        botAccessMode: "read_write",
      },
    ])
    q.communityMember.setServerBotPreferences.mockResolvedValueOnce({
      hideMyBots: false,
      allowBotInPrivateWithoutOwner: false,
      botAccessMode: "read_write",
      botPreferences: [
        {
          botId: "bot_1",
          hideMyBots: false,
          allowBotInPrivateWithoutOwner: false,
          botAccessMode: "read_write",
        },
      ],
    })
    q.communityMember.cleanupTightenedServerBotPreferences.mockResolvedValueOnce({
      removedFollows: [{ botId: "bot_1", channelId: "ch_none", serverId: "srv_1" }],
      removedMarks: [{ userId: "bot_1", channelId: "ch_priv", messageId: "msg_1" }],
    })
    q.user.getUsersByIds.mockResolvedValueOnce([])
    q.user.getUsersByIdsInternal.mockResolvedValueOnce([
      { id: "bot_1", isBot: true, ownerUserId: "human_1" },
    ])

    const res = await req.human("PATCH", "/api/community/servers/srv_1/my-preferences", {
      body: { hideMyBots: false, allowBotInPrivateWithoutOwner: false },
      env,
      execCtx,
    })
    expect(res.status).toBe(200)
    await Promise.all(waitUntilPromises)

    expect(q.communityMember.cleanupTightenedServerBotPreferences).toHaveBeenCalledWith(
      expect.anything(),
      "srv_1",
      ["bot_1"],
    )
    const serialized = JSON.stringify(wsCalls)
    expect(serialized).toContain("community:bot_follow.update")
    expect(serialized).toContain("ch_none")
    expect(serialized).toContain("community:bot_task.update")
    expect(serialized).toContain("msg_1")
  })

  it(
    "broadcasts server MEMBER_UPDATE on allowBotInPrivateWithoutOwner change only for visible bots",
    async () => {
    const wsCalls: Array<{ url: string; body: Record<string, unknown> }> = []
    const wsFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
      const rawBody = input instanceof Request
        ? await input.clone().text()
        : typeof init?.body === "string"
          ? init.body
          : ""
      const body = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {}
      wsCalls.push({ url, body })
      return Response.json({ sent: 1 })
    })
    const env = makeApiEnv(SECRET, { wsFetch })
    const waitUntilPromises: Promise<unknown>[] = []
    const execCtx = { waitUntil: (p: Promise<unknown>) => { waitUntilPromises.push(p) } } as ExecutionContext

    // 1. Visible bot (hideMyBots: false) toggling allowBotInPrivateWithoutOwner broadcasts to peers.
    q.communityMember.getMember.mockResolvedValue({
      id: "mem_1",
      userId: "human_1",
      role: "owner",
      hideMyBots: false,
      allowBotInPrivateWithoutOwner: false,
      botAccessMode: "read_write",
    })
    q.communityMember.listOwnedBotPreferencesInServer.mockResolvedValueOnce([
      {
        botId: "bot_vis",
        hideMyBots: false,
        allowBotInPrivateWithoutOwner: false,
        botAccessMode: "read_write",
      },
    ])
    q.communityMember.setServerBotPreferences.mockResolvedValueOnce({
      hideMyBots: false,
      allowBotInPrivateWithoutOwner: true,
      botAccessMode: "read_write",
      botPreferences: [
        {
          botId: "bot_vis",
          hideMyBots: false,
          allowBotInPrivateWithoutOwner: true,
          botAccessMode: "read_write",
        },
      ],
    })
    q.communityMember.listMemberUserIds.mockResolvedValueOnce(["human_1", "peer_1", "peer_2"])

    const visRes = await req.human("PATCH", "/api/community/servers/srv_1/my-preferences", {
      body: { botId: "bot_vis", allowBotInPrivateWithoutOwner: true },
      env,
      execCtx,
    })
    expect(visRes.status).toBe(200)
    await Promise.all(waitUntilPromises)
    const peerMemberUpdates = wsCalls.filter((call) => {
      const ev = (call.body.event ?? call.body.message ?? call.body) as Record<string, unknown>
      const userIds = Array.isArray(call.body.userIds) ? (call.body.userIds as string[]) : []
      return (
        ev.type === "community:member.update"
        && (userIds.includes("peer_1") || call.url.includes("peer_1"))
        && (userIds.includes("peer_2") || call.url.includes("peer_2"))
      )
    })
    expect(peerMemberUpdates).toHaveLength(1)
    expect(peerMemberUpdates[0]?.body.userIds).toEqual(["peer_1", "peer_2"])
    expect(
      (peerMemberUpdates[0]?.body.event ?? peerMemberUpdates[0]?.body.message) as Record<string, unknown>,
    ).toMatchObject({
      type: "community:member.update",
      serverId: "srv_1",
      memberId: "",
      changes: {},
    })

    // 2. Hidden bot (hideMyBots: true) toggling allowBotInPrivateWithoutOwner MUST NOT notify peers!
    wsCalls.length = 0
    waitUntilPromises.length = 0
    q.communityMember.listMemberUserIds.mockClear()
    q.communityMember.listOwnedBotPreferencesInServer.mockResolvedValueOnce([
      {
        botId: "bot_hid",
        hideMyBots: true,
        allowBotInPrivateWithoutOwner: false,
        botAccessMode: "read_write",
      },
    ])
    q.communityMember.setServerBotPreferences.mockResolvedValueOnce({
      hideMyBots: true,
      allowBotInPrivateWithoutOwner: true,
      botAccessMode: "read_write",
      botPreferences: [
        {
          botId: "bot_hid",
          hideMyBots: true,
          allowBotInPrivateWithoutOwner: true,
          botAccessMode: "read_write",
        },
      ],
    })
    const hidRes = await req.human("PATCH", "/api/community/servers/srv_1/my-preferences", {
      body: { botId: "bot_hid", allowBotInPrivateWithoutOwner: true },
      env,
      execCtx,
    })
    expect(hidRes.status).toBe(200)
    await Promise.all(waitUntilPromises)
    expect(q.communityMember.listMemberUserIds).not.toHaveBeenCalled()
    expect(JSON.stringify(wsCalls)).not.toContain("peer_1")
    expect(JSON.stringify(wsCalls)).not.toContain("peer_2")
  })
})
