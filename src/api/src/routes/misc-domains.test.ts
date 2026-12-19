import { createHmac } from "node:crypto"
import {
  BUSINESS_SCHEMA_VERSION,
  COMMUNITY_CONTRACT_HEADER,
  WORK_THREAD_HEADER,
} from "@alook/shared"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { ApiEnv } from "../types"

const mockGetSessionWithUserByToken = vi.fn()
const mockFindActiveAgentRunnerKeyByBearer = vi.fn()
const mockFindActiveCredentialByBearer = vi.fn()
const mockGetWorkThreadByChannelId = vi.fn()
const mockGetUserInternal = vi.fn()
const mockGetUsersByIds = vi.fn()
const mockGetBotBinding = vi.fn()
const mockGetInviteByToken = vi.fn()
const mockUseInvite = vi.fn()
const mockRevokeInvite = vi.fn()
const mockGetServer = vi.fn()
const mockCountMembers = vi.fn()
const mockListMembers = vi.fn()
const mockGetMember = vi.fn()
const mockFindBannedUserIdInServer = vi.fn()
const mockIsBotOnline = vi.fn()
const mockRegisterPushDevice = vi.fn()
const mockDisablePushDevice = vi.fn()
const mockListBotsForOwner = vi.fn()
const mockListOwnerScheduleEvents = vi.fn()
const mockGetScheduleEventById = vi.fn()
const mockCreateScheduleEvent = vi.fn()
const mockUpdateScheduleEvent = vi.fn()
const mockDeleteScheduleEvent = vi.fn()
const mockResolveServerByNameForMember = vi.fn()
const mockResolveChannelByNameForMember = vi.fn()
const mockGetChannel = vi.fn()
const mockGetChannelForMember = vi.fn()
const mockResolveChannelAccessContext = vi.fn()
const mockGetMessageIdentityByChannelAndSeq = vi.fn()
const mockGetPublicProfileForViewer = vi.fn()
const mockClaimPendingEvents = vi.fn()
const mockEnrichUserAttribution = vi.fn()
const mockRecordFirstHumanMessage = vi.fn()
const mockGetDiagnosticReportForOwner = vi.fn()
const mockTimeoutPendingDiagnosticReport = vi.fn()
const mockSubmitFeedback = vi.fn()
const mockListMemberUserIds = vi.fn()

