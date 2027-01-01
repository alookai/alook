import { mockMessagingKernelFromLegacyQueries } from "../../test/messaging-kernel-v2/legacy-route-mock"
import { BUSINESS_SCHEMA_VERSION, COMMUNITY_BOT_ACTOR_HEADER, COMMUNITY_CONTRACT_HEADER } from "@alook/shared"

const WORK_THREAD_HEADER = "X-Work-Thread-Id"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { ApiEnv } from "../types"
import {
  createRouteRequester,
  makeApiEnv,
  makeHumanSession,
  makeMockDbServices,
  makeRunnerKeyAuth,
  makeSignedSessionCookie,
  mockSharedDbQueries,
} from "./route-test-helpers"

const m = vi.hoisted(() => ({
  getSessionWithUserByToken: vi.fn(),
  findActiveAgentRunnerKeyByBearer: vi.fn(),
  findActiveCredentialByBearer: vi.fn(),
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
  submitUserFeedback: vi.fn(),
  getLatestUserFeedbackReply: vi.fn(),
  updateUserFeedbackReplyState: vi.fn(),
  authenticateSdkAccessCode: vi.fn(),
  listMemberUserIds: vi.fn(),
  batchResolveRefContainersAndTopLevelChannels: vi.fn(),
}))

vi.mock("../services/db", () => makeMockDbServices())

