import { beforeEach, describe, expect, it, vi } from "vitest"
import { buildBotAvatarObjectKey } from "@alook/shared"
import { decrypt } from "@alook/shared/crypto"
import { signPushAvatarUrl } from "@alook/shared/media-edge"
import {
  makeApiEnv,
  makeFakeR2Bucket,
  makeHumanHeaders,
  makeMockDbServices,
  mockSharedDbQueries,
} from "./route-test-helpers"
import { hashProviderToken, PUSH_INSTALLATION_ID_HEADER } from "../services/misc-domain"

const mockHandleHumanSend = vi.fn()

vi.mock("../services/db", () => makeMockDbServices())
vi.mock("../services/message-send", () => ({
  handleHumanSend: (...args: unknown[]) => mockHandleHumanSend(...args),
  handleBotSend: vi.fn(),
  sendBotForwardedMessage: vi.fn(),
}))

const q = vi.hoisted(() => ({
  session: {
    getSessionWithUserByToken: vi.fn(),
  },
  user: {
    getLiveUserAvatarState: vi.fn(),
  },
  communityPushDevice: {
    registerPushDevice: vi.fn(),
    disablePushDevice: vi.fn(),
    setPushDeviceDirectReplyTokenHash: vi.fn(),
    clearPushDeviceDirectReplyTokenHash: vi.fn(),
    updatePushDeviceLiveActivityTokens: vi.fn(),
    authenticateDirectReplyDevice: vi.fn(),
  },
  communityNotificationTarget: {
    isOwnedBotDmChannel: vi.fn(),
  },
}))

vi.mock("@alook/shared/db", () => mockSharedDbQueries(q))

import { app } from "../app"

const SECRET = "notif-devices-test-secret-32chars"
const MEDIA_SECRET = "media-signing-secret-32-chars-01"
const ENC_KEY = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
const SAME_ORIGIN = { Origin: "https://alook.test" }

function makeHeaders(token = "tok_human", extra: Record<string, string> = {}) {
  return makeHumanHeaders(SECRET, token, {
    ...SAME_ORIGIN,
    "Content-Type": "application/json",
    ...extra,
  })
}

