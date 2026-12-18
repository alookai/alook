import { createHmac, generateKeyPairSync } from "node:crypto"
import { BUSINESS_SCHEMA_VERSION, COMMUNITY_CONTRACT_HEADER } from "@alook/shared"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  generateAppleClientSecret,
  resolveAppleAuthConfig,
} from "../../services/account-deletion-providers"
import type { ApiEnv } from "../../types"

const mockGetSessionWithUserByToken = vi.fn()
const mockFindActiveAgentRunnerKeyByBearer = vi.fn()
const mockGetUserInternal = vi.fn()
const mockGetBotBinding = vi.fn()
const mockGetSettings = vi.fn()
const mockSetChannelLevel = vi.fn()
const mockRemoveChannelOverride = vi.fn()
const mockSetServerLevel = vi.fn()
const mockRemoveServerOverride = vi.fn()
const mockLoadUserNotificationSettingLookup = vi.fn()
const mockGetChannel = vi.fn()
const mockGetChannelForMember = vi.fn()
const mockGetMember = vi.fn()
const mockResolveServerByNameForMember = vi.fn()
const mockResolveChannelByNameForMember = vi.fn()
const mockUpsertDeletionChallenge = vi.fn()
const mockDeleteDeletionChallengeIfMatches = vi.fn()
const mockTakeDeletionChallenge = vi.fn()
const mockRestoreDeletionChallenge = vi.fn()
const mockBeginAccountDeletion = vi.fn()
const mockGetAccountDeletionSnapshot = vi.fn()
const mockDeleteAccountRows = vi.fn()
const mockGetBilling = vi.fn()
const mockDisablePushDevice = vi.fn()
const mockListOwnedMemeMediaKeysForAccount = vi.fn()
const mockFindReferencedAttachmentMediaKeys = vi.fn()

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
      },
      communityBot: {
        ...actual.queries.communityBot,
        getBotBinding: (...args: unknown[]) => mockGetBotBinding(...args),
      },
      communityNotificationSetting: {
        ...actual.queries.communityNotificationSetting,
        getSettings: (...args: unknown[]) => mockGetSettings(...args),
        setChannelLevel: (...args: unknown[]) => mockSetChannelLevel(...args),
        removeChannelOverride: (...args: unknown[]) => mockRemoveChannelOverride(...args),
        setServerLevel: (...args: unknown[]) => mockSetServerLevel(...args),
        removeServerOverride: (...args: unknown[]) => mockRemoveServerOverride(...args),
      },
      communityNotificationEligibility: {
        ...actual.queries.communityNotificationEligibility,
        loadUserNotificationSettingLookup: (...args: unknown[]) =>
          mockLoadUserNotificationSettingLookup(...args),
        resolveEffectiveNotificationLevel: actual.queries.communityNotificationEligibility.resolveEffectiveNotificationLevel,
      },
      communityChannel: {
        ...actual.queries.communityChannel,
        getChannel: (...args: unknown[]) => mockGetChannel(...args),
        getChannelForMember: (...args: unknown[]) => mockGetChannelForMember(...args),
        resolveChannelByNameForMember: (...args: unknown[]) =>
          mockResolveChannelByNameForMember(...args),
      },
      communityMember: {
        ...actual.queries.communityMember,
        getMember: (...args: unknown[]) => mockGetMember(...args),
      },
      communityServer: {
        ...actual.queries.communityServer,
        resolveServerByNameForMember: (...args: unknown[]) =>
          mockResolveServerByNameForMember(...args),
      },
      accountDeletion: {
        ...actual.queries.accountDeletion,
        upsertDeletionChallenge: (...args: unknown[]) => mockUpsertDeletionChallenge(...args),
        deleteDeletionChallengeIfMatches: (...args: unknown[]) =>
          mockDeleteDeletionChallengeIfMatches(...args),
        takeDeletionChallenge: (...args: unknown[]) => mockTakeDeletionChallenge(...args),
        restoreDeletionChallenge: (...args: unknown[]) => mockRestoreDeletionChallenge(...args),
        beginAccountDeletion: (...args: unknown[]) => mockBeginAccountDeletion(...args),
        getAccountDeletionSnapshot: (...args: unknown[]) => mockGetAccountDeletionSnapshot(...args),
        deleteAccountRows: (...args: unknown[]) => mockDeleteAccountRows(...args),
      },
      billing: {
        ...actual.queries.billing,
        getBilling: (...args: unknown[]) => mockGetBilling(...args),
      },
      communityPushDevice: {
        ...actual.queries.communityPushDevice,
        disablePushDevice: (...args: unknown[]) => mockDisablePushDevice(...args),
      },
      communityMeme: {
        ...actual.queries.communityMeme,
        listOwnedMemeMediaKeysForAccount: (...args: unknown[]) =>
          mockListOwnedMemeMediaKeysForAccount(...args),
      },
      reliability: {
        ...actual.queries.reliability,
        findReferencedAttachmentMediaKeys: (...args: unknown[]) =>
          mockFindReferencedAttachmentMediaKeys(...args),
      },
    },
  }
})

