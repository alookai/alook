import { COMMUNITY_BOT_ACTOR_HEADER } from "@alook/shared"
import { mockMessagingKernelFromLegacyQueries } from "../../../test/messaging-kernel-v2/legacy-route-mock"
import { generateKeyPairSync } from "node:crypto"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  generateAppleClientSecret,
  resolveAppleAuthConfig,
} from "../../services/account-deletion-providers"
import type { ApiEnv } from "../../types"
import {
  createRouteRequester,
  makeApiEnv,
  makeHumanSession,
  makeMockDbServices,
  makeRunnerKeyAuth,
  mockSharedDbQueries,
} from "../route-test-helpers"

vi.mock("../../services/db", () => makeMockDbServices())

const q = vi.hoisted(() => ({
  session: {
    getSessionWithUserByToken: vi.fn(),
  },
  communityMachine: {
    findActiveAgentRunnerKeyByBearer: vi.fn(),
  },
  user: {
    getUserInternal: vi.fn(),
  },
  communityBot: {
    getBotBinding: vi.fn(),
  },
  communityUserProfile: {
    getNotifyBotMemoryUpdates: vi.fn(),
    setNotifyBotMemoryUpdates: vi.fn(),
  },
  communityNotificationSetting: {
    getSettings: vi.fn(),
    setChannelLevel: vi.fn(),
    removeChannelOverride: vi.fn(),
    setServerLevel: vi.fn(),
    removeServerOverride: vi.fn(),
  },
  communityNotificationEligibility: {
    loadUserNotificationSettingLookup: vi.fn(),
  },
  communityChannel: {
    getChannel: vi.fn(),
    getChannelForMember: vi.fn(),
    resolveChannelByNameForMember: vi.fn(),
  },
  communityMember: {
    getMember: vi.fn(),
    listServerIdsForUsers: vi.fn(),
  },
  communityFriendship: {
    listDirectPresencePeersForUsers: vi.fn(),
  },
  communityServer: {
    resolveServerByNameForMember: vi.fn(),
  },
  accountDeletion: {
    upsertDeletionChallenge: vi.fn(),
    deleteDeletionChallengeIfMatches: vi.fn(),
    takeDeletionChallenge: vi.fn(),
    restoreDeletionChallenge: vi.fn(),
    beginAccountDeletion: vi.fn(),
    getAccountDeletionSnapshot: vi.fn(),
    deleteAccountRows: vi.fn(),
    listAccountOwnedBotIds: vi.fn(),
    listAccountGroupDmChannelsByUser: vi.fn(),
  },
  billing: {
    getBilling: vi.fn(),
  },
  communityPushDevice: {
    disablePushDevice: vi.fn(),
  },
  communityMeme: {
    listOwnedMemeMediaKeysForAccount: vi.fn(),
  },
  reliability: {
    findReferencedAttachmentMediaKeys: vi.fn(),
  },
}))

vi.mock("@alook/shared/messaging-kernel", () => mockMessagingKernelFromLegacyQueries(q))
vi.mock("@alook/shared/db", () => mockSharedDbQueries(q))

import { app } from "../../app"

const SECRET = "notif-deletion-secret"

function makeEnv(overrides: Partial<ApiEnv> = {}): ApiEnv {
  const emptyR2 = () => ({
    list: vi.fn(async () => ({ objects: [], truncated: false })),
    delete: vi.fn(async () => undefined),
  }) as unknown as R2Bucket
  return makeApiEnv(SECRET, {
    overrides: {
      EMAIL_BUCKET: {} as R2Bucket,
      COMMUNITY_MEDIA: emptyR2(),
      BUG_REPORTS: emptyR2(),
      EMAIL_WORKER: { fetch: vi.fn(async () => Response.json({ ok: true })) } as unknown as Fetcher,
      TASK_QUEUE: { send: vi.fn() } as unknown as Queue,
      CACHE_KV: {} as KVNamespace,
      ...overrides,
    },
  })
}