describe("mobile rich notification API routes & signed push avatars", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    q.session.getSessionWithUserByToken.mockResolvedValue({
      sessionId: "sess-1",
      userId: "user-1",
      email: "user@example.test",
      expiresAt: "2099-01-01T00:00:00.000Z",
      isBot: false,
      deletedAt: null,
    })
    q.communityPushDevice.registerPushDevice.mockResolvedValue({
      ok: true,
      device: {
        installationId: "inst-android-1",
        platform: "android",
        providerEnvironment: "production",
        appVersion: "26.12.2903",
        capabilities: 10,
        lastSeenAt: "2026-12-30T00:00:00.000Z",
        disabledAt: null,
      },
    })
    q.communityPushDevice.setPushDeviceDirectReplyTokenHash.mockResolvedValue(true)
    q.communityPushDevice.clearPushDeviceDirectReplyTokenHash.mockResolvedValue(true)
    q.communityPushDevice.updatePushDeviceLiveActivityTokens.mockResolvedValue(true)
    q.communityPushDevice.disablePushDevice.mockResolvedValue(true)
    q.communityNotificationTarget.isOwnedBotDmChannel.mockResolvedValue(false)
  })

  it("serves cookie-less signed push avatars with private no-store, fails closed on bad sigs and /bots/ avatar", async () => {
    const bucket = makeFakeR2Bucket()
    const avatarBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3])
    const botKey = buildBotAvatarObjectKey("bot_hidden", "f1")
    await bucket.put(botKey, avatarBytes, {
      httpMetadata: { contentType: "image/png" },
    })
    const env = makeApiEnv(SECRET, {
      overrides: {
        COMMUNITY_MEDIA: bucket.bucket,
        MEDIA_SIGNING_SECRET: MEDIA_SECRET,
      },
    })
    q.user.getLiveUserAvatarState.mockResolvedValue({
      isBot: true,
      image: "/api/community/bots/bot_hidden/avatar",
      avatarVersion: 2,
      avatarObjectKey: botKey,
    })

    // Valid signed push avatar URL serves hidden bot avatar via /users/:id/avatar with 0 cookies & no-store.
    const nowSec = Math.floor(Date.now() / 1000)
    const signedPath = signPushAvatarUrl("/api/community/users/bot_hidden/avatar?v=2", MEDIA_SECRET, nowSec)!
    const okRes = await app.request(`https://alook.test${signedPath}`, {}, env)
    expect(okRes.status).toBe(200)
    expect(okRes.headers.get("Cache-Control")).toContain("private, no-store")
    expect(new Uint8Array(await okRes.arrayBuffer())).toEqual(avatarBytes)

    // Stored state.image containing ?v= query and whitespace-padded signing secret both verify 200 OK.
    q.user.getLiveUserAvatarState.mockResolvedValueOnce({
      isBot: true,
      image: "/api/community/bots/bot_hidden/avatar?v=2",
      avatarVersion: 2,
      avatarObjectKey: botKey,
    })
    const paddedSignedPath = signPushAvatarUrl(
      "/api/community/users/bot_hidden/avatar?v=2",
      ` ${MEDIA_SECRET}\n`,
      nowSec,
    )!
    const versionedImgRes = await app.request(`https://alook.test${paddedSignedPath}`, {}, env)
    expect(versionedImgRes.status).toBe(200)
    expect(versionedImgRes.headers.get("Cache-Control")).toContain("private, no-store")
    expect(new Uint8Array(await versionedImgRes.arrayBuffer())).toEqual(avatarBytes)

    // Expired or tampered signature fails closed with 401 before touching D1.
    q.user.getLiveUserAvatarState.mockClear()
    const expiredPath = signPushAvatarUrl("/api/community/users/bot_hidden/avatar?v=2", MEDIA_SECRET, nowSec - 700)!
    const expRes = await app.request(`https://alook.test${expiredPath}`, {}, env)
    expect(expRes.status).toBe(401)
    expect(expRes.headers.get("Cache-Control")).toContain("private, no-store")
    expect(q.user.getLiveUserAvatarState).not.toHaveBeenCalled()

    // Cross-user replay of signature fails closed with 401.
    const crossPath = signedPath.replace("/users/bot_hidden/", "/users/other_user/")
    const crossRes = await app.request(`https://alook.test${crossPath}`, {}, env)
    expect(crossRes.status).toBe(401)

    // /api/community/bots/:id/avatar remains strictly cookie-authenticated (rejects signed query without cookies).
    const botPath = signedPath.replace("/users/", "/bots/")
    const botRes = await app.request(`https://alook.test${botPath}`, {}, env)
    expect(botRes.status).toBe(401)

    // Invalid avatar object key pair returns 404 private, no-store.
    q.user.getLiveUserAvatarState.mockResolvedValueOnce({
      isBot: false,
      image: "/api/community/users/bot_hidden/avatar",
      avatarVersion: 2,
      avatarObjectKey: "wrong-prefix/bad",
    })
    const badPairRes = await app.request(`https://alook.test${signedPath}`, {}, env)
    expect(badPairRes.status).toBe(404)
    expect(badPairRes.headers.get("Cache-Control")).toContain("private, no-store")

    // Missing R2 object returns 404 private, no-store.
    q.user.getLiveUserAvatarState.mockResolvedValueOnce({
      isBot: true,
      image: "/api/community/bots/bot_hidden/avatar",
      avatarVersion: 3,
      avatarObjectKey: buildBotAvatarObjectKey("bot_hidden", "missing"),
    })
    const missingObjRes = await app.request(`https://alook.test${signedPath}`, {}, env)
    expect(missingObjRes.status).toBe(404)
    expect(missingObjRes.headers.get("Cache-Control")).toContain("private, no-store")
  })

  it("registers device capabilities, mints SHA-256 hashed Direct Reply token once, clears on revoke, and handles N-1/DELETE", async () => {
    const env = makeApiEnv(SECRET, { overrides: { ENCRYPTION_KEY: ENC_KEY } })
    const headers = makeHeaders()

    // Android registration with direct_reply_android mints adr_ token & stores only SHA-256 hash.
    const res = await app.request(
      "https://alook.test/api/community/notifications/devices",
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          installationId: "inst-android-1",
          platform: "android",
          providerEnvironment: "production",
          providerToken: "fcm-token-1234567890abcdef",
          capabilities: ["direct_reply_android", "live_updates_android"],
        }),
      },
      env,
    )
    expect(res.status).toBe(200)
    expect(res.headers.get("Cache-Control")).toContain("private, no-store")
    const body = (await res.json()) as { directReplyToken?: string; device: { installationId: string } }
    expect(body.directReplyToken).toMatch(/^adr_[0-9a-f]{64}$/)
    const expectedHash = await hashProviderToken(body.directReplyToken!)
    expect(q.communityPushDevice.setPushDeviceDirectReplyTokenHash).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        userId: "user-1",
        installationId: "inst-android-1",
        tokenHash: expectedHash,
      }),
    )

    // Revoking direct_reply_android clears hash and omits directReplyToken.
    const revokeRes = await app.request(
      "https://alook.test/api/community/notifications/devices",
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          installationId: "inst-android-1",
          platform: "android",
          providerEnvironment: "production",
          providerToken: "fcm-token-1234567890abcdef",
          capabilities: ["live_updates_android"],
        }),
      },
      env,
    )
    expect(revokeRes.status).toBe(200)
    expect(await revokeRes.json()).not.toHaveProperty("directReplyToken")
    expect(q.communityPushDevice.clearPushDeviceDirectReplyTokenHash).toHaveBeenCalledTimes(1)

    // N-1 legacy registration without capabilities omits directReplyToken and does not clear hash.
    q.communityPushDevice.clearPushDeviceDirectReplyTokenHash.mockClear()
    const legacyRes = await app.request(
      "https://alook.test/api/community/notifications/devices",
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          installationId: "inst-android-1",
          platform: "android",
          providerEnvironment: "production",
          providerToken: "fcm-token-1234567890abcdef",
        }),
      },
      env,
    )
    expect(legacyRes.status).toBe(200)
    expect(q.communityPushDevice.clearPushDeviceDirectReplyTokenHash).not.toHaveBeenCalled()

    // DELETE /devices/:installationId delegates to disablePushDevice (wiping LA + Direct Reply tokens).
    const delRes = await app.request(
      "https://alook.test/api/community/notifications/devices/inst-android-1",
      { method: "DELETE", headers },
      env,
    )
    expect(delRes.status).toBe(204)
    expect(q.communityPushDevice.disablePushDevice).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ userId: "user-1", installationId: "inst-android-1" }),
    )
  })

  it("registers and clears encrypted iOS Live Activity tokens scoped to viewer + installation", async () => {
    const env = makeApiEnv(SECRET, { overrides: { ENCRYPTION_KEY: ENC_KEY } })
    const headers = makeHeaders()
    const hexToken = "ab12cd34".repeat(16)

    const startRes = await app.request(
      "https://alook.test/api/community/notifications/live-activity-token",
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          installationId: "inst-ios-1234",
          kind: "start",
          token: hexToken,
        }),
      },
      env,
    )
    expect(startRes.status).toBe(200)
    expect(startRes.headers.get("Cache-Control")).toContain("private, no-store")
    const callArg = q.communityPushDevice.updatePushDeviceLiveActivityTokens.mock.calls[0]?.[1] as {
      userId: string
      installationId: string
      startTokenEncrypted?: string | null
    }
    expect(callArg.userId).toBe("user-1")
    expect(callArg.installationId).toBe("inst-ios-1234")
    expect(decrypt(callArg.startTokenEncrypted!, ENC_KEY)).toBe(hexToken)

    // Clearing update token with null
    const clearRes = await app.request(
      "https://alook.test/api/community/notifications/live-activity-token",
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          installationId: "inst-ios-1234",
          kind: "update",
          token: null,
        }),
      },
      env,
    )
    expect(clearRes.status).toBe(200)
    expect(q.communityPushDevice.updatePushDeviceLiveActivityTokens).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ pushTokenEncrypted: null }),
    )

    // Missing/foreign device returns 404; invalid non-hex returns 400; rate limit returns 429; missing key 500
    q.communityPushDevice.updatePushDeviceLiveActivityTokens.mockResolvedValueOnce(false)
    expect((await app.request(
      "https://alook.test/api/community/notifications/live-activity-token",
      {
        method: "POST",
        headers,
        body: JSON.stringify({ installationId: "inst-ios-1234", kind: "start", token: null }),
      },
      env,
    )).status).toBe(404)

    expect((await app.request(
      "https://alook.test/api/community/notifications/live-activity-token",
      {
        method: "POST",
        headers,
        body: JSON.stringify({ installationId: "inst-ios-1234", kind: "start", token: "not-hex!" }),
      },
      env,
    )).status).toBe(400)

    const limitedEnv = makeApiEnv(SECRET, {
      wsFetch: async () => Response.json({ allowed: false, retryAfterSec: 15 }),
      overrides: { ENCRYPTION_KEY: ENC_KEY },
    })
    expect((await app.request(
      "https://alook.test/api/community/notifications/live-activity-token",
      {
        method: "POST",
        headers,
        body: JSON.stringify({ installationId: "inst-ios-1234", kind: "start", token: null }),
      },
      limitedEnv,
    )).status).toBe(429)

    const noKeyEnv = makeApiEnv(SECRET, { overrides: { ENCRYPTION_KEY: undefined } })
    expect((await app.request(
      "https://alook.test/api/community/notifications/live-activity-token",
      {
        method: "POST",
        headers,
        body: JSON.stringify({ installationId: "inst-ios-1234", kind: "start", token: null }),
      },
      noKeyEnv,
    )).status).toBe(500)
  })

  it("isolates Direct Reply adr_ bearer strictly to POST /direct-reply, enforces ACL & rate limit, and enqueues dismiss", async () => {
    const sendBatch = vi.fn(async () => ({}))
    const env = makeApiEnv(SECRET, {
      overrides: {
        ENCRYPTION_KEY: ENC_KEY,
        TASK_QUEUE: { sendBatch } as unknown as Queue,
      },
    })
    const drToken = `adr_${"f".repeat(64)}`
    const drHash = await hashProviderToken(drToken)
    const drHeaders = {
      Authorization: `Bearer ${drToken}`,
      [PUSH_INSTALLATION_ID_HEADER]: "inst-android-99",
      "Content-Type": "application/json",
    }

    // Scoped Direct Reply adr_ bearer token is REJECTED (401) on EVERY other API route.
    expect((await app.request(
      "https://alook.test/api/community/users/user-1/profile",
      { headers: { Authorization: `Bearer ${drToken}` } },
      env,
    )).status).toBe(401)
    expect((await app.request(
      "https://alook.test/api/community/channels/ch_1/messages",
      {
        method: "POST",
        headers: drHeaders,
        body: JSON.stringify({ content: "hijack" }),
      },
      env,
    )).status).toBe(401)
    expect((await app.request(
      "https://alook.test/api/community/notifications/live-activity-token",
      {
        method: "POST",
        headers: { ...SAME_ORIGIN, ...drHeaders },
        body: JSON.stringify({ installationId: "inst-android-99", kind: "start", token: null }),
      },
      env,
    )).status).toBe(401)

    // Missing header / wrong prefix / unauthenticated device -> 401
    expect((await app.request(
      "https://alook.test/api/community/notifications/direct-reply",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ targetId: "ch_1", content: "hi" }),
      },
      env,
    )).status).toBe(401)

    q.communityPushDevice.authenticateDirectReplyDevice.mockResolvedValueOnce(null)
    expect((await app.request(
      "https://alook.test/api/community/notifications/direct-reply",
      { method: "POST", headers: drHeaders, body: JSON.stringify({ targetId: "ch_1", content: "hi" }) },
      env,
    )).status).toBe(401)

    // Valid Direct Reply delegates to canonical handleHumanSend and enqueues mobile-push-dismiss excluding self.
    q.communityPushDevice.authenticateDirectReplyDevice.mockResolvedValue({
      userId: "user-1",
      installationId: "inst-android-99",
      platform: "android",
    })
    mockHandleHumanSend.mockResolvedValueOnce(Response.json(
      { message: { id: "msg_77", seq: 15 }, deduped: false },
      { status: 201 },
    ))
    const okRes = await app.request(
      "https://alook.test/api/community/notifications/direct-reply",
      {
        method: "POST",
        headers: drHeaders,
        body: JSON.stringify({ targetId: "ch_1", content: "  On it!  ", clientNonce: "nonce-1" }),
      },
      env,
    )
    expect(okRes.status).toBe(201)
    expect(okRes.headers.get("Cache-Control")).toContain("private, no-store")
    expect(await okRes.json()).toEqual({ ok: true, messageId: "msg_77", seq: 15, deduped: false })
    expect(q.communityPushDevice.authenticateDirectReplyDevice).toHaveBeenLastCalledWith(
      expect.anything(),
      { installationId: "inst-android-99", tokenHash: drHash },
    )
    expect(mockHandleHumanSend).toHaveBeenCalledWith(
      expect.anything(),
      "user-1",
      { id: "ch_1" },
      { content: "On it!", nonce: "nonce-1" },
      expect.any(Number),
    )
    await vi.waitFor(() => expect(sendBatch).toHaveBeenCalledTimes(1))
    expect(sendBatch).toHaveBeenCalledWith([
      expect.objectContaining({
        body: expect.objectContaining({
          kind: "mobile-push-dismiss",
          viewerUserId: "user-1",
          targetId: "ch_1",
          readThroughSeq: 15,
          excludeInstallationId: "inst-android-99",
        }),
      }),
    ])

    // Blank body -> 400; ACL denial from handleHumanSend -> 403 no-store; rate limit -> 429
    expect((await app.request(
      "https://alook.test/api/community/notifications/direct-reply",
      { method: "POST", headers: drHeaders, body: JSON.stringify({ targetId: "ch_1", content: "   " }) },
      env,
    )).status).toBe(400)

    mockHandleHumanSend.mockResolvedValueOnce(Response.json({ error: "forbidden" }, { status: 403 }))
    const deniedRes = await app.request(
      "https://alook.test/api/community/notifications/direct-reply",
      { method: "POST", headers: drHeaders, body: JSON.stringify({ targetId: "ch_readonly", content: "nope" }) },
      env,
    )
    expect(deniedRes.status).toBe(403)
    expect(deniedRes.headers.get("Cache-Control")).toContain("private, no-store")

    // Invalid JSON body -> 400; deduped send -> 200
    expect((await app.request(
      "https://alook.test/api/community/notifications/direct-reply",
      { method: "POST", headers: drHeaders, body: "{bad-json" },
      env,
    )).status).toBe(400)

    mockHandleHumanSend.mockResolvedValueOnce(Response.json(
      { message: { id: "msg_77", seq: 15 }, deduped: true },
      { status: 200 },
    ))
    const dedupRes = await app.request(
      "https://alook.test/api/community/notifications/direct-reply",
      {
        method: "POST",
        headers: drHeaders,
        body: JSON.stringify({ targetId: "ch_1", content: "On it!", clientNonce: "nonce-1" }),
      },
      env,
    )
    expect(dedupRes.status).toBe(200)
    expect(await dedupRes.json()).toEqual({ ok: true, messageId: "msg_77", seq: 15, deduped: true })

    // Pre-auth IP rate limit rejects before touching primary D1 authenticateDirectReplyDevice.
    q.communityPushDevice.authenticateDirectReplyDevice.mockClear()
    const limitedEnv = makeApiEnv(SECRET, {
      wsFetch: async () => Response.json({ allowed: false, retryAfterSec: 20 }),
      overrides: { ENCRYPTION_KEY: ENC_KEY },
    })
    const limitRes = await app.request(
      "https://alook.test/api/community/notifications/direct-reply",
      { method: "POST", headers: drHeaders, body: JSON.stringify({ targetId: "ch_1", content: "hello" }) },
      limitedEnv,
    )
    expect(limitRes.status).toBe(429)
    expect(limitRes.headers.get("Retry-After")).toBe("20")
    expect(limitRes.headers.get("Cache-Control")).toContain("private, no-store")
    expect(q.communityPushDevice.authenticateDirectReplyDevice).not.toHaveBeenCalled()

    // Per-user rate limit also returns 429 after pre-auth IP check passes (assert exact policy order).
    const calledPolicies: string[] = []
    const userLimitedEnv = makeApiEnv(SECRET, {
      wsFetch: async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as { name?: string }
        calledPolicies.push(body.name ?? "")
        return Response.json(
          body.name === "community:directReplyIp" ? { allowed: true } : { allowed: false, retryAfterSec: 15 },
        )
      },
      overrides: { ENCRYPTION_KEY: ENC_KEY },
    })
    const userLimitRes = await app.request(
      "https://alook.test/api/community/notifications/direct-reply",
      { method: "POST", headers: drHeaders, body: JSON.stringify({ targetId: "ch_1", content: "hello" }) },
      userLimitedEnv,
    )
    expect(userLimitRes.status).toBe(429)
    expect(userLimitRes.headers.get("Retry-After")).toBe("15")
    expect(calledPolicies).toEqual(["community:directReplyIp", "community:directReply"])
    expect(q.communityPushDevice.authenticateDirectReplyDevice).toHaveBeenCalledTimes(1)
  })

  it("defensively rejects stale unsigned direct-replies to owned-bot DMs with 428 when Owner-Auth is enabled", async () => {
    const drToken = `adr_${"e".repeat(64)}`
    const drHeaders = {
      Authorization: `Bearer ${drToken}`,
      [PUSH_INSTALLATION_ID_HEADER]: "inst-android-42",
      "Content-Type": "application/json",
    }
    q.communityPushDevice.authenticateDirectReplyDevice.mockResolvedValue({
      userId: "user-1",
      installationId: "inst-android-42",
      platform: "android",
    })
    q.communityNotificationTarget.isOwnedBotDmChannel.mockResolvedValue(true)

    const makeDirectReplyEnv = (inventoryHandler: () => Response) =>
      makeApiEnv(SECRET, {
        wsFetch: async (url) => {
          if (String(url).includes("/owner-security/inventory")) return inventoryHandler()
          return Response.json({ allowed: true })
        },
        overrides: { ENCRYPTION_KEY: ENC_KEY },
      })

    // Owner-Auth enabled -> 428 OWNER_AUTH_REQUIRED (does NOT call handleHumanSend or clear token via 401/403).
    const blockedRes = await app.request(
      "https://alook.test/api/community/notifications/direct-reply",
      { method: "POST", headers: drHeaders, body: JSON.stringify({ targetId: "dm_bot_1", content: "hi" }) },
      makeDirectReplyEnv(() => Response.json({ inventory: { rootKeyId: "rk_1234567890123456789012" } })),
    )
    expect(blockedRes.status).toBe(428)
    expect(blockedRes.headers.get("Cache-Control")).toContain("private, no-store")
    expect(await blockedRes.json()).toMatchObject({ code: "OWNER_AUTH_REQUIRED" })
    expect(mockHandleHumanSend).not.toHaveBeenCalled()

    // WS-DO inventory unavailable or missing/malformed inventory payload -> fail-closed 428.
    const unavailableRes = await app.request(
      "https://alook.test/api/community/notifications/direct-reply",
      { method: "POST", headers: drHeaders, body: JSON.stringify({ targetId: "dm_bot_1", content: "hi" }) },
      makeDirectReplyEnv(() => new Response("unavailable", { status: 503 })),
    )
    expect(unavailableRes.status).toBe(428)
    expect(mockHandleHumanSend).not.toHaveBeenCalled()

    const emptyObjRes = await app.request(
      "https://alook.test/api/community/notifications/direct-reply",
      { method: "POST", headers: drHeaders, body: JSON.stringify({ targetId: "dm_bot_1", content: "hi" }) },
      makeDirectReplyEnv(() => Response.json({})),
    )
    expect(emptyObjRes.status).toBe(428)
    expect(mockHandleHumanSend).not.toHaveBeenCalled()

    const arrayInvRes = await app.request(
      "https://alook.test/api/community/notifications/direct-reply",
      { method: "POST", headers: drHeaders, body: JSON.stringify({ targetId: "dm_bot_1", content: "hi" }) },
      makeDirectReplyEnv(() => Response.json({ inventory: [] })),
    )
    expect(arrayInvRes.status).toBe(428)
    expect(mockHandleHumanSend).not.toHaveBeenCalled()

    // Local dev DEV_WS_DO_URL fallback (without WS_DO_WORKER binding) still enforces the guard.
    vi.stubEnv("NODE_ENV", "development")
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      if (String(input).includes("/owner-security/inventory")) {
        return Response.json({ inventory: { rootKeyId: "rk_1234567890123456789012" } })
      }
      return Response.json({ allowed: true })
    })
    try {
      const devUrlEnv = makeApiEnv(SECRET, {
        overrides: {
          ENCRYPTION_KEY: ENC_KEY,
          WS_DO_WORKER: undefined as unknown as Fetcher,
          DEV_WS_DO_URL: "http://127.0.0.1:8788",
        },
      })
      const devUrlRes = await app.request(
        "https://alook.test/api/community/notifications/direct-reply",
        { method: "POST", headers: drHeaders, body: JSON.stringify({ targetId: "dm_bot_1", content: "hi" }) },
        devUrlEnv,
      )
      expect(devUrlRes.status).toBe(428)
      expect(mockHandleHumanSend).not.toHaveBeenCalled()
    } finally {
      fetchSpy.mockRestore()
      vi.unstubAllEnvs()
    }

    // Owner-Auth disabled (rootKeyId null) -> proceeds normally with 201.
    mockHandleHumanSend.mockResolvedValueOnce(Response.json(
      { message: { id: "msg_88", seq: 4 }, deduped: false },
      { status: 201 },
    ))
    const allowedRes = await app.request(
      "https://alook.test/api/community/notifications/direct-reply",
      { method: "POST", headers: drHeaders, body: JSON.stringify({ targetId: "dm_bot_1", content: "hi" }) },
      makeDirectReplyEnv(() => Response.json({ inventory: { rootKeyId: null } })),
    )
    expect(allowedRes.status).toBe(201)
    expect(mockHandleHumanSend).toHaveBeenCalledTimes(1)

    // DELETE /devices/:installationId validation error codes
    const deleteEnv = makeApiEnv(SECRET, { overrides: { ENCRYPTION_KEY: ENC_KEY } })
    const cookieHeaders = makeHeaders("tok_human", SAME_ORIGIN)
    const assertDevCode = async (res: Response, code: string) => {
      expect(res.status).toBe(400)
      const body = (await res.json()) as { code?: string; error?: { domainCode?: string } }
      expect(body.error?.domainCode ?? body.code).toBe(code)
    }
    await assertDevCode(
      await app.request(
        "https://alook.test/api/community/notifications/devices/%E0%A4%A",
        { method: "DELETE", headers: cookieHeaders },
        deleteEnv,
      ),
      "invalid_installation_id",
    )
    await assertDevCode(
      await app.request(
        "https://alook.test/api/community/notifications/devices/x",
        { method: "DELETE", headers: cookieHeaders },
        deleteEnv,
      ),
      "invalid_installation_id",
    )
    await assertDevCode(
      await app.request(
        "https://alook.test/api/community/notifications/devices/inst-ios-1234",
        { method: "DELETE", headers: cookieHeaders, body: "{" },
        deleteEnv,
      ),
      "invalid_json",
    )
    await assertDevCode(
      await app.request(
        "https://alook.test/api/community/notifications/devices/inst-ios-1234",
        { method: "DELETE", headers: cookieHeaders, body: JSON.stringify({ providerToken: 123 }) },
        deleteEnv,
      ),
      "invalid_request_body",
    )

    // Owner-Auth enabled WITH valid ownerMessageAuth -> forwards ownerMessageAuth to handleHumanSend & succeeds (201).
    mockHandleHumanSend.mockClear()
    mockHandleHumanSend.mockResolvedValueOnce(Response.json(
      { message: { id: "msg_89", seq: 5 }, deduped: false },
      { status: 201 },
    ))
    const ownerMessageAuth = {
      clientMsgId: "dr_signed_001",
      envelope: {
        v: 1,
        alg: "ed25519",
        keyId: "A".repeat(22),
        pubKey: "B".repeat(43),
        cert: {
          v: 1,
          ownerUserId: "user-1",
          deviceKeyId: "A".repeat(22),
          devicePubKey: "B".repeat(43),
          deviceLabel: "Pixel 9",
          allowedScopes: "all_delegatable",
          issuedAt: 1_750_000_000_000,
          enrolledAt: 1_750_000_000_000,
          maxLifetimeExp: 4_102_444_800_000,
          expiresAt: 4_102_444_800_000,
          issuerKeyId: "C".repeat(22),
          issuerSig: "D".repeat(86),
        },
        ownerUserId: "user-1",
        scope: "message:send",
        nonce: "nonce_signed_direct_reply_1",
        iat: 1_750_000_001_000,
        payloadHash: "a".repeat(64),
        sig: "E".repeat(86),
      },
    }
    const signedRes = await app.request(
      "https://alook.test/api/community/notifications/direct-reply",
      {
        method: "POST",
        headers: drHeaders,
        body: JSON.stringify({
          targetId: "dm_bot_1",
          content: "deploy now",
          clientNonce: "dr_signed_001",
          ownerMessageAuth,
        }),
      },
      makeDirectReplyEnv(() => Response.json({ inventory: { rootKeyId: "rk_1234567890123456789012" } })),
    )
    expect(signedRes.status).toBe(201)
    expect(mockHandleHumanSend).toHaveBeenCalledWith(
      expect.anything(),
      "user-1",
      { id: "dm_bot_1" },
      { content: "deploy now", nonce: "dr_signed_001", ownerMessageAuth },
      expect.any(Number),
    )
  })
})