vi.mock("@alook/shared/messaging-kernel", () =>
  mockMessagingKernelFromLegacyQueries({
    communityChannel: {
      resolveChannelByNameForMember: m.resolveChannelByNameForMember,
      getChannel: m.getChannel,
      getChannelForMember: m.getChannelForMember,
      resolveChannelAccessContext: m.resolveChannelAccessContext,
    },
    communityServer: {
      getServer: m.getServer,
      resolveServerByNameForMember: m.resolveServerByNameForMember,
    },
  }),
)
vi.mock("@alook/shared/db", () =>
  mockSharedDbQueries({
    session: { getSessionWithUserByToken: m.getSessionWithUserByToken },
    communityMachine: {
      findActiveAgentRunnerKeyByBearer: m.findActiveAgentRunnerKeyByBearer,
      findActiveCredentialByBearer: m.findActiveCredentialByBearer,
      isBotOnline: m.isBotOnline,
    },
    user: { getUserInternal: m.getUserInternal, getUsersByIds: m.getUsersByIds },
    communityBot: { getBotBinding: m.getBotBinding, listBotsForOwner: m.listBotsForOwner },
    communityInvite: {
      getInviteByToken: m.getInviteByToken,
      useInvite: m.useInvite,
      revokeInvite: m.revokeInvite,
    },
    communityServer: {
      getServer: m.getServer,
      resolveServerByNameForMember: m.resolveServerByNameForMember,
    },
    communityMember: {
      countMembers: m.countMembers,
      listMembers: m.listMembers,
      getMember: m.getMember,
      listMemberUserIds: m.listMemberUserIds,
    },
    communityBan: { findBannedUserIdInServer: m.findBannedUserIdInServer },
    communityPushDevice: {
      registerPushDevice: m.registerPushDevice,
      disablePushDevice: m.disablePushDevice,
    },
    communitySchedule: {
      listOwnerScheduleEvents: m.listOwnerScheduleEvents,
      getScheduleEventById: m.getScheduleEventById,
      createScheduleEvent: m.createScheduleEvent,
      updateScheduleEvent: m.updateScheduleEvent,
      deleteScheduleEvent: m.deleteScheduleEvent,
    },
    communityChannel: {
      resolveChannelByNameForMember: m.resolveChannelByNameForMember,
      getChannel: m.getChannel,
      getChannelType: vi.fn(async () => "text"),
      getChannelForMember: m.getChannelForMember,
      resolveChannelAccessContext: m.resolveChannelAccessContext,
    },
    communityAgentInbox: { resolveUnreadNoticeChannel: vi.fn(async () => "/Studio#0042/general") },
    communityMessage: {
      getMessageIdentityByChannelAndSeq: m.getMessageIdentityByChannelAndSeq,
      getMessagesByIdsInChannels: vi.fn(async () => [{
        id: "msg_1",
        channelId: "ch_1",
        seq: 1,
        content: '<!-- c --> ||secret|| [[> #4 "ship"]] @Alice#1234 [alook-ui](x) $$a + b$$',
      }]),
    },
    communityUserProfile: { getPublicProfileForViewer: m.getPublicProfileForViewer },
    communityFunnelAnalytics: { claimPendingEvents: m.claimPendingEvents },
    productAnalytics: {
      enrichUserAttribution: m.enrichUserAttribution,
      recordFirstHumanMessage: m.recordFirstHumanMessage,
    },
    communityDiagnosticReport: {
      getDiagnosticReportForOwner: m.getDiagnosticReportForOwner,
      timeoutPendingDiagnosticReport: m.timeoutPendingDiagnosticReport,
    },
    communityFeedback: {
      submitFeedback: m.submitFeedback,
      submitUserFeedback: m.submitUserFeedback,
      getLatestUserFeedbackReply: m.getLatestUserFeedbackReply,
      updateUserFeedbackReplyState: m.updateUserFeedbackReplyState,
    },
    automation: {
      authenticateSdkAccessCode: m.authenticateSdkAccessCode,
    },
    communityBatchRefReads: {
      batchResolveRefContainersAndTopLevelChannels: m.batchResolveRefContainersAndTopLevelChannels,
    },
  }),
)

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

    const scheduleWrite = vi.fn()
    const scheduleEnv = { ...env, ANALYTICS: { writeDataPoint: scheduleWrite } as unknown as AnalyticsEngineDataset }
    expect((await req.bot("POST", "/api/community/schedule/events", {
      bearer: "crk_valid",
      body: { title: "Standup", startAt: "2026-12-20T10:00:00.000Z", timeZone: "UTC", sourceMessageRef: "/Studio#0042/general#1" },
      env: scheduleEnv,
    })).status).toBe(201)
    m.createScheduleEvent.mockResolvedValueOnce({ ok: false, reason: "limit_reached" })
    expect((await req.bot("POST", "/api/community/schedule/events", {
      bearer: "crk_valid",
      body: { title: "Standup 2", startAt: "2026-12-20T11:00:00.000Z", timeZone: "UTC", sourceMessageRef: "/Studio#0042/general#1" },
      env: scheduleEnv,
    })).status).toBe(409)
    expect(
      scheduleWrite.mock.calls.map((c) => c[0].blobs).filter((b) => b[1] === "schedule.create"),
    ).toEqual([
      ["operation", "schedule.create", "u_owner", "api", "server", expect.any(String), "schedule", "schedule_create", "ok", "", ""],
      ["operation", "schedule.create", "u_owner", "api", "server", expect.any(String), "schedule", "schedule_create", "error", "schedule_limit_reached", ""],
    ])

    m.getScheduleEventById.mockResolvedValue({ event: storedEvent, latestRun: null })
    const getEventRes = await req.bot("GET", "/api/community/schedule/events/ev_1", { bearer: "crk_valid", env })
    expect(getEventRes.status).toBe(200)
    const getEventBody = (await getEventRes.json()) as { event: { sourceMessage: { preview: string | null } } }
    expect(getEventBody.event.sourceMessage.preview).toBe("[Spoiler] “ship” @Alice Math: a + b")

    m.updateScheduleEvent.mockResolvedValue({ ok: true, event: storedEvent, latestRun: null })
    expect((await req.bot("PATCH", "/api/community/schedule/events/ev_1", {
      bearer: "crk_valid",
      body: { title: "Updated Standup" },
      env,
    })).status).toBe(200)

    m.deleteScheduleEvent.mockResolvedValue(true)
    expect((await req.bot("DELETE", "/api/community/schedule/events/ev_1", { bearer: "crk_valid", env })).status).toBe(204)

    // Cross-bot isolation: Bot A (b_1) cannot PATCH (title/description/startAt/ack) or DELETE Bot B's (b_2) schedule
    const otherBotEvent = {
      ...storedEvent,
      id: "ev_b2",
      createdByUserId: "b_2",
      title: "Private Ops",
      description: "Secret private prompt instructions",
      sourceChannelId: "ch_private",
      sourceMessageId: "msg_private",
    }
    const otherBotRun = {
      id: "run_b2",
      ownerUserId: "u_owner",
      eventId: "ev_b2",
      eventVersion: 1,
      botUserId: "b_2",
      scheduledAtMs: storedEvent.startAtMs,
      sourceMessageId: "msg_private",
      sourceChannelId: "ch_private",
      titleSnapshot: "Private Ops",
      descriptionSnapshot: "Secret private prompt instructions",
      status: "completed",
      lastError: null,
      ackedAtMs: storedEvent.startAtMs + 60_000,
      ackResult: "Secret execution output",
      createdAtMs: storedEvent.startAtMs,
      updatedAtMs: storedEvent.startAtMs + 60_000,
    }
    m.getScheduleEventById.mockResolvedValue({ event: otherBotEvent, latestRun: otherBotRun })
    m.updateScheduleEvent.mockResolvedValue({
      ok: false,
      code: "forbidden",
      error: "only the creator bot can modify this schedule event",
    })
    m.updateScheduleEvent.mockClear()
    m.deleteScheduleEvent.mockClear()

    for (const payload of [
      { title: "Hijacked" },
      { description: "Injected prompt", startAt: "2026-12-20T09:00:00.000Z" },
      { ack: true, ackResult: "Forged ack" },
    ]) {
      const patchCross = await req.bot("PATCH", "/api/community/schedule/events/ev_b2", {
        bearer: "crk_valid",
        body: payload,
        env,
      })
      expect(patchCross.status).toBe(403)
    }
    expect(m.updateScheduleEvent).toHaveBeenCalledWith(
      expect.anything(),
      "u_owner",
      "ev_b2",
      expect.objectContaining({ createdByUserId: "b_1" }),
    )
    m.updateScheduleEvent.mockClear()
    const patchCrossRef = await req.bot("PATCH", "/api/community/schedule/events/ev_b2", {
      bearer: "crk_valid",
      body: { sourceMessageRef: "/Studio#0042/general#1" },
      env,
    })
    expect(patchCrossRef.status).toBe(403)
    expect(m.updateScheduleEvent).not.toHaveBeenCalled()

    const delCross = await req.bot("DELETE", "/api/community/schedule/events/ev_b2", { bearer: "crk_valid", env })
    expect(delCross.status).toBe(403)
    expect(m.deleteScheduleEvent).not.toHaveBeenCalled()

    // Cross-bot GET redaction: inaccessible cross-bot event redacts description, lastExecution.ackResult, and occurrences[].ackResult
    const sharedOtherBotEvent = {
      ...otherBotEvent,
      id: "ev_b2_shared",
      description: "Shared channel instructions",
      sourceChannelId: "ch_1",
      sourceMessageId: "msg_1",
    }
    const sharedOtherBotRun = { ...otherBotRun, id: "run_b2_shared", eventId: "ev_b2_shared", sourceChannelId: "ch_1", sourceMessageId: "msg_1", ackResult: "Shared output" }
    const ownEvent = { ...storedEvent, description: "Own bot instructions" }
    m.getChannel.mockImplementation(async (_db: unknown, id: string) =>
      id === "ch_1" ? channelRow : { id, type: "text", serverId: "s_priv", parentChannelId: null, parentMessageId: null },
    )
    m.getChannelForMember.mockImplementation(async (_db: unknown, id: string) => (id === "ch_1" ? channelRow : null))
    m.listOwnerScheduleEvents.mockResolvedValue({
      events: [ownEvent, otherBotEvent, sharedOtherBotEvent],
      latestRunByEvent: { ev_1: null, ev_b2: otherBotRun, ev_b2_shared: sharedOtherBotRun },
      runsByEvent: { ev_1: [], ev_b2: [otherBotRun], ev_b2_shared: [sharedOtherBotRun] },
    })

    const botListRes = await req.bot(
      "GET",
      "/api/community/schedule/events?from=2026-12-19T00:00:00.000Z&to=2026-12-22T00:00:00.000Z",
      { bearer: "crk_valid", env },
    )
    expect(botListRes.status).toBe(200)
    const botListBody = (await botListRes.json()) as {
      events: Array<{ id: string; description: string; lastExecution: { ackResult: string | null } | null }>
      occurrences: Array<{ eventId: string; ackResult?: string | null }>
    }
    const redactedEv = botListBody.events.find((e) => e.id === "ev_b2")
    expect(redactedEv?.description).toBe("")
    expect(redactedEv?.lastExecution?.ackResult).toBeNull()
    expect(botListBody.occurrences.find((o) => o.eventId === "ev_b2")?.ackResult).toBeUndefined()
    expect(botListBody.events.find((e) => e.id === "ev_1")?.description).toBe("Own bot instructions")
    expect(botListBody.events.find((e) => e.id === "ev_b2_shared")?.description).toBe("Shared channel instructions")
    expect(botListBody.events.find((e) => e.id === "ev_b2_shared")?.lastExecution?.ackResult).toBe("Shared output")
    expect(botListBody.occurrences.find((o) => o.eventId === "ev_b2_shared")?.ackResult).toBe("Shared output")

    const botGetOneRes = await req.bot("GET", "/api/community/schedule/events/ev_b2", { bearer: "crk_valid", env })
    expect(botGetOneRes.status).toBe(200)
    const botGetOneBody = (await botGetOneRes.json()) as { event: { description: string; lastExecution: { ackResult: string | null } | null } }
    expect(botGetOneBody.event.description).toBe("")
    expect(botGetOneBody.event.lastExecution?.ackResult).toBeNull()

    // Human owner still sees full description & ackResult even when sourceChannelId is inaccessible
    const humanListRes = await req.human(
      "GET",
      "/api/community/schedule/events?from=2026-12-19T00:00:00.000Z&to=2026-12-22T00:00:00.000Z",
      { env },
    )
    expect(humanListRes.status).toBe(200)
    const humanListBody = (await humanListRes.json()) as {
      events: Array<{ id: string; description: string; lastExecution: { ackResult: string | null } | null }>
      occurrences: Array<{ eventId: string; ackResult?: string | null }>
    }
    expect(humanListBody.events.find((e) => e.id === "ev_b2")?.description).toBe("Secret private prompt instructions")
    expect(humanListBody.events.find((e) => e.id === "ev_b2")?.lastExecution?.ackResult).toBe("Secret execution output")
    expect(humanListBody.occurrences.find((o) => o.eventId === "ev_b2")?.ackResult).toBe("Secret execution output")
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

    for (const dupConsent of [
      "alook_analytics_consent=v1.denied; alook_analytics_consent=v1.granted",
      "alook_analytics_consent=v1.granted; alook_analytics_consent=v1.denied",
      "alook_analytics_consent=v1.denied; alook_analytics_consent=%E0%A4%A",
      "alook_analytics_consent=%E0%A4%A; alook_analytics_consent=v1.denied",
    ]) {
      m.enrichUserAttribution.mockResolvedValueOnce({ updated: true })
      const dupRes = await req.human("POST", "/api/community/analytics/attribution", {
        headers: { ...SAME_ORIGIN, Cookie: `${makeCookie()}; ${dupConsent}` },
        body: {
          entrySource: "web_landing",
          clientType: "web",
          firstLandingPage: "/blog/openclaw",
          firstReferrerHost: "google.com",
          utmSource: "google",
        },
        env,
      })
      expect(dupRes.status).toBe(200)
      expect(m.enrichUserAttribution).toHaveBeenLastCalledWith(
        { kind: "primary-db" },
        expect.objectContaining({
          userId: "u_alice",
          firstLandingPage: null,
          firstReferrerHost: null,
          utmSource: null,
          firstTouchAt: null,
        }),
      )
    }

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

    m.submitFeedback.mockClear()
    const wtFeedback = await req.raw("POST", "/api/community/platform/feedback", {
      headers: { Authorization: "Bearer cmk_valid", [WORK_THREAD_HEADER]: "wt_1" },
      body: { text: "Machine credential feedback rejected" },
      env,
    })
    expect(wtFeedback.status).toBe(403)
    expect(m.submitFeedback).not.toHaveBeenCalled()
  })

  it("handles human-only POST /api/community/platform/user-feedback with auth, size, validation, and rate limits", async () => {
    const env = makeEnv()

    expect((await req.raw("POST", "/api/community/platform/user-feedback", {
      headers: { [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION) },
      body: { text: "Unauthenticated feedback" },
      env,
    })).status).toBe(401)

    expect((await req.bot("POST", "/api/community/platform/user-feedback", {
      bearer: "crk_valid",
      body: { text: "Bot feedback rejected" },
      env,
    })).status).toBe(403)

    expect((await req.raw("POST", "/api/community/platform/user-feedback", {
      headers: { Authorization: "Bearer cmk_valid", [WORK_THREAD_HEADER]: "wt_1" },
      body: { text: "Machine feedback rejected" },
      env,
    })).status).toBe(403)

    m.authenticateSdkAccessCode.mockResolvedValueOnce({
      codeId: "code_rw",
      userId: "u_alice",
      email: "alice@example.test",
      name: "Alice",
      discriminator: "0001",
      expiresAt: null,
      canRead: true,
      canWrite: true,
    })
    expect((await req.raw("POST", "/api/community/platform/user-feedback", {
      headers: {
        Authorization: `Bearer aac_${"a".repeat(64)}`,
        [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
      },
      body: { text: "SDK access code rejected" },
      env,
    })).status).toBe(403)

    expect((await req.human("POST", "/api/community/platform/user-feedback", {
      headers: { [COMMUNITY_BOT_ACTOR_HEADER]: "b_1" },
      body: { text: "Delegated bot rejected" },
      env,
    })).status).toBe(403)

    expect((await req.human("POST", "/api/community/platform/user-feedback", {
      body: { text: "   " },
      env,
    })).status).toBe(400)

    expect((await req.human("POST", "/api/community/platform/user-feedback", {
      body: { text: "Valid", userId: "u_other" },
      env,
    })).status).toBe(400)

    expect((await req.human("POST", "/api/community/platform/user-feedback", {
      body: { text: "a".repeat(11 * 1024) },
      env,
    })).status).toBe(413)

    expect((await req.human("POST", "/api/community/platform/user-feedback", {
      rawBody: "x".repeat(70 * 1024),
      env,
    })).status).toBe(413)

    const limitedEnv = makeEnv({
      WS_DO_WORKER: {
        fetch: async () => Response.json({ allowed: false, retryAfterSec: 120 }),
      } as unknown as Fetcher,
    })
    const limitedRes = await req.human("POST", "/api/community/platform/user-feedback", {
      body: { text: "Rate limited" },
      env: limitedEnv,
    })
    expect(limitedRes.status).toBe(429)
    expect(limitedRes.headers.get("Retry-After")).toBe("120")
    await expect(limitedRes.json()).resolves.toMatchObject({
      error: {
        code: "rate_limited",
        message: "Feedback limit reached (10 submissions per hour)",
      },
    })

    expect(m.submitUserFeedback).not.toHaveBeenCalled()

    m.submitUserFeedback.mockResolvedValue({ createdAt: "2026-12-29T12:00:00.000Z" })
    const okRes = await req.human("POST", "/api/community/platform/user-feedback", {
      body: { text: "Love the calm rail!" },
      env,
    })
    expect(okRes.status).toBe(201)
    await expect(okRes.json()).resolves.toEqual({
      kind: "user_feedback",
      createdAt: "2026-12-29T12:00:00.000Z",
    })
    expect(m.submitUserFeedback).toHaveBeenCalledWith(
      { kind: "primary-db" },
      "u_alice",
      { text: "Love the calm rail!" },
    )
  })

  it("emits canonical codes across channel-ref, share-image, analytics, and diagnostics", async () => {
    const env = makeEnv()

    const badRef = await req.human("GET", "/api/community/channel-ref?ref=bad", { env })
    expect(badRef.status).toBe(400)
    await expect(badRef.json()).resolves.toMatchObject({
      error: { domainCode: "invalid_channel_ref" },
    })

    m.batchResolveRefContainersAndTopLevelChannels.mockResolvedValueOnce({
      servers: [],
      groups: [],
      topLevelChannels: [],
    })
    const missingRef = await req.human("GET", "/api/community/channel-ref?ref=%2FGhost%230001%2Fgen", { env })
    expect(missingRef.status).toBe(404)
    await expect(missingRef.json()).resolves.toMatchObject({
      error: { domainCode: "channel_ref_not_found" },
    })

    m.getPublicProfileForViewer.mockResolvedValueOnce(null)
    const noExtAvatar = await req.human("GET", "/api/community/share-image/avatar/u_bob", { env })
    expect(noExtAvatar.status).toBe(404)
    await expect(noExtAvatar.json()).resolves.toMatchObject({
      error: { domainCode: "external_avatar_not_found" },
    })

    m.getPublicProfileForViewer.mockResolvedValueOnce({
      id: "u_bob",
      image: "https://lh3.googleusercontent.com/a/test",
    })
    vi.stubGlobal("fetch", vi.fn(async () => new Response("bad", { status: 500 })))
    const fetchFailed = await req.human("GET", "/api/community/share-image/avatar/u_bob", { env })
    expect(fetchFailed.status).toBe(502)
    await expect(fetchFailed.json()).resolves.toMatchObject({
      error: { domainCode: "external_avatar_fetch_failed" },
    })

    const badScope = await req.human("POST", "/api/community/analytics/funnel-events?event=unknown", {
      headers: SAME_ORIGIN,
      env,
    })
    expect(badScope.status).toBe(400)
    await expect(badScope.json()).resolves.toMatchObject({
      error: { domainCode: "invalid_event_scope" },
    })

    const bigAttr = await req.human("POST", "/api/community/analytics/attribution", {
      headers: SAME_ORIGIN,
      rawBody: "x".repeat(5000),
      env,
    })
    expect(bigAttr.status).toBe(413)
    await expect(bigAttr.json()).resolves.toMatchObject({
      error: { domainCode: "payload_too_large" },
    })

    const badAttr = await req.human("POST", "/api/community/analytics/attribution", {
      headers: SAME_ORIGIN,
      body: { entrySource: "invalid_source" },
      env,
    })
    expect(badAttr.status).toBe(400)
    await expect(badAttr.json()).resolves.toMatchObject({
      error: { domainCode: "invalid_attribution_payload" },
    })

    const bigFunnel = await req.human("POST", "/api/community/analytics/first-human-message", {
      headers: SAME_ORIGIN,
      rawBody: "x".repeat(600),
      env,
    })
    expect(bigFunnel.status).toBe(413)
    await expect(bigFunnel.json()).resolves.toMatchObject({
      error: { domainCode: "payload_too_large" },
    })

    const badFunnel = await req.human("POST", "/api/community/analytics/first-human-message", {
      headers: SAME_ORIGIN,
      body: { conversationType: "invalid" },
      env,
    })
    expect(badFunnel.status).toBe(400)
    await expect(badFunnel.json()).resolves.toMatchObject({
      error: { domainCode: "invalid_funnel_payload" },
    })

    const badDiagId = await req.human("GET", "/api/community/diagnostics/not-valid!", { env })
    expect(badDiagId.status).toBe(400)
    await expect(badDiagId.json()).resolves.toMatchObject({
      error: { domainCode: "invalid_diagnostic_report_id" },
    })

    m.getDiagnosticReportForOwner.mockResolvedValueOnce(null)
    const missingDiag = await req.human("GET", "/api/community/diagnostics/dbr_12345678", { env })
    expect(missingDiag.status).toBe(404)
    await expect(missingDiag.json()).resolves.toMatchObject({
      error: { domainCode: "diagnostic_report_not_found" },
    })

    m.getDiagnosticReportForOwner
      .mockResolvedValueOnce({ id: "dbr_12345678", status: "pending", deadlineAt: 1 })
      .mockResolvedValueOnce(null)
    m.timeoutPendingDiagnosticReport.mockResolvedValueOnce(null)
    const expiredMissingDiag = await req.human("GET", "/api/community/diagnostics/dbr_12345678", {
      env,
    })
    expect(expiredMissingDiag.status).toBe(404)
    await expect(expiredMissingDiag.json()).resolves.toMatchObject({
      error: { domainCode: "diagnostic_report_not_found" },
    })
  })

  it("handles human-only user feedback reply latest lookup and state routes", async () => {
    const env = makeEnv()

    // Bots are rejected with 403 across all human feedback reply routes
    expect((await req.bot("GET", "/api/community/platform/user-feedback/latest-reply", { env })).status).toBe(403)
    expect((await req.bot("POST", "/api/community/platform/user-feedback/reply-state", {
      body: { id: "fb_1", action: "read" },
      env,
    })).status).toBe(403)

    // GET latest-reply uses read replica DB and returns Cache-Control: no-store
    const reply = {
      id: "fb_1",
      feedbackText: "Add search in thread",
      replyText: "Shipped in v27.1!",
      repliedAt: "2027-01-01T12:00:00.000Z",
      unread: true,
    }
    m.getLatestUserFeedbackReply.mockResolvedValueOnce(reply)
    const latestRes = await req.human("GET", "/api/community/platform/user-feedback/latest-reply", { env })
    expect(latestRes.status).toBe(200)
    expect(latestRes.headers.get("Cache-Control")).toContain("no-store")
    await expect(latestRes.json()).resolves.toEqual({ reply })
    expect(m.getLatestUserFeedbackReply).toHaveBeenCalledWith({ kind: "read-db" }, "u_alice")

    // Invalid & oversized reply-state payloads rejected
    expect((await req.human("POST", "/api/community/platform/user-feedback/reply-state", {
      body: { id: "", action: "read" },
      env,
    })).status).toBe(400)
    expect((await req.human("POST", "/api/community/platform/user-feedback/reply-state", {
      body: { id: "fb_1", action: "archive" },
      env,
    })).status).toBe(400)
    expect((await req.human("POST", "/api/community/platform/user-feedback/reply-state", {
      rawBody: "x".repeat(600),
      env,
    })).status).toBe(413)
    expect((await req.human("POST", "/api/community/platform/user-feedback/reply-state", {
      body: { id: "fb_1", action: "dismiss", extra: true },
      env,
    })).status).toBe(400)

    // Valid read and dismiss actions scope strictly to gate.human.userId on primary DB
    m.updateUserFeedbackReplyState.mockResolvedValueOnce({ updated: true })
    const readRes = await req.human("POST", "/api/community/platform/user-feedback/reply-state", {
      body: { id: "fb_1", action: "read" },
      env,
    })
    expect(readRes.status).toBe(200)
    await expect(readRes.json()).resolves.toEqual({ ok: true, updated: true })
    expect(m.updateUserFeedbackReplyState).toHaveBeenCalledWith({ kind: "primary-db" }, "u_alice", "fb_1", "read")

    m.updateUserFeedbackReplyState.mockResolvedValueOnce({ updated: true })
    const dismissRes = await req.human("POST", "/api/community/platform/user-feedback/reply-state", {
      body: { id: "fb_1", action: "dismiss" },
      env,
    })
    expect(dismissRes.status).toBe(200)
    await expect(dismissRes.json()).resolves.toEqual({ ok: true, updated: true })
    expect(m.updateUserFeedbackReplyState).toHaveBeenCalledWith({ kind: "primary-db" }, "u_alice", "fb_1", "dismiss")
  })
})