vi.mock("../services/db", () => ({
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
        findActiveCredentialByBearer: (...args: unknown[]) =>
          mockFindActiveCredentialByBearer(...args),
        isBotOnline: (...args: unknown[]) => mockIsBotOnline(...args),
      },
      communityWorkThread: {
        ...actual.queries.communityWorkThread,
        getWorkThreadByChannelId: (...args: unknown[]) => mockGetWorkThreadByChannelId(...args),
      },
      user: {
        ...actual.queries.user,
        getUserInternal: (...args: unknown[]) => mockGetUserInternal(...args),
        getUsersByIds: (...args: unknown[]) => mockGetUsersByIds(...args),
      },
      communityBot: {
        ...actual.queries.communityBot,
        getBotBinding: (...args: unknown[]) => mockGetBotBinding(...args),
        listBotsForOwner: (...args: unknown[]) => mockListBotsForOwner(...args),
      },
      communityInvite: {
        ...actual.queries.communityInvite,
        getInviteByToken: (...args: unknown[]) => mockGetInviteByToken(...args),
        useInvite: (...args: unknown[]) => mockUseInvite(...args),
        revokeInvite: (...args: unknown[]) => mockRevokeInvite(...args),
      },
      communityServer: {
        ...actual.queries.communityServer,
        getServer: (...args: unknown[]) => mockGetServer(...args),
        resolveServerByNameForMember: (...args: unknown[]) =>
          mockResolveServerByNameForMember(...args),
      },
      communityMember: {
        ...actual.queries.communityMember,
        countMembers: (...args: unknown[]) => mockCountMembers(...args),
        listMembers: (...args: unknown[]) => mockListMembers(...args),
        getMember: (...args: unknown[]) => mockGetMember(...args),
        listMemberUserIds: (...args: unknown[]) => mockListMemberUserIds(...args),
      },
      communityBan: {
        ...actual.queries.communityBan,
        findBannedUserIdInServer: (...args: unknown[]) => mockFindBannedUserIdInServer(...args),
      },
      communityPushDevice: {
        ...actual.queries.communityPushDevice,
        registerPushDevice: (...args: unknown[]) => mockRegisterPushDevice(...args),
        disablePushDevice: (...args: unknown[]) => mockDisablePushDevice(...args),
      },
      communitySchedule: {
        ...actual.queries.communitySchedule,
        listOwnerScheduleEvents: (...args: unknown[]) => mockListOwnerScheduleEvents(...args),
        getScheduleEventById: (...args: unknown[]) => mockGetScheduleEventById(...args),
        createScheduleEvent: (...args: unknown[]) => mockCreateScheduleEvent(...args),
        updateScheduleEvent: (...args: unknown[]) => mockUpdateScheduleEvent(...args),
        deleteScheduleEvent: (...args: unknown[]) => mockDeleteScheduleEvent(...args),
      },
      communityChannel: {
        ...actual.queries.communityChannel,
        resolveChannelByNameForMember: (...args: unknown[]) =>
          mockResolveChannelByNameForMember(...args),
        getChannel: (...args: unknown[]) => mockGetChannel(...args),
        getChannelType: vi.fn(async () => "text"),
        getChannelForMember: (...args: unknown[]) => mockGetChannelForMember(...args),
        resolveChannelAccessContext: (...args: unknown[]) => mockResolveChannelAccessContext(...args),
      },
      communityAgentInbox: {
        ...actual.queries.communityAgentInbox,
        resolveUnreadNoticeChannel: vi.fn(async () => "/Studio#0042/general"),
      },
      communityMessage: {
        ...actual.queries.communityMessage,
        getMessageIdentityByChannelAndSeq: (...args: unknown[]) =>
          mockGetMessageIdentityByChannelAndSeq(...args),
        getMessagesByIdsInChannels: vi.fn(async () => [
          { id: "msg_1", channelId: "ch_1", seq: 1, content: "Hello" },
        ]),
      },
      communityUserProfile: {
        ...actual.queries.communityUserProfile,
        getPublicProfileForViewer: (...args: unknown[]) => mockGetPublicProfileForViewer(...args),
      },
      communityFunnelAnalytics: {
        ...actual.queries.communityFunnelAnalytics,
        claimPendingEvents: (...args: unknown[]) => mockClaimPendingEvents(...args),
      },
      productAnalytics: {
        ...actual.queries.productAnalytics,
        enrichUserAttribution: (...args: unknown[]) => mockEnrichUserAttribution(...args),
        recordFirstHumanMessage: (...args: unknown[]) => mockRecordFirstHumanMessage(...args),
      },
      communityDiagnosticReport: {
        ...actual.queries.communityDiagnosticReport,
        getDiagnosticReportForOwner: (...args: unknown[]) =>
          mockGetDiagnosticReportForOwner(...args),
        timeoutPendingDiagnosticReport: (...args: unknown[]) =>
          mockTimeoutPendingDiagnosticReport(...args),
      },
      communityFeedback: {
        ...actual.queries.communityFeedback,
        submitFeedback: (...args: unknown[]) => mockSubmitFeedback(...args),
      },
    },
  }
})

import { app } from "../app"

const SECRET = "misc-domains-secret"
const CONTRACT = { [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION) }

function makeCookie(token = "tok_misc"): string {
  const sig = createHmac("sha256", SECRET).update(token).digest("base64")
  return `__Secure-better-auth.session_token=${encodeURIComponent(`${token}.${sig}`)}`
}

function makeEnv(overrides: Partial<ApiEnv> = {}): ApiEnv {
  return {
    DB: {} as D1Database,
    EMAIL_BUCKET: {} as R2Bucket,
    COMMUNITY_MEDIA: {} as R2Bucket,
    BUG_REPORTS: {} as R2Bucket,
    WS_DO_WORKER: {
      fetch: vi.fn(async (url: string) =>
        url.includes("/rate-limit/check")
          ? Response.json({ allowed: true })
          : Response.json({ ok: true }),
      ),
    } as unknown as Fetcher,
    TASK_QUEUE: { send: vi.fn() } as unknown as Queue,
    CACHE_KV: {} as KVNamespace,
    BETTER_AUTH_SECRET: SECRET,
    ENCRYPTION_KEY: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    ...overrides,
  }
}

