import { BUSINESS_SCHEMA_VERSION, COMMUNITY_CONTRACT_HEADER, WORK_THREAD_HEADER } from "@alook/shared"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { ApiEnv } from "../types"
import {
  createRouteRequester,
  makeApiEnv,
  makeHumanSession,
  makeRunnerKeyAuth,
  makeSignedSessionCookie,
} from "./route-test-helpers"

const m = vi.hoisted(() => ({
  getSessionWithUserByToken: vi.fn(),
  findActiveAgentRunnerKeyByBearer: vi.fn(),
  findActiveCredentialByBearer: vi.fn(),
  getWorkThreadByChannelId: vi.fn(),
  getUserInternal: vi.fn(),
  getUsersByIds: vi.fn(),
  getBotBinding: vi.fn(),
  getInviteByToken: vi.fn(),
  useInvite: vi.fn(),
  revokeInvite: vi.fn(),
  getServer: vi.fn(),
  countMembers: vi.fn(),
  listMembers: vi.fn(),
  getMember: vi.fn(),
  findBannedUserIdInServer: vi.fn(),
  isBotOnline: vi.fn(),
  registerPushDevice: vi.fn(),
  disablePushDevice: vi.fn(),
  listBotsForOwner: vi.fn(),
  listOwnerScheduleEvents: vi.fn(),
  getScheduleEventById: vi.fn(),
  createScheduleEvent: vi.fn(),
  updateScheduleEvent: vi.fn(),
  deleteScheduleEvent: vi.fn(),
  resolveServerByNameForMember: vi.fn(),
  resolveChannelByNameForMember: vi.fn(),
  getChannel: vi.fn(),
  getChannelForMember: vi.fn(),
  resolveChannelAccessContext: vi.fn(),
  getMessageIdentityByChannelAndSeq: vi.fn(),
  getPublicProfileForViewer: vi.fn(),
  claimPendingEvents: vi.fn(),
  enrichUserAttribution: vi.fn(),
  recordFirstHumanMessage: vi.fn(),
  getDiagnosticReportForOwner: vi.fn(),
  timeoutPendingDiagnosticReport: vi.fn(),
  submitFeedback: vi.fn(),
  listMemberUserIds: vi.fn(),
}))

vi.mock("../services/db", () => ({
  getDb: vi.fn(() => ({ kind: "read-db" })),
  getPrimaryDb: vi.fn(() => ({ kind: "primary-db" })),
}))

vi.mock("@alook/shared/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@alook/shared/db")>()
  return {
    ...actual,
    withD1Retry: (op: () => unknown) => op(),
    queries: {
      ...actual.queries,
      session: { ...actual.queries.session, getSessionWithUserByToken: m.getSessionWithUserByToken },
      communityMachine: {
        ...actual.queries.communityMachine,
        findActiveAgentRunnerKeyByBearer: m.findActiveAgentRunnerKeyByBearer,
        findActiveCredentialByBearer: m.findActiveCredentialByBearer,
        isBotOnline: m.isBotOnline,
      },
      communityWorkThread: { ...actual.queries.communityWorkThread, getWorkThreadByChannelId: m.getWorkThreadByChannelId },
      user: { ...actual.queries.user, getUserInternal: m.getUserInternal, getUsersByIds: m.getUsersByIds },
      communityBot: { ...actual.queries.communityBot, getBotBinding: m.getBotBinding, listBotsForOwner: m.listBotsForOwner },
      communityInvite: {
        ...actual.queries.communityInvite,
        getInviteByToken: m.getInviteByToken,
        useInvite: m.useInvite,
        revokeInvite: m.revokeInvite,
      },
      communityServer: {
        ...actual.queries.communityServer,
        getServer: m.getServer,
        resolveServerByNameForMember: m.resolveServerByNameForMember,
      },
      communityMember: {
        ...actual.queries.communityMember,
        countMembers: m.countMembers,
        listMembers: m.listMembers,
        getMember: m.getMember,
        listMemberUserIds: m.listMemberUserIds,
      },
      communityBan: { ...actual.queries.communityBan, findBannedUserIdInServer: m.findBannedUserIdInServer },
      communityPushDevice: {
        ...actual.queries.communityPushDevice,
        registerPushDevice: m.registerPushDevice,
        disablePushDevice: m.disablePushDevice,
      },
      communitySchedule: {
        ...actual.queries.communitySchedule,
        listOwnerScheduleEvents: m.listOwnerScheduleEvents,
        getScheduleEventById: m.getScheduleEventById,
        createScheduleEvent: m.createScheduleEvent,
        updateScheduleEvent: m.updateScheduleEvent,
        deleteScheduleEvent: m.deleteScheduleEvent,
      },
      communityChannel: {
        ...actual.queries.communityChannel,
        resolveChannelByNameForMember: m.resolveChannelByNameForMember,
        getChannel: m.getChannel,
        getChannelType: vi.fn(async () => "text"),
        getChannelForMember: m.getChannelForMember,
        resolveChannelAccessContext: m.resolveChannelAccessContext,
      },
      communityAgentInbox: {
        ...actual.queries.communityAgentInbox,
        resolveUnreadNoticeChannel: vi.fn(async () => "/Studio#0042/general"),
      },
      communityMessage: {
        ...actual.queries.communityMessage,
        getMessageIdentityByChannelAndSeq: m.getMessageIdentityByChannelAndSeq,
        getMessagesByIdsInChannels: vi.fn(async () => [{ id: "msg_1", channelId: "ch_1", seq: 1, content: "Hello" }]),
      },
      communityUserProfile: { ...actual.queries.communityUserProfile, getPublicProfileForViewer: m.getPublicProfileForViewer },
      communityFunnelAnalytics: { ...actual.queries.communityFunnelAnalytics, claimPendingEvents: m.claimPendingEvents },
      productAnalytics: {
        ...actual.queries.productAnalytics,
        enrichUserAttribution: m.enrichUserAttribution,
        recordFirstHumanMessage: m.recordFirstHumanMessage,
      },
      communityDiagnosticReport: {
        ...actual.queries.communityDiagnosticReport,
        getDiagnosticReportForOwner: m.getDiagnosticReportForOwner,
        timeoutPendingDiagnosticReport: m.timeoutPendingDiagnosticReport,
      },
      communityFeedback: { ...actual.queries.communityFeedback, submitFeedback: m.submitFeedback },
    },
  }
})