import { app } from "../../app"

const SECRET = "notif-deletion-secret"
const CONTRACT = { [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION) }

function makeCookie(token = "tok_nd"): string {
  const sig = createHmac("sha256", SECRET).update(token).digest("base64")
  return `__Secure-better-auth.session_token=${encodeURIComponent(`${token}.${sig}`)}`
}

function makeEnv(overrides: Partial<ApiEnv> = {}): ApiEnv {
  return {
    DB: {} as D1Database,
    EMAIL_BUCKET: {} as R2Bucket,
    COMMUNITY_MEDIA: {
      list: vi.fn(async () => ({ objects: [], truncated: false })),
      delete: vi.fn(async () => undefined),
    } as unknown as R2Bucket,
    BUG_REPORTS: {
      list: vi.fn(async () => ({ objects: [], truncated: false })),
      delete: vi.fn(async () => undefined),
    } as unknown as R2Bucket,
    WS_DO_WORKER: {
      fetch: vi.fn(async (url: string) =>
        url.includes("/rate-limit/check")
          ? Response.json({ allowed: true })
          : Response.json({ ok: true }),
      ),
    } as unknown as Fetcher,
    EMAIL_WORKER: { fetch: vi.fn(async () => Response.json({ ok: true })) } as unknown as Fetcher,
    TASK_QUEUE: { send: vi.fn() } as unknown as Queue,
    CACHE_KV: {} as KVNamespace,
    BETTER_AUTH_SECRET: SECRET,
    ...overrides,
  }
}