const req = createRouteRequester(app, SECRET, { token: "tok_nd", makeEnv: () => makeEnv() })

function makeDeletionSnapshot(overrides: Record<string, unknown> = {}) {
  return {
    identity: { id: "u_alice", email: "alice@example.test", isBot: false, avatarObjectKey: null },
    identities: [{ id: "u_alice", email: "alice@example.test", isBot: false, avatarObjectKey: null }],
    providers: [],
    machineDoNames: [],
    machineCredentials: [],
    botBindings: [],
    ownedServers: [],
    readStateUserIds: [],
    media: { communityExactKeys: [], communityPrefixes: [], bugReportExactKeys: [], bugReportPrefixes: [] },
    ...overrides,
  }
}

describe("community/users notifications & account deletion routes", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    q.session.getSessionWithUserByToken.mockResolvedValue(
      makeHumanSession({ userId: "u_alice", email: "alice@example.test" }),
    )
    q.communityMeme.listOwnedMemeMediaKeysForAccount.mockResolvedValue([])
    q.reliability.findReferencedAttachmentMediaKeys.mockResolvedValue(new Set())
    q.accountDeletion.listAccountOwnedBotIds.mockResolvedValue([])
    q.accountDeletion.listAccountGroupDmChannelsByUser.mockResolvedValue(new Map())
    q.communityMember.listServerIdsForUsers.mockResolvedValue(new Map())
    q.communityFriendship.listDirectPresencePeersForUsers.mockResolvedValue(new Map())
    q.communityMachine.findActiveAgentRunnerKeyByBearer.mockResolvedValue(
      makeRunnerKeyAuth({ userId: "u_owner", agentId: "b_1" }),
    )
    q.user.getUserInternal.mockResolvedValue({ id: "b_1", isBot: true, deletedAt: null })
    q.communityBot.getBotBinding.mockResolvedValue({ machineId: "m_1", isActive: true })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it("handles GET /me/notifications and PUT/DELETE channel & server overrides for human and bot", async () => {
    const env = makeEnv()

    q.communityNotificationSetting.getSettings.mockResolvedValue([
      { id: "n_1", userId: "u_alice", serverId: "s_1", channelId: null, level: "mentions" },
    ])
    const getNotifs = await req.human("GET", "/api/community/users/me/notifications", { env })
    expect(getNotifs.status).toBe(200)
    await expect(getNotifs.json()).resolves.toEqual([
      { id: "n_1", userId: "u_alice", serverId: "s_1", channelId: null, level: "mentions" },
    ])
    expect((await req.bot("GET", "/api/community/users/me/notifications", { bearer: "crk_valid", env })).status).toBe(403)
    expect(
      (
        await req.bot("PUT", "/api/community/users/me/notifications/channel/ch_1", {
          bearer: "crk_valid",
          headers: { "Content-Type": "application/json" },
          rawBody: "not-json",
          env,
        })
      ).status,
    ).toBe(403)

    q.communityChannel.getChannel.mockResolvedValue({ id: "ch_1", type: "text", serverId: "s_1", parentChannelId: null })
    q.communityChannel.getChannelForMember.mockResolvedValue({ id: "ch_1", type: "text", serverId: "s_1", parentChannelId: null })
    q.communityNotificationSetting.setChannelLevel.mockResolvedValue({ setting: { channelId: "ch_1", level: "mentions" }, readStateRevision: 5 })
    expect(
      (await req.human("PUT", "/api/community/users/me/notifications/channel/ch_1", { body: { level: "mentions" }, env })).status,
    ).toBe(200)

    q.communityNotificationSetting.removeChannelOverride.mockResolvedValue({ setting: { id: "ov1" }, readStateRevision: 6 })
    expect((await req.human("DELETE", "/api/community/users/me/notifications/channel/ch_1", { env })).status).toBe(204)

    q.communityMember.getMember.mockResolvedValue({ id: "mem_1", role: "member" })
    q.communityNotificationSetting.setServerLevel.mockResolvedValue({ setting: { serverId: "s_1", level: "nothing" }, readStateRevision: 7 })
    expect(
      (await req.human("PUT", "/api/community/users/me/notifications/server/s_1", { body: { level: "nothing" }, env })).status,
    ).toBe(200)

    q.communityNotificationSetting.removeServerOverride.mockResolvedValue({ setting: { id: "ov2" }, readStateRevision: 8 })
    const delServer = await req.human("DELETE", "/api/community/users/me/notifications/server/s_1", { env })
    expect(delServer.status).toBe(200)
    await expect(delServer.json()).resolves.toEqual({ ok: true, deleted: true })

    q.communityServer.resolveServerByNameForMember.mockResolvedValue([{ id: "s_1" }])
    q.communityNotificationEligibility.loadUserNotificationSettingLookup.mockResolvedValue({
      byServerId: new Map([["s_1", "mentions"]]),
      byChannelId: new Map(),
      serverDefaultByServerId: new Map([["s_1", "all"]]),
    })
    const botPutServer = await req.bot(
      "PUT",
      "/api/community/users/me/notifications/server/resolve?server=Studio%230042",
      { bearer: "crk_valid", body: { level: "mentions" }, env },
    )
    expect(botPutServer.status).toBe(200)
    await expect(botPutServer.json()).resolves.toMatchObject({
      target: "/Studio#0042",
      scope: "server",
      override: "mentions",
    })
  })

  it("handles GET and PATCH /me/notifications/preferences with human-only 403, validation, primary DB write, and WAE telemetry", async () => {
    const writeDataPoint = vi.fn()
    const env = makeEnv({ ANALYTICS: { writeDataPoint } as unknown as AnalyticsEngineDataset })

    q.communityUserProfile.getNotifyBotMemoryUpdates.mockResolvedValueOnce(true)
    const getDefault = await req.human("GET", "/api/community/users/me/notifications/preferences", { env })
    expect(getDefault.status).toBe(200)
    await expect(getDefault.json()).resolves.toEqual({ notifyBotMemoryUpdates: true })
    expect(q.communityUserProfile.getNotifyBotMemoryUpdates).toHaveBeenCalledWith(expect.anything(), "u_alice")

    expect(
      (await req.bot("GET", "/api/community/users/me/notifications/preferences", { bearer: "crk_valid", env })).status,
    ).toBe(403)
    expect(
      (
        await req.bot("PATCH", "/api/community/users/me/notifications/preferences", {
          bearer: "crk_valid",
          body: { notifyBotMemoryUpdates: false },
          env,
        })
      ).status,
    ).toBe(403)

    expect(
      (
        await req.human("GET", "/api/community/users/me/notifications/preferences", {
          headers: { [COMMUNITY_BOT_ACTOR_HEADER]: "b_1" },
          env,
        })
      ).status,
    ).toBe(403)
    expect(
      (
        await req.human("PATCH", "/api/community/users/me/notifications/preferences", {
          headers: { [COMMUNITY_BOT_ACTOR_HEADER]: "b_1" },
          body: { notifyBotMemoryUpdates: false },
          env,
        })
      ).status,
    ).toBe(403)

    expect(
      (
        await req.human("PATCH", "/api/community/users/me/notifications/preferences", {
          headers: { "Content-Type": "application/json" },
          rawBody: "not-json",
          env,
        })
      ).status,
    ).toBe(400)
    expect(
      (
        await req.human("PATCH", "/api/community/users/me/notifications/preferences", {
          body: { notifyBotMemoryUpdates: "false" },
          env,
        })
      ).status,
    ).toBe(400)

    q.communityUserProfile.setNotifyBotMemoryUpdates.mockResolvedValueOnce({ notifyBotMemoryUpdates: false })
    const disableRes = await req.human("PATCH", "/api/community/users/me/notifications/preferences", {
      body: { notifyBotMemoryUpdates: false },
      env,
    })
    expect(disableRes.status).toBe(200)
    await expect(disableRes.json()).resolves.toEqual({ notifyBotMemoryUpdates: false })
    expect(q.communityUserProfile.setNotifyBotMemoryUpdates).toHaveBeenCalledWith(expect.anything(), "u_alice", false)
    expect(writeDataPoint).toHaveBeenCalledWith(expect.objectContaining({
      blobs: expect.arrayContaining([
        "feature",
        "settings.bot_memory_notifications.toggle",
        "u_alice",
        "user_settings",
        "disabled",
        "ok",
      ]),
    }))

    q.communityUserProfile.setNotifyBotMemoryUpdates.mockResolvedValueOnce({ notifyBotMemoryUpdates: true })
    const enableRes = await req.human("PATCH", "/api/community/users/me/notifications/preferences", {
      body: { notifyBotMemoryUpdates: true },
      env,
    })
    expect(enableRes.status).toBe(200)
    await expect(enableRes.json()).resolves.toEqual({ notifyBotMemoryUpdates: true })
    expect(writeDataPoint).toHaveBeenCalledWith(expect.objectContaining({
      blobs: expect.arrayContaining([
        "feature",
        "settings.bot_memory_notifications.toggle",
        "u_alice",
        "user_settings",
        "enabled",
        "ok",
      ]),
    }))
  })

  it("handles POST /me/account-deletion/code rate-limit, send success, and rollback on email failure", async () => {
    q.accountDeletion.upsertDeletionChallenge.mockImplementation(async (_db, input) => input)
    const postCode = (env: ApiEnv) =>
      req.human("POST", "/api/community/users/me/account-deletion/code", {
        headers: { Origin: "https://alook.ai" },
        env,
      })

    const sentRes = await postCode(makeEnv())
    expect(sentRes.status).toBe(200)
    await expect(sentRes.json()).resolves.toMatchObject({ ok: true, expires_in: 300 })

    const limitedRes = await postCode(
      makeEnv({
        WS_DO_WORKER: { fetch: vi.fn(async () => Response.json({ allowed: false, retryAfterSec: 45 })) } as unknown as Fetcher,
      }),
    )
    expect(limitedRes.status).toBe(429)
    expect(limitedRes.headers.get("Retry-After")).toBe("45")

    const failRes = await postCode(
      makeEnv({
        EMAIL_WORKER: { fetch: vi.fn(async () => new Response("smtp down", { status: 500 })) } as unknown as Fetcher,
      }),
    )
    expect(failRes.status).toBe(503)
    expect(q.accountDeletion.deleteDeletionChallengeIfMatches).toHaveBeenCalledOnce()
  })

  it("handles POST /me/account-deletion OTP validation, Stripe + OAuth + R2 deletion, cookie clear, and WebCrypto ES256 Apple JWT", async () => {
    const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" })
    const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString()
    const appleState = resolveAppleAuthConfig({
      APPLE_CLIENT_ID: "ai.alook.app",
      APPLE_TEAM_ID: "TEAM123456",
      APPLE_KEY_ID: "KEY1234567",
      APPLE_PRIVATE_KEY: pem,
    })
    expect(appleState.enabled).toBe(true)
    if (appleState.enabled) {
      expect((await generateAppleClientSecret(appleState.config, 1_700_000_000)).split(".")).toHaveLength(3)
    }

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.includes("/checkout/sessions/cs_open/expire")) {
        return Response.json({ id: "cs_open", status: "expired", livemode: false })
      }
      if (url.includes("/checkout/sessions/cs_open")) {
        return Response.json({ id: "cs_open", status: "open", livemode: false, customer: "cus_1", metadata: { alook_attempt_id: "att_1" } })
      }
      if (url.includes("/customers/cus_1")) {
        return Response.json({ id: "cus_1", livemode: false, metadata: { alook_user_id: "u_alice" } })
      }
      if (url.includes("/subscriptions?")) {
        return Response.json({
          data: [{ id: "sub_1", status: "active", livemode: false, customer: "cus_1", metadata: { alook_user_id: "u_alice" } }],
          has_more: false,
        })
      }
      if (url.includes("/subscriptions/sub_1")) {
        return Response.json({
          id: "sub_1",
          status: init?.method === "DELETE" ? "canceled" : "active",
          livemode: false,
          customer: "cus_1",
          metadata: { alook_user_id: "u_alice" },
        })
      }
      return Response.json({ ok: true })
    })
    vi.stubGlobal("fetch", fetchMock)

    const env = makeEnv({
      STRIPE_SECRET_KEY: "sk_test_fixture",
      RESEND_API_KEY: "re_test_key",
      APPLE_CLIENT_ID: "ai.alook.app",
      APPLE_TEAM_ID: "TEAM123456",
      APPLE_KEY_ID: "KEY1234567",
      APPLE_PRIVATE_KEY: pem,
    })

    const badBody = await req.human("POST", "/api/community/users/me/account-deletion", {
      headers: { Origin: "https://alook.ai" },
      body: { otp: "abc" },
      env,
    })
    expect(badBody.status).toBe(400)

    q.accountDeletion.takeDeletionChallenge.mockResolvedValue({
      id: "ch_1",
      identifier: "account-deletion-otp:u_alice:alice@example.test",
      value: "123456:0",
      expiresAt: "2099-01-01T00:00:00.000Z",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    })
    q.billing.getBilling.mockResolvedValue({
      userId: "u_alice",
      customerId: "cus_1",
      subscriptionId: "sub_1",
      checkoutAttempt: { id: "att_1", sessionId: "cs_open", startedAt: Math.floor(Date.now() / 1000) },
    })
    q.accountDeletion.getAccountDeletionSnapshot.mockResolvedValue(
      makeDeletionSnapshot({
        providers: [{ accountId: "a1", providerId: "apple", accessToken: "tok", refreshToken: "ref" }],
        machineDoNames: ["do_1", "do_2"],
        machineCredentials: [{ doName: "do_1", machineId: "cm_1" }, { doName: "do_2", machineId: "cm_2" }],
        botBindings: [{ botId: "bot_a", machineId: "cm_1" }, { botId: "bot_b", machineId: "cm_1" }],
      }),
    )
    q.accountDeletion.deleteAccountRows.mockResolvedValue({
      deleted: true,
      readStateRevisions: [
        { userId: "u_peer_1", revision: 11 },
        { userId: "u_peer_2", revision: 12 },
      ],
    })
    q.communityPushDevice.disablePushDevice.mockResolvedValue(undefined)

    const okRes = await req.human("POST", "/api/community/users/me/account-deletion", {
      headers: { Origin: "https://alook.ai", "X-Alook-Push-Installation-Id": "install-12345678" },
      body: { otp: "123456" },
      env,
    })
    expect(okRes.status).toBe(200)
    await expect(okRes.json()).resolves.toEqual({ ok: true })
    expect(q.communityPushDevice.disablePushDevice).toHaveBeenCalledOnce()
    expect(okRes.headers.getSetCookie().length).toBeGreaterThanOrEqual(4)
    expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining("appleid.apple.com/auth/revoke"), expect.anything())
    const wsFetchCalls = (env.WS_DO_WORKER.fetch as ReturnType<typeof vi.fn>).mock.calls
    const forceCloseRequests = await Promise.all(
      wsFetchCalls
        .map(([input, init]) => (input instanceof Request ? input : new Request(String(input), init)))
        .filter((r) => r.url.includes("/force-close"))
        .map(async (r) => ({ url: r.url, body: JSON.parse(await r.clone().text()) as Record<string, unknown> })),
    )
    expect(forceCloseRequests).toEqual(expect.arrayContaining([
      { url: expect.stringContaining("/community-machine/do_1/force-close"), body: { reason: "machine_deleted", deletedBotIds: ["bot_a", "bot_b"] } },
      { url: expect.stringContaining("/community-machine/do_2/force-close"), body: { reason: "machine_deleted", deletedBotIds: ["bot_a", "bot_b"] } },
    ]))
    const revokeRequests = await Promise.all(
      wsFetchCalls
        .map(([input, init]) => (input instanceof Request ? input : new Request(String(input), init)))
        .filter((r) => r.url.includes("/revoke-session"))
        .map(async (r) => ({ url: r.url, body: JSON.parse(await r.clone().text()) as Record<string, unknown> })),
    )
    expect(revokeRequests).toEqual([
      { url: expect.stringContaining("/user/u_alice/revoke-session"), body: {} },
    ])
    const deliveryRequests = await Promise.all(
      wsFetchCalls
        .map(([input, init]) => (input instanceof Request ? input : new Request(String(input), init)))
        .filter((r) => r.url.includes("/broadcast/community/deliveries"))
        .map(async (r) => JSON.parse(await r.clone().text()) as { deliveries: unknown[] }),
    )
    expect(deliveryRequests).toEqual([
      {
        deliveries: [
          { userId: "u_peer_1", event: expect.objectContaining({ type: "community:read_state.advanced", revision: 11, inboxChanged: true }) },
          { userId: "u_peer_2", event: expect.objectContaining({ type: "community:read_state.advanced", revision: 12, inboxChanged: true }) },
        ],
      },
    ])
  })

  it("cleans up orphaned meme R2 keys when deleteAccountRows throws ambiguously after committing deletion", async () => {
    const deleteMock = vi.fn(async () => undefined)
    const env = makeEnv({
      COMMUNITY_MEDIA: { delete: deleteMock, list: vi.fn(async () => ({ objects: [], truncated: false })) } as unknown as R2Bucket,
    })

    q.accountDeletion.takeDeletionChallenge.mockResolvedValue({
      id: "ch_amb",
      identifier: "account-deletion-otp:u_alice:alice@example.test",
      value: "654321:0",
      expiresAt: "2099-01-01T00:00:00.000Z",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    })
    q.billing.getBilling.mockResolvedValue(null)
    q.accountDeletion.getAccountDeletionSnapshot.mockResolvedValue(makeDeletionSnapshot())
    q.communityMeme.listOwnedMemeMediaKeysForAccount.mockResolvedValueOnce([
      "memes/u_alice/k1",
      "meme-thumbnails/u_alice/k1",
      "memes/u_alice/forwarded_still_referenced",
    ])
    q.accountDeletion.deleteAccountRows.mockRejectedValueOnce(new Error("D1_POST_COMMIT_RESET"))
    q.user.getUserInternal.mockResolvedValueOnce(null)
    q.reliability.findReferencedAttachmentMediaKeys.mockResolvedValueOnce(
      new Set(["memes/u_alice/forwarded_still_referenced"]),
    )

    const res = await req.human("POST", "/api/community/users/me/account-deletion", {
      headers: { Origin: "https://alook.ai" },
      body: { otp: "654321" },
      env,
    })
    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toEqual({ ok: true })
    expect(deleteMock).toHaveBeenCalledWith(["memes/u_alice/k1", "meme-thumbnails/u_alice/k1"])
  })

  it("emits canonical lower_snake_case error codes on deletion and notification failures", async () => {
    const env = makeEnv()

    q.accountDeletion.takeDeletionChallenge.mockResolvedValueOnce({
      id: "ch_inv",
      identifier: "account-deletion-otp:u_alice:alice@example.test",
      value: "999999:0",
      expiresAt: "2099-01-01T00:00:00.000Z",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    })
    const badOtp = await req.human("POST", "/api/community/users/me/account-deletion", {
      headers: { Origin: "https://alook.ai" },
      body: { otp: "111111" },
      env,
    })
    expect(badOtp.status).toBe(400)
    await expect(badOtp.json()).resolves.toMatchObject({ error: { domainCode: "invalid_otp" } })

    q.accountDeletion.takeDeletionChallenge.mockResolvedValueOnce({
      id: "ch_exp",
      identifier: "account-deletion-otp:u_alice:alice@example.test",
      value: "123456:0",
      expiresAt: "2020-01-01T00:00:00.000Z",
      createdAt: "2020-01-01T00:00:00.000Z",
      updatedAt: "2020-01-01T00:00:00.000Z",
    })
    const expOtp = await req.human("POST", "/api/community/users/me/account-deletion", {
      headers: { Origin: "https://alook.ai" },
      body: { otp: "123456" },
      env,
    })
    expect(expOtp.status).toBe(400)
    await expect(expOtp.json()).resolves.toMatchObject({ error: { domainCode: "otp_expired" } })

    q.accountDeletion.takeDeletionChallenge.mockResolvedValueOnce({
      id: "ch_max",
      identifier: "account-deletion-otp:u_alice:alice@example.test",
      value: "999999:5",
      expiresAt: "2099-01-01T00:00:00.000Z",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    })
    const tooMany = await req.human("POST", "/api/community/users/me/account-deletion", {
      headers: { Origin: "https://alook.ai" },
      body: { otp: "111111" },
      env,
    })
    expect(tooMany.status).toBe(403)
    await expect(tooMany.json()).resolves.toMatchObject({
      error: { domainCode: "too_many_attempts" },
    })

    q.accountDeletion.takeDeletionChallenge.mockResolvedValueOnce({
      id: "ch_fail",
      identifier: "account-deletion-otp:u_alice:alice@example.test",
      value: "123456:0",
      expiresAt: "2099-01-01T00:00:00.000Z",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    })
    q.accountDeletion.beginAccountDeletion.mockRejectedValueOnce(new Error("DB_DOWN"))
    q.user.getUserInternal.mockResolvedValueOnce({ id: "u_alice", isBot: false, deletedAt: null })
    const delFail = await req.human("POST", "/api/community/users/me/account-deletion", {
      headers: { Origin: "https://alook.ai" },
      body: { otp: "123456" },
      env,
    })
    expect(delFail.status).toBe(503)
    await expect(delFail.json()).resolves.toMatchObject({
      error: { domainCode: "account_deletion_failed" },
    })

    q.communityChannel.getChannel.mockResolvedValueOnce(null)
    q.communityChannel.getChannelForMember.mockResolvedValueOnce(null)
    const missingCh = await req.human("PUT", "/api/community/users/me/notifications/channel/ch_missing", {
      body: { level: "mentions" },
      env,
    })
    expect(missingCh.status).toBe(404)
    await expect(missingCh.json()).resolves.toMatchObject({
      error: { domainCode: "channel_not_found" },
    })

    q.communityMember.getMember.mockResolvedValueOnce(null)
    const missingSrv = await req.human("PUT", "/api/community/users/me/notifications/server/s_missing", {
      body: { level: "mentions" },
      env,
    })
    expect(missingSrv.status).toBe(403)
    await expect(missingSrv.json()).resolves.toMatchObject({ error: { domainCode: "not_allowed" } })

    q.communityServer.resolveServerByNameForMember.mockResolvedValueOnce([{ id: "s_1" }])
    q.communityChannel.resolveChannelByNameForMember.mockResolvedValueOnce([
      { id: "ch_x", type: "text", parentChannelId: null },
    ])
    q.communityChannel.getChannel.mockResolvedValueOnce(null)
    q.communityChannel.getChannelForMember.mockResolvedValueOnce(null)
    const botMissingCh = await req.bot(
      "GET",
      "/api/community/users/me/notifications?ref=%2FStudio%230042%2Fgeneral",
      { bearer: "crk_valid", env },
    )
    expect(botMissingCh.status).toBe(404)
    await expect(botMissingCh.json()).resolves.toMatchObject({ code: "channel_not_found" })
  })
})