import { app } from "../app"

const SECRET = "misc-domains-secret"
const makeCookie = (token = "tok_misc") => makeSignedSessionCookie(SECRET, token)
const makeEnv = (overrides: Partial<ApiEnv> = {}) =>
  makeApiEnv(SECRET, {
    wsFetch: async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
      return url.includes("/rate-limit/check") ? Response.json({ allowed: true }) : Response.json({ ok: true })
    },
    overrides: {
      EMAIL_BUCKET: {} as R2Bucket,
      BUG_REPORTS: {} as R2Bucket,
      TASK_QUEUE: { send: vi.fn() } as unknown as Queue,
      CACHE_KV: {} as KVNamespace,
      ENCRYPTION_KEY: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
      ...overrides,
    },
  })
const req = createRouteRequester(app, SECRET, { token: "tok_misc", makeEnv })
const SAME_ORIGIN = { Origin: "https://alook.ai" }

describe("community misc routes (invites, devices, schedule, channel-ref, share-image, analytics, diagnostics, feedback)", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    m.getSessionWithUserByToken.mockResolvedValue(makeHumanSession({ userId: "u_alice", email: "alice@example.test" }))
    m.findActiveAgentRunnerKeyByBearer.mockResolvedValue(makeRunnerKeyAuth({ userId: "u_owner", machineId: "m_1", agentId: "b_1" }))
    m.getUserInternal.mockResolvedValue({ id: "b_1", isBot: true, deletedAt: null })
    m.getBotBinding.mockResolvedValue({ machineId: "m_1", isActive: true })
    m.listMemberUserIds.mockResolvedValue([])
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it("handles invites info (anonymous), join (bot owner-gate & human), and DELETE revoke", async () => {
    const env = makeEnv()

    m.getInviteByToken.mockResolvedValue({ id: "inv_1", serverId: "s_1", createdBy: "u_owner", expiresAt: null, maxUses: 10, uses: 1 })
    m.getServer.mockResolvedValue({
      id: "s_1",
      name: "Studio",
      discriminator: "0042",
      icon: null,
      description: "Desc",
      theme: null,
      ownerId: "u_owner",
      official: false,
    })
    m.countMembers.mockResolvedValue(2)
    m.getUsersByIds.mockResolvedValue([{ id: "u_owner", name: "Owner", image: null, avatarVersion: 0 }])
    m.listMembers.mockResolvedValue([{ userId: "u_owner", userName: "Owner", userImage: null, userAvatarVersion: 0 }])

    const infoRes = await req.raw("GET", "/api/community/invites/tok123/info", {
      headers: { [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION) },
      env,
    })
    expect(infoRes.status).toBe(200)
    await expect(infoRes.json()).resolves.toMatchObject({
      serverName: "Studio",
      memberCount: 2,
      memberPreview: [{ id: "u_owner", avatar: "O", avatarVersion: 0 }],
    })

    m.getInviteByToken.mockResolvedValueOnce({ id: "inv_foreign", serverId: "s_1", createdBy: "u_stranger", expiresAt: null, maxUses: null, uses: 0 })
    const botOwnerDenied = await req.bot("POST", "/api/community/invites/foreign/join", { bearer: "crk_valid", env })
    expect(botOwnerDenied.status).toBe(403)
    expect(m.useInvite).not.toHaveBeenCalled()

    m.findBannedUserIdInServer.mockResolvedValue(null)
    m.useInvite.mockResolvedValue({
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
    expect((await req.human("POST", "/api/community/invites/tok123/join", { env })).status).toBe(200)

    m.useInvite.mockResolvedValueOnce({ alreadyMember: true })
    const raceJoinRes = await req.human("POST", "/api/community/invites/tok123/join", { env })
    expect(raceJoinRes.status).toBe(400)
    await expect(raceJoinRes.json()).resolves.toMatchObject({
      error: { code: "invalid_input", message: "Already a member" },
    })

    m.getMember.mockResolvedValue({ id: "mem_owner", role: "owner" })
    expect((await req.human("DELETE", "/api/community/invites/tok123", { env })).status).toBe(204)
  })

  it("handles POST /notifications/devices and DELETE /notifications/devices/:installationId", async () => {
    const env = makeEnv()
    const validIosToken = "a1b2c3d4".repeat(8)

    expect((await req.human("POST", "/api/community/notifications/devices", {
      headers: SAME_ORIGIN,
      body: { installationId: "inst-12345678", platform: "android", providerEnvironment: "sandbox", providerToken: "token-1234567890abcdef" },
      env,
    })).status).toBe(400)

    expect((await req.human("POST", "/api/community/notifications/devices", {
      headers: SAME_ORIGIN,
      body: { installationId: "inst-12345678", platform: "ios", providerEnvironment: "production", providerToken: "not-hex-token-12345678" },
      env,
    })).status).toBe(400)

    expect((await req.human("POST", "/api/community/notifications/devices", {
      headers: SAME_ORIGIN,
      body: { installationId: "inst-12345678", platform: "android", providerEnvironment: "production", providerToken: "bad token with spaces!!" },
      env,
    })).status).toBe(400)

    m.registerPushDevice.mockResolvedValue({ ok: true, device: { installationId: "inst-12345678" } })
    expect((await req.human("POST", "/api/community/notifications/devices", {
      headers: SAME_ORIGIN,
      body: { installationId: "inst-12345678", platform: "ios", providerEnvironment: "production", providerToken: validIosToken },
      env,
    })).status).toBe(200)

    const limitedEnv = makeApiEnv(SECRET, {
      wsFetch: async () => Response.json({ allowed: false, retryAfterSec: 42 }),
      overrides: { ENCRYPTION_KEY: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef" },
    })
    const limitedRes = await req.human("POST", "/api/community/notifications/devices", {
      headers: SAME_ORIGIN,
      body: { installationId: "inst-12345678", platform: "ios", providerEnvironment: "production", providerToken: validIosToken },
      env: limitedEnv,
    })
    expect(limitedRes.status).toBe(429)
    expect(limitedRes.headers.get("Retry-After")).toBe("42")

    expect((await req.human("DELETE", "/api/community/notifications/devices/inst-12345678", {
      headers: { Origin: "https://evil.test" },
      env,
    })).status).toBe(403)

    expect((await req.human("DELETE", "/api/community/notifications/devices/inst-12345678", {
      headers: SAME_ORIGIN,
      rawBody: JSON.stringify({ providerToken: validIosToken }),
      env,
    })).status).toBe(204)
    expect(m.disablePushDevice).toHaveBeenCalledOnce()
  })

  it("handles schedule CRUD routes with bot-only 403 guard before body parsing", async () => {
    const env = makeEnv()

    m.listBotsForOwner.mockResolvedValue([])
    m.listOwnerScheduleEvents.mockResolvedValue({ events: [], latestRunByEvent: {}, runsByEvent: {} })
    expect((await req.human("GET", "/api/community/schedule/events", { env })).status).toBe(200)

    expect((await req.human("POST", "/api/community/schedule/events", { rawBody: "bad-json", env })).status).toBe(403)

    m.resolveServerByNameForMember.mockResolvedValue([{ id: "s_1" }])
    m.resolveChannelByNameForMember.mockResolvedValue([{ id: "ch_1", parentChannelId: null }])
    const channelRow = { id: "ch_1", type: "text", serverId: "s_1", parentChannelId: null, parentMessageId: null }
    m.getChannel.mockResolvedValue(channelRow)
    m.getChannelForMember.mockResolvedValue(channelRow)
    m.getMessageIdentityByChannelAndSeq.mockResolvedValue({ id: "msg_1", channelId: "ch_1" })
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
    m.createScheduleEvent.mockResolvedValue({ ok: true, event: storedEvent, latestRun: null })
    m.getUsersByIds.mockResolvedValue([])

    expect((await req.bot("POST", "/api/community/schedule/events", {
      bearer: "crk_valid",
      body: { title: "Standup", startAt: "2026-12-20T10:00:00.000Z", timeZone: "UTC", sourceMessageRef: "/Studio#0042/general#1" },
      env,
    })).status).toBe(201)

    m.getScheduleEventById.mockResolvedValue({ event: storedEvent, latestRun: null })
    expect((await req.bot("GET", "/api/community/schedule/events/ev_1", { bearer: "crk_valid", env })).status).toBe(200)

    m.updateScheduleEvent.mockResolvedValue({ ok: true, event: storedEvent, latestRun: null })
    expect((await req.bot("PATCH", "/api/community/schedule/events/ev_1", {
      bearer: "crk_valid",
      body: { title: "Updated Standup" },
      env,
    })).status).toBe(200)

    m.deleteScheduleEvent.mockResolvedValue(true)
    expect((await req.bot("DELETE", "/api/community/schedule/events/ev_1", { bearer: "crk_valid", env })).status).toBe(204)
  })

  it("handles channel-ref, share-image/avatar SSRF proxy, analytics/funnel-events, diagnostics, and platform/feedback", async () => {
    const env = makeEnv()

    expect((await req.human("GET", "/api/community/channel-ref?ref=bad", { env })).status).toBe(400)

    m.getPublicProfileForViewer.mockResolvedValueOnce({ image: "https://evil.example/avatar.png" })
    expect((await req.raw("GET", "/api/community/share-image/avatar/u_bob", { headers: { Cookie: makeCookie() }, env })).status).toBe(404)

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(new Uint8Array([1, 2, 3, 4]), {
        status: 200,
        headers: { "content-type": "image/png", "content-length": "4" },
      })),
    )
    m.getPublicProfileForViewer.mockResolvedValueOnce({ image: "https://avatars.githubusercontent.com/u/123" })
    const avatarOk = await req.raw("GET", "/api/community/share-image/avatar/u_bob", { headers: { Cookie: makeCookie() }, env })
    expect(avatarOk.status).toBe(200)
    expect(avatarOk.headers.get("Content-Type")).toBe("image/png")

    const deniedFunnel = await req.human("POST", "/api/community/analytics/funnel-events?event=legacy", {
      headers: { ...SAME_ORIGIN, Cookie: `${makeCookie()}; alook_analytics_consent=v1.denied` },
      env,
    })
    expect(deniedFunnel.status).toBe(200)
    await expect(deniedFunnel.json()).resolves.toEqual({ events: [] })
    expect(m.claimPendingEvents).not.toHaveBeenCalled()

    m.claimPendingEvents.mockResolvedValue([{ id: "e1", name: "signup" }])
    const grantedFunnel = await req.human("POST", "/api/community/analytics/funnel-events?event=invited_human_joined", {
      headers: { ...SAME_ORIGIN, Cookie: `${makeCookie()}; alook_analytics_consent=v1.granted` },
      env,
    })
    expect(grantedFunnel.status).toBe(200)
    expect(m.claimPendingEvents).toHaveBeenCalledOnce()

    m.enrichUserAttribution.mockResolvedValueOnce({ updated: true })
    const attrOk = await req.human("POST", "/api/community/analytics/attribution", {
      headers: { ...SAME_ORIGIN, Cookie: `${makeCookie()}; alook_analytics_consent=v1.granted` },
      body: {
        entrySource: "web_landing",
        clientType: "web",
        signupMethod: "google",
        firstLandingPage: "/blog/openclaw",
        firstReferrerHost: "chatgpt.com",
        utmSource: "chatgpt",
        firstTouchAt: new Date().toISOString(),
      },
      env,
    })
    expect(attrOk.status).toBe(200)
    await expect(attrOk.json()).resolves.toEqual({ updated: true })
    expect(m.enrichUserAttribution).toHaveBeenCalledWith(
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

    m.enrichUserAttribution.mockResolvedValueOnce({ updated: true })
    const attrDenied = await req.human("POST", "/api/community/analytics/attribution", {
      headers: { ...SAME_ORIGIN, Cookie: `${makeCookie()}; alook_analytics_consent=v1.denied` },
      body: {
        entrySource: "web_landing",
        clientType: "web",
        firstLandingPage: "/blog/openclaw",
        firstReferrerHost: "google.com",
        utmSource: "google",
      },
      env,
    })
    expect(attrDenied.status).toBe(200)
    expect(m.enrichUserAttribution).toHaveBeenLastCalledWith(
      { kind: "primary-db" },
      expect.objectContaining({ userId: "u_alice", firstLandingPage: null, firstReferrerHost: null, utmSource: null, firstTouchAt: null }),
    )

    expect((await req.human("POST", "/api/community/analytics/attribution", {
      headers: SAME_ORIGIN,
      body: { entrySource: "invite", clientType: "web", firstLandingPage: "/c/invite/secret-token-leak" },
      env,
    })).status).toBe(400)

    m.enrichUserAttribution.mockResolvedValueOnce({ updated: true })
    const attrDegraded = await req.human("POST", "/api/community/analytics/attribution", {
      headers: SAME_ORIGIN,
      body: {
        entrySource: "web_landing",
        clientType: "web",
        firstLandingPage: "/pricing/",
        firstReferrerHost: "www.alook.ai",
        utmSource: "bad@email.com",
        firstTouchAt: "not-a-timestamp",
      },
      env,
    })
    expect(attrDegraded.status).toBe(200)
    expect(m.enrichUserAttribution).toHaveBeenLastCalledWith(
      { kind: "primary-db" },
      expect.objectContaining({ userId: "u_alice", firstLandingPage: "/pricing", firstReferrerHost: null, utmSource: null, firstTouchAt: null }),
    )

    m.recordFirstHumanMessage.mockResolvedValueOnce({ recorded: true })
    const fhmOk = await req.human("POST", "/api/community/analytics/first-human-message", {
      headers: SAME_ORIGIN,
      body: { conversationType: "dm" },
      env,
    })
    expect(fhmOk.status).toBe(200)
    await expect(fhmOk.json()).resolves.toEqual({ recorded: true })

    expect((await req.human("POST", "/api/community/analytics/first-human-message", {
      headers: SAME_ORIGIN,
      body: { conversationType: "invalid" },
      env,
    })).status).toBe(400)

    m.getDiagnosticReportForOwner.mockResolvedValue({
      id: "dbr_12345678",
      status: "pending",
      failureCode: null,
      deadlineAt: Date.now() - 1000,
      completedAt: null,
      objectExpiresAt: null,
    })
    m.timeoutPendingDiagnosticReport.mockResolvedValue({
      id: "dbr_12345678",
      status: "failed",
      failureCode: "timeout",
      deadlineAt: Date.now() - 1000,
      completedAt: Date.now(),
      objectExpiresAt: null,
    })
    const diagRes = await req.human("GET", "/api/community/diagnostics/dbr_12345678", { env })
    expect(diagRes.status).toBe(200)
    await expect(diagRes.json()).resolves.toMatchObject({
      report: { reportId: "dbr_12345678", status: "failed", failureCode: "timeout" },
    })

    expect((await req.human("POST", "/api/community/platform/feedback", { rawBody: "{}", env })).status).toBe(403)

    expect((await req.bot("POST", "/api/community/platform/feedback", {
      bearer: "crk_valid",
      body: { text: "a".repeat(11 * 1024) },
      env,
    })).status).toBe(413)

    m.submitFeedback.mockResolvedValue({ createdAt: "2026-12-14T00:00:00.000Z" })
    const okFeedback = await req.bot("POST", "/api/community/platform/feedback", {
      bearer: "crk_valid",
      body: { text: "Great DX!" },
      env,
    })
    expect(okFeedback.status).toBe(201)
    await expect(okFeedback.json()).resolves.toEqual({ kind: "bot_feedback", createdAt: "2026-12-14T00:00:00.000Z" })

    m.findActiveCredentialByBearer.mockResolvedValueOnce({ userId: "u_owner", machineId: "m_1" })
    m.getWorkThreadByChannelId.mockResolvedValueOnce({ channelId: "wt_1", ownerUserId: "u_owner", machineId: "m_1" })
    m.submitFeedback.mockClear()
    const wtFeedback = await req.raw("POST", "/api/community/platform/feedback", {
      headers: { Authorization: "Bearer cmk_valid", [WORK_THREAD_HEADER]: "wt_1" },
      body: { text: "Work Thread feedback!" },
      env,
    })
    expect(wtFeedback.status).toBe(201)
    expect(m.submitFeedback).toHaveBeenCalledWith({ kind: "primary-db" }, "u_owner", "u_owner", { text: "Work Thread feedback!" })
  })
})