describe("community misc routes (invites, devices, schedule, channel-ref, share-image, analytics, diagnostics, feedback)", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockGetSessionWithUserByToken.mockResolvedValue({
      sessionId: "sess_1",
      userId: "u_alice",
      email: "alice@example.test",
      expiresAt: "2099-01-01T00:00:00.000Z",
      isBot: false,
      deletedAt: null,
    })
    mockFindActiveAgentRunnerKeyByBearer.mockResolvedValue({
      userId: "u_owner",
      machineId: "m_1",
      agentId: "b_1",
      botUser: { isBot: true, deletedAt: null },
      binding: { machineId: "m_1", isActive: true },
    })
    mockGetUserInternal.mockResolvedValue({ id: "b_1", isBot: true, deletedAt: null })
    mockGetBotBinding.mockResolvedValue({ machineId: "m_1", isActive: true })
    mockListMemberUserIds.mockResolvedValue([])
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it("handles invites info (anonymous), join (bot owner-gate & human), and DELETE revoke", async () => {
    const env = makeEnv()

    mockGetInviteByToken.mockResolvedValue({
      id: "inv_1",
      serverId: "s_1",
      createdBy: "u_owner",
      expiresAt: null,
      maxUses: 10,
      uses: 1,
    })
    mockGetServer.mockResolvedValue({
      id: "s_1",
      name: "Studio",
      discriminator: "0042",
      icon: null,
      description: "Desc",
      theme: null,
      ownerId: "u_owner",
      official: false,
    })
    mockCountMembers.mockResolvedValue(2)
    mockGetUsersByIds.mockResolvedValue([
      { id: "u_owner", name: "Owner", image: null, avatarVersion: 0 },
    ])
    mockListMembers.mockResolvedValue([
      { userId: "u_owner", userName: "Owner", userImage: null, userAvatarVersion: 0 },
    ])

    const infoRes = await app.request(
      "https://alook.ai/api/community/invites/tok123/info",
      { headers: CONTRACT },
      env,
    )
    expect(infoRes.status).toBe(200)
    await expect(infoRes.json()).resolves.toMatchObject({
      serverName: "Studio",
      memberCount: 2,
      memberPreview: [{ id: "u_owner", avatar: "O", avatarVersion: 0 }],
    })

    mockGetInviteByToken.mockResolvedValueOnce({
      id: "inv_foreign",
      serverId: "s_1",
      createdBy: "u_stranger",
      expiresAt: null,
      maxUses: null,
      uses: 0,
    })
    const botOwnerDenied = await app.request(
      "https://alook.ai/api/community/invites/foreign/join",
      { method: "POST", headers: { Authorization: "Bearer crk_valid" } },
      env,
    )
    expect(botOwnerDenied.status).toBe(403)
    expect(mockUseInvite).not.toHaveBeenCalled()

    mockFindBannedUserIdInServer.mockResolvedValue(null)
    mockUseInvite.mockResolvedValue({
      invite: { serverId: "s_1" },
      member: {
        id: "mem_2",
        userId: "u_alice",
        userName: "Alice",
        discriminator: "1234",
        userImage: null,
        userAvatarVersion: 0,
        role: "member",
        joinedAt: "2026-12-14T00:00:00.000Z",
      },
    })
    const joinRes = await app.request(
      "https://alook.ai/api/community/invites/tok123/join",
      { method: "POST", headers: { Cookie: makeCookie(), ...CONTRACT } },
      env,
    )
    expect(joinRes.status).toBe(200)

    mockUseInvite.mockResolvedValueOnce({ alreadyMember: true })
    const raceJoinRes = await app.request(
      "https://alook.ai/api/community/invites/tok123/join",
      { method: "POST", headers: { Cookie: makeCookie(), ...CONTRACT } },
      env,
    )
    expect(raceJoinRes.status).toBe(400)
    await expect(raceJoinRes.json()).resolves.toMatchObject({
      error: { code: "invalid_input", message: "Already a member" },
    })

    mockGetMember.mockResolvedValue({ id: "mem_owner", role: "owner" })
    const revokeRes = await app.request(
      "https://alook.ai/api/community/invites/tok123",
      { method: "DELETE", headers: { Cookie: makeCookie(), ...CONTRACT } },
      env,
    )
    expect(revokeRes.status).toBe(204)
  })

  it("handles POST /notifications/devices and DELETE /notifications/devices/:installationId", async () => {
    const env = makeEnv()

    const badAndroid = await app.request(
      "https://alook.ai/api/community/notifications/devices",
      {
        method: "POST",
        headers: {
          Origin: "https://alook.ai",
          Cookie: makeCookie(),
          "Content-Type": "application/json",
          ...CONTRACT,
        },
        body: JSON.stringify({
          installationId: "inst-12345678",
          platform: "android",
          providerEnvironment: "sandbox",
          providerToken: "token-1234567890abcdef",
        }),
      },
      env,
    )
    expect(badAndroid.status).toBe(400)

    mockRegisterPushDevice.mockResolvedValue({ ok: true, device: { installationId: "inst-12345678" } })
    const regOk = await app.request(
      "https://alook.ai/api/community/notifications/devices",
      {
        method: "POST",
        headers: {
          Origin: "https://alook.ai",
          Cookie: makeCookie(),
          "Content-Type": "application/json",
          ...CONTRACT,
        },
        body: JSON.stringify({
          installationId: "inst-12345678",
          platform: "ios",
          providerEnvironment: "production",
          providerToken: "token-1234567890abcdef",
        }),
      },
      env,
    )
    expect(regOk.status).toBe(200)

    const delCrossOrigin = await app.request(
      "https://alook.ai/api/community/notifications/devices/inst-12345678",
      {
        method: "DELETE",
        headers: { Origin: "https://evil.test", Cookie: makeCookie(), ...CONTRACT },
      },
      env,
    )
    expect(delCrossOrigin.status).toBe(403)

    const delOk = await app.request(
      "https://alook.ai/api/community/notifications/devices/inst-12345678",
      {
        method: "DELETE",
        headers: { Origin: "https://alook.ai", Cookie: makeCookie(), ...CONTRACT },
        body: JSON.stringify({ providerToken: "token-1234567890abcdef" }),
      },
      env,
    )
    expect(delOk.status).toBe(204)
    expect(mockDisablePushDevice).toHaveBeenCalledOnce()
  })

  it("handles schedule CRUD routes with bot-only 403 guard before body parsing", async () => {
    const env = makeEnv()

    mockListBotsForOwner.mockResolvedValue([])
    mockListOwnerScheduleEvents.mockResolvedValue({
      events: [],
      latestRunByEvent: {},
      runsByEvent: {},
    })
    const listRes = await app.request(
      "https://alook.ai/api/community/schedule/events",
      { headers: { Cookie: makeCookie(), ...CONTRACT } },
      env,
    )
    expect(listRes.status).toBe(200)

    const humanCreate = await app.request(
      "https://alook.ai/api/community/schedule/events",
      { method: "POST", headers: { Cookie: makeCookie(), ...CONTRACT }, body: "bad-json" },
      env,
    )
    expect(humanCreate.status).toBe(403)

    mockResolveServerByNameForMember.mockResolvedValue([{ id: "s_1" }])
    mockResolveChannelByNameForMember.mockResolvedValue([{ id: "ch_1", parentChannelId: null }])
    mockGetChannel.mockResolvedValue({
      id: "ch_1",
      type: "text",
      serverId: "s_1",
      parentChannelId: null,
      parentMessageId: null,
    })
    mockGetChannelForMember.mockResolvedValue({
      id: "ch_1",
      type: "text",
      serverId: "s_1",
      parentChannelId: null,
      parentMessageId: null,
    })
    mockGetMessageIdentityByChannelAndSeq.mockResolvedValue({ id: "msg_1", channelId: "ch_1" })
    const storedEvent = {
      id: "ev_1",
      ownerUserId: "u_owner",
      createdByUserId: "b_1",
      title: "Standup",
      description: "",
      startAtMs: Date.parse("2026-12-20T10:00:00.000Z"),
      durationMinutes: 30,
      timeZone: "UTC",
      recurrence: null,
      nextRunAtMs: Date.parse("2026-12-20T10:00:00.000Z"),
      sourceMessageId: "msg_1",
      sourceChannelId: "ch_1",
      createdAtMs: Date.parse("2026-12-14T00:00:00.000Z"),
      updatedAtMs: Date.parse("2026-12-14T00:00:00.000Z"),
    }
    mockCreateScheduleEvent.mockResolvedValue({ ok: true, event: storedEvent, latestRun: null })
    mockGetUsersByIds.mockResolvedValue([])

    const createRes = await app.request(
      "https://alook.ai/api/community/schedule/events",
      {
        method: "POST",
        headers: { Authorization: "Bearer crk_valid", "Content-Type": "application/json" },
        body: JSON.stringify({
          title: "Standup",
          startAt: "2026-12-20T10:00:00.000Z",
          timeZone: "UTC",
          sourceMessageRef: "/Studio#0042/general#1",
        }),
      },
      env,
    )
    expect(createRes.status).toBe(201)

    mockGetScheduleEventById.mockResolvedValue({ event: storedEvent, latestRun: null })
    const getOne = await app.request(
      "https://alook.ai/api/community/schedule/events/ev_1",
      { headers: { Authorization: "Bearer crk_valid" } },
      env,
    )
    expect(getOne.status).toBe(200)

    mockUpdateScheduleEvent.mockResolvedValue({ ok: true, event: storedEvent, latestRun: null })
    const patchOne = await app.request(
      "https://alook.ai/api/community/schedule/events/ev_1",
      {
        method: "PATCH",
        headers: { Authorization: "Bearer crk_valid", "Content-Type": "application/json" },
        body: JSON.stringify({ title: "Updated Standup" }),
      },
      env,
    )
    expect(patchOne.status).toBe(200)

    mockDeleteScheduleEvent.mockResolvedValue(true)
    const delOne = await app.request(
      "https://alook.ai/api/community/schedule/events/ev_1",
      { method: "DELETE", headers: { Authorization: "Bearer crk_valid" } },
      env,
    )
    expect(delOne.status).toBe(204)
  })

  it("handles channel-ref, share-image/avatar SSRF proxy, analytics/funnel-events, diagnostics, and platform/feedback", async () => {
    const env = makeEnv()

    const badRef = await app.request(
      "https://alook.ai/api/community/channel-ref?ref=bad",
      { headers: { Cookie: makeCookie(), ...CONTRACT } },
      env,
    )
    expect(badRef.status).toBe(400)

    mockGetPublicProfileForViewer.mockResolvedValueOnce({
      image: "https://evil.example/avatar.png",
    })
    const blockedHost = await app.request(
      "https://alook.ai/api/community/share-image/avatar/u_bob",
      { headers: { Cookie: makeCookie() } },
      env,
    )
    expect(blockedHost.status).toBe(404)

    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(new Uint8Array([1, 2, 3, 4]), {
            status: 200,
            headers: { "content-type": "image/png", "content-length": "4" },
          }),
      ),
    )
    mockGetPublicProfileForViewer.mockResolvedValueOnce({
      image: "https://avatars.githubusercontent.com/u/123",
    })
    const avatarOk = await app.request(
      "https://alook.ai/api/community/share-image/avatar/u_bob",
      { headers: { Cookie: makeCookie() } },
      env,
    )
    expect(avatarOk.status).toBe(200)
    expect(avatarOk.headers.get("Content-Type")).toBe("image/png")

    const deniedFunnel = await app.request(
      "https://alook.ai/api/community/analytics/funnel-events?event=legacy",
      {
        method: "POST",
        headers: {
          Origin: "https://alook.ai",
          Cookie: `${makeCookie()}; alook_analytics_consent=v1.denied`,
          ...CONTRACT,
        },
      },
      env,
    )
    expect(deniedFunnel.status).toBe(200)
    await expect(deniedFunnel.json()).resolves.toEqual({ events: [] })
    expect(mockClaimPendingEvents).not.toHaveBeenCalled()

    mockClaimPendingEvents.mockResolvedValue([{ id: "e1", name: "signup" }])
    const grantedFunnel = await app.request(
      "https://alook.ai/api/community/analytics/funnel-events?event=invited_human_joined",
      {
        method: "POST",
        headers: {
          Origin: "https://alook.ai",
          Cookie: `${makeCookie()}; alook_analytics_consent=v1.granted`,
          ...CONTRACT,
        },
      },
      env,
    )
    expect(grantedFunnel.status).toBe(200)
    expect(mockClaimPendingEvents).toHaveBeenCalledOnce()

    mockEnrichUserAttribution.mockResolvedValueOnce({ updated: true })
    const attrOk = await app.request(
      "https://alook.ai/api/community/analytics/attribution",
      {
        method: "POST",
        headers: {
          Origin: "https://alook.ai",
          "Content-Type": "application/json",
          Cookie: `${makeCookie()}; alook_analytics_consent=v1.granted`,
          ...CONTRACT,
        },
        body: JSON.stringify({
          entrySource: "web_landing",
          clientType: "web",
          signupMethod: "google",
          firstLandingPage: "/blog/openclaw",
          firstReferrerHost: "chatgpt.com",
          utmSource: "chatgpt",
          firstTouchAt: new Date().toISOString(),
        }),
      },
      env,
    )
    expect(attrOk.status).toBe(200)
    await expect(attrOk.json()).resolves.toEqual({ updated: true })
    expect(mockEnrichUserAttribution).toHaveBeenCalledWith(
      { kind: "primary-db" },
      expect.objectContaining({
        userId: "u_alice",
        entrySource: "web_landing",
        clientType: "web",
        signupMethod: "google",
        firstLandingPage: "/blog/openclaw",
        firstReferrerHost: "chatgpt.com",
        utmSource: "chatgpt",
      }),
    )

    mockEnrichUserAttribution.mockResolvedValueOnce({ updated: true })
    const attrDenied = await app.request(
      "https://alook.ai/api/community/analytics/attribution",
      {
        method: "POST",
        headers: {
          Origin: "https://alook.ai",
          "Content-Type": "application/json",
          Cookie: `${makeCookie()}; alook_analytics_consent=v1.denied`,
          ...CONTRACT,
        },
        body: JSON.stringify({
          entrySource: "web_landing",
          clientType: "web",
          firstLandingPage: "/blog/openclaw",
          firstReferrerHost: "google.com",
          utmSource: "google",
        }),
      },
      env,
    )
    expect(attrDenied.status).toBe(200)
    expect(mockEnrichUserAttribution).toHaveBeenLastCalledWith(
      { kind: "primary-db" },
      expect.objectContaining({
        userId: "u_alice",
        firstLandingPage: null,
        firstReferrerHost: null,
        utmSource: null,
        firstTouchAt: null,
      }),
    )

    const attrInvalid = await app.request(
      "https://alook.ai/api/community/analytics/attribution",
      {
        method: "POST",
        headers: {
          Origin: "https://alook.ai",
          "Content-Type": "application/json",
          Cookie: makeCookie(),
          ...CONTRACT,
        },
        body: JSON.stringify({
          entrySource: "invite",
          clientType: "web",
          firstLandingPage: "/c/invite/secret-token-leak",
        }),
      },
      env,
    )
    expect(attrInvalid.status).toBe(400)

    mockEnrichUserAttribution.mockResolvedValueOnce({ updated: true })
    const attrDegraded = await app.request(
      "https://alook.ai/api/community/analytics/attribution",
      {
        method: "POST",
        headers: {
          Origin: "https://alook.ai",
          "Content-Type": "application/json",
          Cookie: makeCookie(),
          ...CONTRACT,
        },
        body: JSON.stringify({
          entrySource: "web_landing",
          clientType: "web",
          firstLandingPage: "/pricing/",
          firstReferrerHost: "www.alook.ai",
          utmSource: "bad@email.com",
          firstTouchAt: "not-a-timestamp",
        }),
      },
      env,
    )
    expect(attrDegraded.status).toBe(200)
    expect(mockEnrichUserAttribution).toHaveBeenLastCalledWith(
      { kind: "primary-db" },
      expect.objectContaining({
        userId: "u_alice",
        firstLandingPage: "/pricing",
        firstReferrerHost: null,
        utmSource: null,
        firstTouchAt: null,
      }),
    )

    mockRecordFirstHumanMessage.mockResolvedValueOnce({ recorded: true })
    const fhmOk = await app.request(
      "https://alook.ai/api/community/analytics/first-human-message",
      {
        method: "POST",
        headers: {
          Origin: "https://alook.ai",
          "Content-Type": "application/json",
          Cookie: makeCookie(),
          ...CONTRACT,
        },
        body: JSON.stringify({ conversationType: "dm" }),
      },
      env,
    )
    expect(fhmOk.status).toBe(200)
    await expect(fhmOk.json()).resolves.toEqual({ recorded: true })

    const fhmBad = await app.request(
      "https://alook.ai/api/community/analytics/first-human-message",
      {
        method: "POST",
        headers: {
          Origin: "https://alook.ai",
          "Content-Type": "application/json",
          Cookie: makeCookie(),
          ...CONTRACT,
        },
        body: JSON.stringify({ conversationType: "invalid" }),
      },
      env,
    )
    expect(fhmBad.status).toBe(400)

    mockGetDiagnosticReportForOwner.mockResolvedValue({
      id: "dbr_12345678",
      status: "pending",
      failureCode: null,
      deadlineAt: Date.now() - 1000,
      completedAt: null,
      objectExpiresAt: null,
    })
    mockTimeoutPendingDiagnosticReport.mockResolvedValue({
      id: "dbr_12345678",
      status: "failed",
      failureCode: "timeout",
      deadlineAt: Date.now() - 1000,
      completedAt: Date.now(),
      objectExpiresAt: null,
    })
    const diagRes = await app.request(
      "https://alook.ai/api/community/diagnostics/dbr_12345678",
      { headers: { Cookie: makeCookie(), ...CONTRACT } },
      env,
    )
    expect(diagRes.status).toBe(200)
    await expect(diagRes.json()).resolves.toMatchObject({
      report: { reportId: "dbr_12345678", status: "failed", failureCode: "timeout" },
    })

    const humanFeedback = await app.request(
      "https://alook.ai/api/community/platform/feedback",
      { method: "POST", headers: { Cookie: makeCookie(), ...CONTRACT }, body: "{}" },
      env,
    )
    expect(humanFeedback.status).toBe(403)

    const oversizedFeedback = await app.request(
      "https://alook.ai/api/community/platform/feedback",
      {
        method: "POST",
        headers: { Authorization: "Bearer crk_valid", "Content-Type": "application/json" },
        body: JSON.stringify({ text: "a".repeat(11 * 1024) }),
      },
      env,
    )
    expect(oversizedFeedback.status).toBe(413)

    mockSubmitFeedback.mockResolvedValue({ createdAt: "2026-12-14T00:00:00.000Z" })
    const okFeedback = await app.request(
      "https://alook.ai/api/community/platform/feedback",
      {
        method: "POST",
        headers: { Authorization: "Bearer crk_valid", "Content-Type": "application/json" },
        body: JSON.stringify({ text: "Great DX!" }),
      },
      env,
    )
    expect(okFeedback.status).toBe(201)
    await expect(okFeedback.json()).resolves.toEqual({
      kind: "bot_feedback",
      createdAt: "2026-12-14T00:00:00.000Z",
    })

    mockFindActiveCredentialByBearer.mockResolvedValueOnce({
      userId: "u_owner",
      machineId: "m_1",
    })
    mockGetWorkThreadByChannelId.mockResolvedValueOnce({
      channelId: "wt_1",
      ownerUserId: "u_owner",
      machineId: "m_1",
    })
    mockSubmitFeedback.mockClear()
    const wtFeedback = await app.request(
      "https://alook.ai/api/community/platform/feedback",
      {
        method: "POST",
        headers: {
          Authorization: "Bearer cmk_valid",
          [WORK_THREAD_HEADER]: "wt_1",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ text: "Work Thread feedback!" }),
      },
      env,
    )
    expect(wtFeedback.status).toBe(201)
    expect(mockSubmitFeedback).toHaveBeenCalledWith(
      { kind: "primary-db" },
      "u_owner",
      "u_owner",
      { text: "Work Thread feedback!" },
    )
  })
})