describe("community/users notifications & account deletion routes", () => {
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
    mockListOwnedMemeMediaKeysForAccount.mockResolvedValue([])
    mockFindReferencedAttachmentMediaKeys.mockResolvedValue(new Set())
    mockFindActiveAgentRunnerKeyByBearer.mockResolvedValue({
      userId: "u_owner",
      machineId: "m_1",
      agentId: "b_1",
      botUser: { isBot: true, deletedAt: null },
      binding: { machineId: "m_1", isActive: true },
    })
    mockGetUserInternal.mockResolvedValue({ id: "b_1", isBot: true, deletedAt: null })
    mockGetBotBinding.mockResolvedValue({ machineId: "m_1", isActive: true })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it("handles GET /me/notifications and PUT/DELETE channel & server overrides for human and bot", async () => {
    const env = makeEnv()

    mockGetSettings.mockResolvedValue({ servers: [], channels: [] })
    const humanGet = await app.request(
      "https://alook.ai/api/community/users/me/notifications",
      { headers: { Cookie: makeCookie(), ...CONTRACT } },
      env,
    )
    expect(humanGet.status).toBe(200)

    const botNoRef = await app.request(
      "https://alook.ai/api/community/users/me/notifications",
      { headers: { Authorization: "Bearer crk_valid" } },
      env,
    )
    expect(botNoRef.status).toBe(403)

    const botWrongChannelId = await app.request(
      "https://alook.ai/api/community/users/me/notifications/channel/ch_1",
      {
        method: "PUT",
        headers: { Authorization: "Bearer crk_valid", "Content-Type": "application/json" },
        body: "not-json",
      },
      env,
    )
    expect(botWrongChannelId.status).toBe(403)

    mockGetChannel.mockResolvedValue({ id: "ch_1", type: "text", serverId: "s_1", parentChannelId: null })
    mockGetChannelForMember.mockResolvedValue({ id: "ch_1", type: "text", serverId: "s_1", parentChannelId: null })
    mockSetChannelLevel.mockResolvedValue({
      setting: { channelId: "ch_1", level: "mentions" },
      readStateRevision: 5,
    })
    const putChan = await app.request(
      "https://alook.ai/api/community/users/me/notifications/channel/ch_1",
      {
        method: "PUT",
        headers: { Cookie: makeCookie(), "Content-Type": "application/json", ...CONTRACT },
        body: JSON.stringify({ level: "mentions" }),
      },
      env,
    )
    expect(putChan.status).toBe(200)

    mockRemoveChannelOverride.mockResolvedValue({ setting: { id: "ov1" }, readStateRevision: 6 })
    const delChan = await app.request(
      "https://alook.ai/api/community/users/me/notifications/channel/ch_1",
      { method: "DELETE", headers: { Cookie: makeCookie(), ...CONTRACT } },
      env,
    )
    expect(delChan.status).toBe(204)

    mockGetMember.mockResolvedValue({ id: "mem_1", role: "member" })
    mockSetServerLevel.mockResolvedValue({
      setting: { serverId: "s_1", level: "nothing" },
      readStateRevision: 7,
    })
    const putServer = await app.request(
      "https://alook.ai/api/community/users/me/notifications/server/s_1",
      {
        method: "PUT",
        headers: { Cookie: makeCookie(), "Content-Type": "application/json", ...CONTRACT },
        body: JSON.stringify({ level: "nothing" }),
      },
      env,
    )
    expect(putServer.status).toBe(200)

    mockRemoveServerOverride.mockResolvedValue({ setting: { id: "ov2" }, readStateRevision: 8 })
    const delServer = await app.request(
      "https://alook.ai/api/community/users/me/notifications/server/s_1",
      { method: "DELETE", headers: { Cookie: makeCookie(), ...CONTRACT } },
      env,
    )
    expect(delServer.status).toBe(200)
    await expect(delServer.json()).resolves.toEqual({ ok: true, deleted: true })

    mockResolveServerByNameForMember.mockResolvedValue([{ id: "s_1" }])
    mockLoadUserNotificationSettingLookup.mockResolvedValue({
      byServerId: new Map([["s_1", "mentions"]]),
      byChannelId: new Map(),
      serverDefaultByServerId: new Map([["s_1", "all"]]),
    })
    const botPutServer = await app.request(
      "https://alook.ai/api/community/users/me/notifications/server/resolve?server=Studio%230042",
      {
        method: "PUT",
        headers: { Authorization: "Bearer crk_valid", "Content-Type": "application/json" },
        body: JSON.stringify({ level: "mentions" }),
      },
      env,
    )
    expect(botPutServer.status).toBe(200)
    await expect(botPutServer.json()).resolves.toMatchObject({
      target: "/Studio#0042",
      scope: "server",
      override: "mentions",
    })
  })

  it("handles POST /me/account-deletion/code rate-limit, send success, and rollback on email failure", async () => {
    const env = makeEnv()
    mockUpsertDeletionChallenge.mockImplementation(async (_db, input) => input)

    const sentRes = await app.request(
      "https://alook.ai/api/community/users/me/account-deletion/code",
      {
        method: "POST",
        headers: { Origin: "https://alook.ai", Cookie: makeCookie(), ...CONTRACT },
      },
      env,
    )
    expect(sentRes.status).toBe(200)
    await expect(sentRes.json()).resolves.toMatchObject({ ok: true, expires_in: 300 })

    const limitedEnv = makeEnv({
      WS_DO_WORKER: {
        fetch: vi.fn(async () => Response.json({ allowed: false, retryAfterSec: 45 })),
      } as unknown as Fetcher,
    })
    const limitedRes = await app.request(
      "https://alook.ai/api/community/users/me/account-deletion/code",
      {
        method: "POST",
        headers: { Origin: "https://alook.ai", Cookie: makeCookie(), ...CONTRACT },
      },
      limitedEnv,
    )
    expect(limitedRes.status).toBe(429)
    expect(limitedRes.headers.get("Retry-After")).toBe("45")

    const failEmailEnv = makeEnv({
      EMAIL_WORKER: {
        fetch: vi.fn(async () => new Response("smtp down", { status: 500 })),
      } as unknown as Fetcher,
    })
    const failRes = await app.request(
      "https://alook.ai/api/community/users/me/account-deletion/code",
      {
        method: "POST",
        headers: { Origin: "https://alook.ai", Cookie: makeCookie(), ...CONTRACT },
      },
      failEmailEnv,
    )
    expect(failRes.status).toBe(503)
    expect(mockDeleteDeletionChallengeIfMatches).toHaveBeenCalledOnce()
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
      const jwt = await generateAppleClientSecret(appleState.config, 1_700_000_000)
      expect(jwt.split(".")).toHaveLength(3)
    }

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.includes("/checkout/sessions/cs_open/expire")) {
        return Response.json({ id: "cs_open", status: "expired", livemode: false })
      }
      if (url.includes("/checkout/sessions/cs_open")) {
        return Response.json({
          id: "cs_open",
          status: "open",
          livemode: false,
          customer: "cus_1",
          metadata: { alook_attempt_id: "att_1" },
        })
      }
      if (url.includes("/customers/cus_1")) {
        return Response.json({
          id: "cus_1",
          livemode: false,
          metadata: { alook_user_id: "u_alice" },
        })
      }
      if (url.includes("/subscriptions?")) {
        return Response.json({
          data: [
            {
              id: "sub_1",
              status: "active",
              livemode: false,
              customer: "cus_1",
              metadata: { alook_user_id: "u_alice" },
            },
          ],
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

    const badBody = await app.request(
      "https://alook.ai/api/community/users/me/account-deletion",
      {
        method: "POST",
        headers: {
          Origin: "https://alook.ai",
          Cookie: makeCookie(),
          "Content-Type": "application/json",
          ...CONTRACT,
        },
        body: JSON.stringify({ otp: "abc" }),
      },
      env,
    )
    expect(badBody.status).toBe(400)

    mockTakeDeletionChallenge.mockResolvedValue({
      id: "ch_1",
      identifier: "account-deletion-otp:u_alice:alice@example.test",
      value: "123456:0",
      expiresAt: "2099-01-01T00:00:00.000Z",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    })
    mockGetBilling.mockResolvedValue({
      userId: "u_alice",
      customerId: "cus_1",
      subscriptionId: "sub_1",
      checkoutAttempt: { id: "att_1", sessionId: "cs_open", startedAt: Math.floor(Date.now() / 1000) },
    })
    mockGetAccountDeletionSnapshot.mockResolvedValue({
      identity: { id: "u_alice", email: "alice@example.test", isBot: false, avatarObjectKey: null },
      identities: [{ id: "u_alice", email: "alice@example.test", isBot: false, avatarObjectKey: null }],
      providers: [{ accountId: "a1", providerId: "apple", accessToken: "tok", refreshToken: "ref" }],
      machineDoNames: ["do_1", "do_2"],
      machineCredentials: [
        { doName: "do_1", machineId: "cm_1" },
        { doName: "do_2", machineId: "cm_2" },
      ],
      botBindings: [
        { botId: "bot_a", machineId: "cm_1" },
        { botId: "bot_b", machineId: "cm_1" },
      ],
      ownedServers: [],
      readStateUserIds: [],
      media: {
        communityExactKeys: [],
        communityPrefixes: [],
        bugReportExactKeys: [],
        bugReportPrefixes: [],
      },
    })
    mockDeleteAccountRows.mockResolvedValue({ deleted: true, readStateRevisions: [] })
    mockDisablePushDevice.mockResolvedValue(undefined)

    const okRes = await app.request(
      "https://alook.ai/api/community/users/me/account-deletion",
      {
        method: "POST",
        headers: {
          Origin: "https://alook.ai",
          Cookie: makeCookie(),
          "Content-Type": "application/json",
          "X-Alook-Push-Installation-Id": "install-12345678",
          ...CONTRACT,
        },
        body: JSON.stringify({ otp: "123456" }),
      },
      env,
    )
    expect(okRes.status).toBe(200)
    await expect(okRes.json()).resolves.toEqual({ ok: true })
    expect(mockDisablePushDevice).toHaveBeenCalledOnce()
    expect(okRes.headers.getSetCookie().length).toBeGreaterThanOrEqual(4)
    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining("appleid.apple.com/auth/revoke"),
      expect.anything(),
    )
    const wsFetchCalls = (env.WS_DO_WORKER.fetch as ReturnType<typeof vi.fn>).mock.calls
    const forceCloseRequests = await Promise.all(
      wsFetchCalls
        .map(([input, init]) => (input instanceof Request ? input : new Request(String(input), init)))
        .filter((req) => req.url.includes("/force-close"))
        .map(async (req) => ({
          url: req.url,
          body: JSON.parse(await req.clone().text()) as Record<string, unknown>,
        })),
    )
    expect(forceCloseRequests).toEqual(expect.arrayContaining([
      {
        url: expect.stringContaining("/community-machine/do_1/force-close"),
        body: { reason: "machine_deleted", deletedBotIds: ["bot_a", "bot_b"] },
      },
      {
        url: expect.stringContaining("/community-machine/do_2/force-close"),
        body: { reason: "machine_deleted" },
      },
    ]))
  })

  it("cleans up orphaned meme R2 keys when deleteAccountRows throws ambiguously after committing deletion", async () => {
    const deleteMock = vi.fn(async () => undefined)
    const env = makeEnv({
      COMMUNITY_MEDIA: {
        delete: deleteMock,
        list: vi.fn(async () => ({ objects: [], truncated: false })),
      } as unknown as R2Bucket,
      BUG_REPORTS: {
        delete: vi.fn(async () => undefined),
        list: vi.fn(async () => ({ objects: [], truncated: false })),
      } as unknown as R2Bucket,
    })

    mockTakeDeletionChallenge.mockResolvedValue({
      id: "ch_amb",
      identifier: "account-deletion-otp:u_alice:alice@example.test",
      value: "654321:0",
      expiresAt: "2099-01-01T00:00:00.000Z",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    })
    mockGetBilling.mockResolvedValue(null)
    mockGetAccountDeletionSnapshot.mockResolvedValue({
      identity: { id: "u_alice", email: "alice@example.test", isBot: false, avatarObjectKey: null },
      identities: [{ id: "u_alice", email: "alice@example.test", isBot: false, avatarObjectKey: null }],
      providers: [],
      machineDoNames: [],
      machineCredentials: [],
      botBindings: [],
      ownedServers: [],
      readStateUserIds: [],
      media: {
        communityExactKeys: [],
        communityPrefixes: [],
        bugReportExactKeys: [],
        bugReportPrefixes: [],
      },
    })
    mockListOwnedMemeMediaKeysForAccount.mockResolvedValueOnce([
      "memes/u_alice/k1",
      "meme-thumbnails/u_alice/k1",
      "memes/u_alice/forwarded_still_referenced",
    ])
    mockDeleteAccountRows.mockRejectedValueOnce(new Error("D1_POST_COMMIT_RESET"))
    mockGetUserInternal.mockResolvedValueOnce(null)
    mockFindReferencedAttachmentMediaKeys.mockResolvedValueOnce(
      new Set(["memes/u_alice/forwarded_still_referenced"]),
    )

    const res = await app.request(
      "https://alook.ai/api/community/users/me/account-deletion",
      {
        method: "POST",
        headers: {
          Origin: "https://alook.ai",
          Cookie: makeCookie(),
          "Content-Type": "application/json",
          ...CONTRACT,
        },
        body: JSON.stringify({ otp: "654321" }),
      },
      env,
    )
    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toEqual({ ok: true })
    expect(deleteMock).toHaveBeenCalledWith(["memes/u_alice/k1", "meme-thumbnails/u_alice/k1"])
  })
})
