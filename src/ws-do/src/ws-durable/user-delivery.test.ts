import { createHmac } from "node:crypto"
import {
  BUSINESS_SCHEMA_VERSION,
  COMMUNITY_CONTRACT_HEADER,
  SDK_WS_SESSION_PREFIX,
  WS_EVENTS,
  admitCommunityBrowserEventBatch,
  deriveCommunityDeliveryOperationId,
  prepareCommunityDeliveryEvents,
} from "@alook/shared"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import {
  INTERNAL_BUNDLE_TRUST_HEADER,
  INTERNAL_USER_TARGET_HEADER,
  signInternalBundleTrustHeader,
  verifyInternalBundleTrustHeader,
} from "../internal-user-broadcast"
import {
  cleanupHarness,
  createAuthUserSocket,
  createDO,
  mockEncodeCommunityBrowserEventBatchForContract,
  resetHarness,
} from "./test-harness"

async function makeBundleRequest(
  events: readonly unknown[],
  operationSeed: string,
  targetUserId = "user-42",
): Promise<Request> {
  const prepared = await prepareCommunityDeliveryEvents(events, BUSINESS_SCHEMA_VERSION)
  if (!prepared.ok) throw new Error(`invalid bundle fixture: ${prepared.reason}`)
  return new Request("http://internal/community-broadcast-bundle", {
    method: "POST",
    headers: {
      [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
      [INTERNAL_USER_TARGET_HEADER]: encodeURIComponent(targetUserId),
    },
    body: JSON.stringify({
      operationId: await deriveCommunityDeliveryOperationId(operationSeed),
      operationDigest: prepared.prepared.digest,
      events: prepared.prepared.envelopes,
      communityContract: BUSINESS_SCHEMA_VERSION,
    }),
  })
}

const WORKING_CLONE = {
  id: "c_0123456789abcdef",
  purpose: "PRIVATE_CLONE_PURPOSE",
  status: "working" as const,
  createdAt: "2026-12-29T10:00:00.000Z",
  workingSince: "2026-12-29T10:01:00.000Z",
}

const RUNTIME_UPDATE_WITH_CLONE = {
  type: WS_EVENTS.BOT_RUNTIME_UPDATE,
  bots: [{
    botId: "bot-1",
    machineId: "cm_1",
    online: true,
    state: "idle" as const,
    clones: [WORKING_CLONE],
  }],
}

const INVITE_EVENT = {
  type: WS_EVENTS.INVITE_CREATE,
  serverId: "srv-1",
  invite: { id: "inv-1", token: "SECRET_INVITE_TOKEN", createdAt: "2026-12-29T10:00:00.000Z" },
}

const TASK_EVENT = {
  type: WS_EVENTS.BOT_TASK_UPDATE,
  botId: "bot-1",
  channelId: "ch-1",
  messageId: "msg-1",
  state: "running" as const,
  updatedAt: "2026-12-29T10:00:00.000Z",
}

const STATUS_EVENT = {
  type: WS_EVENTS.STATUS_UPDATE,
  userId: "user-42",
  statusEmoji: null,
  statusText: "online",
}

describe("user-delivery — deliverCommunityBundle SDK projection", () => {
  beforeEach(() => resetHarness())
  afterEach(() => cleanupHarness())

  it(
    "projects BOT_RUNTIME_UPDATE and filters SDK-blocked events for SDK sockets while keeping browser bundles intact",
    async () => {
    const browserWs = createAuthUserSocket("user-42", { targetUserId: "user-42", sessionId: "sess-browser" })
    const sdkWs = createAuthUserSocket("user-42", {
      targetUserId: "user-42",
      sessionId: `${SDK_WS_SESSION_PREFIX}code_ro`,
      sdkReadOnly: true,
    })
    const { durable, getWebSockets } = createDO()
    getWebSockets.mockReturnValue([browserWs, sdkWs])

    const res = await durable.fetch(
      await makeBundleRequest([STATUS_EVENT, RUNTIME_UPDATE_WITH_CLONE, INVITE_EVENT, TASK_EVENT], "op-mixed"),
    )
    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toMatchObject({
      status: "complete",
      matched: 2,
      enqueued: 2,
      failed: 0,
    })

    expect(browserWs.send).toHaveBeenCalledTimes(1)
    expect(sdkWs.send).toHaveBeenCalledTimes(1)

    const browserRaw = String(browserWs.send.mock.calls[0]![0])
    const sdkRaw = String(sdkWs.send.mock.calls[0]![0])
    expect(browserRaw).toContain("PRIVATE_CLONE_PURPOSE")
    expect(browserRaw).toContain("SECRET_INVITE_TOKEN")
    expect(browserRaw).toContain(WS_EVENTS.BOT_TASK_UPDATE)
    expect(sdkRaw).not.toContain("PRIVATE_CLONE_PURPOSE")
    expect(sdkRaw).not.toContain("SECRET_INVITE_TOKEN")
    expect(sdkRaw).not.toContain(WS_EVENTS.BOT_TASK_UPDATE)

    const browserAdmitted = await admitCommunityBrowserEventBatch(JSON.parse(browserRaw))
    expect(browserAdmitted.ok).toBe(true)
    if (browserAdmitted.ok) {
      expect(browserAdmitted.events).toHaveLength(4)
      expect(browserAdmitted.events[1]).toEqual(RUNTIME_UPDATE_WITH_CLONE)
      expect(browserAdmitted.events[3]).toEqual(TASK_EVENT)
    }

    const sdkAdmitted = await admitCommunityBrowserEventBatch(JSON.parse(sdkRaw))
    expect(sdkAdmitted.ok).toBe(true)
    if (sdkAdmitted.ok) {
      expect(sdkAdmitted.events).toEqual([
        STATUS_EVENT,
        {
          type: WS_EVENTS.BOT_RUNTIME_UPDATE,
          bots: [{
            botId: "bot-1",
            machineId: "cm_1",
            online: true,
            state: "working",
            clones: [],
          }],
        },
      ])
    }
  })

  it("delivers projected BOT_RUNTIME_UPDATE to SDK-only sockets and drops SDK-blocked-only bundles", async () => {
    const sdkWs = createAuthUserSocket("user-42", {
      targetUserId: "user-42",
      sessionId: `${SDK_WS_SESSION_PREFIX}code_only`,
    })
    const { durable, getWebSockets } = createDO()
    getWebSockets.mockReturnValue([sdkWs])

    // SDK-blocked-only bundle is dropped cleanly with matched: 0.
    const blockedRes = await durable.fetch(await makeBundleRequest([INVITE_EVENT], "op-blocked-only"))
    expect(blockedRes.status).toBe(200)
    await expect(blockedRes.json()).resolves.toMatchObject({
      status: "complete",
      matched: 0,
      enqueued: 0,
      failed: 0,
    })
    expect(sdkWs.send).not.toHaveBeenCalled()

    // Runtime-only bundle still reaches SDK-only socket with folded working state and empty clones.
    const runtimeRes = await durable.fetch(
      await makeBundleRequest([RUNTIME_UPDATE_WITH_CLONE], "op-sdk-only-runtime"),
    )
    expect(runtimeRes.status).toBe(200)
    await expect(runtimeRes.json()).resolves.toMatchObject({
      status: "complete",
      matched: 1,
      enqueued: 1,
      failed: 0,
    })
    const admitted = await admitCommunityBrowserEventBatch(JSON.parse(String(sdkWs.send.mock.calls[0]![0])))
    expect(admitted.ok).toBe(true)
    if (admitted.ok) {
      expect(admitted.events).toEqual([{
        type: WS_EVENTS.BOT_RUNTIME_UPDATE,
        bots: [{
          botId: "bot-1",
          machineId: "cm_1",
          online: true,
          state: "working",
          clones: [],
        }],
      }])
    }
  })

  it("shares one encoded batch for non-projected bundles and reports 503 when SDK batch encoding fails", async () => {
    const browserWs = createAuthUserSocket("user-42", { targetUserId: "user-42", sessionId: "sess-browser" })
    const sdkWs = createAuthUserSocket("user-42", {
      targetUserId: "user-42",
      sessionId: `${SDK_WS_SESSION_PREFIX}code_fast`,
    })
    const { durable, getWebSockets } = createDO()
    getWebSockets.mockReturnValue([browserWs, sdkWs])

    mockEncodeCommunityBrowserEventBatchForContract.mockClear()
    const normalRes = await durable.fetch(await makeBundleRequest([STATUS_EVENT], "op-normal"))
    expect(normalRes.status).toBe(200)
    await expect(normalRes.json()).resolves.toMatchObject({
      status: "complete",
      matched: 2,
      enqueued: 2,
      failed: 0,
    })
    expect(mockEncodeCommunityBrowserEventBatchForContract).toHaveBeenCalledTimes(1)
    expect(browserWs.send.mock.calls[0]![0]).toBe(sdkWs.send.mock.calls[0]![0])

    // SDK batch encoder invariant failure reports incomplete 503 for the failed SDK target.
    browserWs.send.mockClear()
    sdkWs.send.mockClear()
    mockEncodeCommunityBrowserEventBatchForContract
      .mockResolvedValueOnce({
        ok: true,
        body: "{\"type\":\"community:event_batch\"}",
        byteLength: 32,
        childBodies: [],
        batch: {
          type: "community:event_batch",
          operationId: "op",
          operationDigest: "d",
          wireDigest: "d",
          events: [],
        },
      })
      .mockResolvedValueOnce({ ok: false, reason: "batch-invariant-oversized", byteLength: 999_999 })
    const failedRes = await durable.fetch(
      await makeBundleRequest([RUNTIME_UPDATE_WITH_CLONE], "op-sdk-encode-fail"),
    )
    expect(failedRes.status).toBe(503)
    await expect(failedRes.json()).resolves.toMatchObject({
      status: "incomplete",
      matched: 2,
      enqueued: 1,
      failed: 1,
    })
    expect(browserWs.send).toHaveBeenCalledTimes(1)
    expect(sdkWs.send).not.toHaveBeenCalled()
  })

  it("skips SDK projection on browser-only sockets and sends one batch directly", async () => {
    const browserWs = createAuthUserSocket("user-42", { targetUserId: "user-42", sessionId: "sess-browser" })
    const { durable, getWebSockets } = createDO()
    getWebSockets.mockReturnValue([browserWs])

    mockEncodeCommunityBrowserEventBatchForContract.mockClear()
    const res = await durable.fetch(
      await makeBundleRequest([RUNTIME_UPDATE_WITH_CLONE, INVITE_EVENT], "op-browser-only"),
    )
    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toMatchObject({
      status: "complete",
      matched: 1,
      enqueued: 1,
      failed: 0,
    })
    expect(mockEncodeCommunityBrowserEventBatchForContract).toHaveBeenCalledTimes(1)
    const raw = String(browserWs.send.mock.calls[0]![0])
    expect(raw).toContain("PRIVATE_CLONE_PURPOSE")
    expect(raw).toContain("SECRET_INVITE_TOKEN")
  })

  it(
    "uses HMAC-authenticated offline and online fast-paths while failing closed on invalid headers",
    async () => {
    const secret = "internal-router-secret-32-bytes-ok"
    const targetUserId = "user-42"
    const prepared = await prepareCommunityDeliveryEvents([STATUS_EVENT], BUSINESS_SCHEMA_VERSION)
    if (!prepared.ok) throw new Error(`fixture failed: ${prepared.reason}`)
    const operationId = await deriveCommunityDeliveryOperationId("op-trusted-fast")
    const trustHeader = signInternalBundleTrustHeader(secret, targetUserId, BUSINESS_SCHEMA_VERSION, {
      operationId,
      operationDigest: prepared.prepared.digest,
      eventCount: 1,
      hasControlOrTask: false,
    })!

    // 1. Offline 0-socket fast-path returns exact receipt without parsing body.
    const { durable, env, getWebSockets } = createDO()
    env.ALOOK_INTERNAL_TOKEN = secret
    getWebSockets.mockReturnValue([])
    const offlineReq = new Request("http://internal/community-broadcast-bundle", {
      method: "POST",
      headers: {
        [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        [INTERNAL_USER_TARGET_HEADER]: encodeURIComponent(targetUserId),
        [INTERNAL_BUNDLE_TRUST_HEADER]: trustHeader,
      },
      body: "{not-parsed-when-zero-sockets",
    })
    const offlineRes = await durable.fetch(offlineReq)
    expect(offlineRes.status).toBe(200)
    await expect(offlineRes.json()).resolves.toMatchObject({
      status: "complete",
      operationId,
      operationDigest: prepared.prepared.digest,
      eventCount: 1,
      matched: 0,
      enqueued: 0,
      failed: 0,
    })

    // 2. Offline hasControlOrTask=true MUST NOT bypass body parsing/processing.
    const controlTrustHeader = signInternalBundleTrustHeader(secret, targetUserId, BUSINESS_SCHEMA_VERSION, {
      operationId,
      operationDigest: prepared.prepared.digest,
      eventCount: 1,
      hasControlOrTask: true,
    })!
    const offlineControlMalformed = new Request("http://internal/community-broadcast-bundle", {
      method: "POST",
      headers: {
        [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        [INTERNAL_USER_TARGET_HEADER]: encodeURIComponent(targetUserId),
        [INTERNAL_BUNDLE_TRUST_HEADER]: controlTrustHeader,
      },
      body: "{malformed-body-must-fail-when-control-flag-set",
    })
    expect((await durable.fetch(offlineControlMalformed)).status).toBe(400)

    // 3. Online fast-path parses envelopes without Zod/SHA-256 re-verification and delivers valid batch.
    const browserWs = createAuthUserSocket(targetUserId, { targetUserId, sessionId: "sess-online" })
    getWebSockets.mockReturnValue([browserWs])
    const onlineReq = new Request("http://internal/community-broadcast-bundle", {
      method: "POST",
      headers: {
        [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        [INTERNAL_USER_TARGET_HEADER]: encodeURIComponent(targetUserId),
        [INTERNAL_BUNDLE_TRUST_HEADER]: trustHeader,
      },
      body: JSON.stringify({
        operationId,
        operationDigest: prepared.prepared.digest,
        events: prepared.prepared.envelopes,
        communityContract: BUSINESS_SCHEMA_VERSION,
      }),
    })
    const onlineRes = await durable.fetch(onlineReq)
    expect(onlineRes.status).toBe(200)
    await expect(onlineRes.json()).resolves.toMatchObject({
      status: "complete",
      operationId,
      operationDigest: prepared.prepared.digest,
      eventCount: 1,
      matched: 1,
      enqueued: 1,
      failed: 0,
    })
    expect(browserWs.send).toHaveBeenCalledTimes(1)
    const admitted = await admitCommunityBrowserEventBatch(JSON.parse(String(browserWs.send.mock.calls[0]![0])))
    expect(admitted.ok).toBe(true)
    if (admitted.ok) expect(admitted.events).toEqual([STATUS_EVENT])

    // 4. Tampered header, wrong user, blank/unset secret, bad contract, bad count/parts fail closed.
    getWebSockets.mockReturnValue([])
    const tamperedReq = new Request("http://internal/community-broadcast-bundle", {
      method: "POST",
      headers: {
        [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        [INTERNAL_USER_TARGET_HEADER]: encodeURIComponent(targetUserId),
        [INTERNAL_BUNDLE_TRUST_HEADER]: `${trustHeader.slice(0, -1)}${trustHeader.endsWith("0") ? "1" : "0"}`,
      },
      body: "{invalid-json",
    })
    expect(verifyInternalBundleTrustHeader(tamperedReq, secret, targetUserId)).toBeNull()
    expect(verifyInternalBundleTrustHeader(offlineReq, undefined, targetUserId)).toBeNull()
    expect(verifyInternalBundleTrustHeader(offlineReq, "   ", targetUserId)).toBeNull()
    expect(verifyInternalBundleTrustHeader(offlineReq, secret, "other-user")).toBeNull()
    expect(signInternalBundleTrustHeader(undefined, targetUserId, BUSINESS_SCHEMA_VERSION, {
      operationId, operationDigest: prepared.prepared.digest, eventCount: 1, hasControlOrTask: false,
    })).toBeUndefined()
    expect(signInternalBundleTrustHeader("   ", targetUserId, BUSINESS_SCHEMA_VERSION, {
      operationId, operationDigest: prepared.prepared.digest, eventCount: 1, hasControlOrTask: false,
    })).toBeUndefined()
    // Domain separation: an HMAC computed without the "alook-internal-bundle-trust:v1\0" prefix must be rejected.
    const rawUnprefixedMac = createHmac("sha256", secret)
      .update(
        `${targetUserId}\x00${BUSINESS_SCHEMA_VERSION}\x00${operationId}`
        + `\x00${prepared.prepared.digest}\x001\x000`,
      )
      .digest("hex")
    const unprefixedReq = new Request("http://internal/community-broadcast-bundle", {
      method: "POST",
      headers: {
        [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        [INTERNAL_BUNDLE_TRUST_HEADER]: `${operationId}.${prepared.prepared.digest}.1.0.${rawUnprefixedMac}`,
      },
    })
    expect(verifyInternalBundleTrustHeader(unprefixedReq, secret, targetUserId)).toBeNull()
    const badContractReq = new Request("http://internal/community-broadcast-bundle", {
      method: "POST",
      headers: {
        [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION + 1),
        [INTERNAL_BUNDLE_TRUST_HEADER]: trustHeader,
      },
    })
    expect(verifyInternalBundleTrustHeader(badContractReq, secret, targetUserId)).toBeNull()
    for (const badHdr of [
      "only-two.parts",
      `${operationId}.${prepared.prepared.digest}.0.0.${"a".repeat(64)}`,
      `${operationId}.${prepared.prepared.digest}.999.0.${"a".repeat(64)}`,
      `${operationId}.${prepared.prepared.digest}.1.2.${"a".repeat(64)}`,
      `${operationId}.${prepared.prepared.digest}.1.0.not-hex`,
    ]) {
      const badReq = new Request("http://internal/community-broadcast-bundle", {
        method: "POST",
        headers: {
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
          [INTERNAL_BUNDLE_TRUST_HEADER]: badHdr,
        },
      })
      expect(verifyInternalBundleTrustHeader(badReq, secret, targetUserId)).toBeNull()
    }
    expect((await durable.fetch(tamperedReq)).status).toBe(400)

    // 5. Online fast-path rejects mismatched claims, extra keys, and malformed envelopes with 400.
    getWebSockets.mockReturnValue([browserWs])
    for (const badBody of [
      "[]",
      JSON.stringify({
        operationId,
        operationDigest: "0".repeat(64),
        events: prepared.prepared.envelopes,
        communityContract: BUSINESS_SCHEMA_VERSION,
      }),
      JSON.stringify({
        operationId,
        operationDigest: prepared.prepared.digest,
        events: [{ schemaVersion: BUSINESS_SCHEMA_VERSION, type: 123 }],
        communityContract: BUSINESS_SCHEMA_VERSION,
      }),
      JSON.stringify({
        operationId,
        operationDigest: prepared.prepared.digest,
        events: prepared.prepared.envelopes,
        communityContract: BUSINESS_SCHEMA_VERSION,
        extra: true,
      }),
    ]) {
      const badOnlineReq = new Request("http://internal/community-broadcast-bundle", {
        method: "POST",
        headers: {
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
          [INTERNAL_USER_TARGET_HEADER]: encodeURIComponent(targetUserId),
          [INTERNAL_BUNDLE_TRUST_HEADER]: trustHeader,
        },
        body: badBody,
      })
      expect((await durable.fetch(badOnlineReq)).status).toBe(400)
    }
  })
})
