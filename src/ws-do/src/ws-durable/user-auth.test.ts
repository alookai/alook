import {
  BUSINESS_SCHEMA_VERSION,
  COMMUNITY_CONTRACT_HEADER,
  WS_EVENTS,
  WS_UPGRADE_AUTH_HEADER,
  decodeCommunityBrowserEventBatch,
  deriveCommunityDeliveryOperationId,
  prepareCommunityDeliveryEvents,
  signSdkWsTicket,
  signWsUpgradeAuth,
  utf8ByteLength,
} from "@alook/shared"
import { makeD1Error } from "@alook/shared/db/resilience-testing"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createMockWebSocket, type MockWebSocket } from "../__mocks__/cf"
import { INTERNAL_USER_TARGET_HEADER } from "../internal-user-broadcast"
import {
  CFResponse,
  WebSocketDurableObject,
  cleanupHarness,
  createAuthUserSocket,
  createDO,
  createUserSocket,
  flushAsyncWork,
  mockCreateDb,
  mockEncodeCommunityBrowserEventBatchForContract,
  mockGetChannelForMember,
  mockGetCoMemberUserIds,
  mockGetFriendUserIds,
  mockGetValidSession,
  mockGetValidSessionByIdForUser,
  mockGetValidSessionWithIdentity,
  mockGetActiveSdkAccessCode,
  mockListReadableChannelsForUser,
  mockHasOwnerBotTasks,
  mockLogWarn,
  mockStubFetch,
  mockUpdateProfile,
  mockWithD1Retry,
  postCommunityBroadcast,
  readSentFrames,
  resetHarness,
  sendWsJson,
} from "./test-harness"
import { handleUpgrade } from "../routes/upgrade"
import { MAX_OWNED_BOT_RUNTIME_ENTRIES } from "./internal"
import { BOT_RUNTIME_RESYNC_COOLDOWN_MS, OWNED_BOT_RUNTIME_KEY } from "./owned-bot-runtime"

type Durable = InstanceType<typeof WebSocketDurableObject>

const ANA_IDENTITY = { userId: "user-42", name: "Ana", discriminator: "0012" }
const OWNER_IDENTITY = { userId: "u_owner", name: "gus", discriminator: "1813" }
const ATTACKER_IDENTITY = { userId: "attacker", name: "Attacker", discriminator: "0066" }

function setupAuthUserDO(userId = "user-42", count = 1, overrides: Record<string, unknown> = {}) {
  const result = createDO()
  const sockets = Array.from({ length: count }, () => createAuthUserSocket(userId, overrides))
  result.getWebSockets.mockReturnValue(sockets)
  return { ...result, ws: sockets[0]!, sockets }
}

function createUnauthSocket(targetUserId?: string) {
  return createUserSocket({
    userId: "",
    authenticated: false,
    ...(targetUserId !== undefined ? { targetUserId } : {}),
  })
}

function sendAuth(durable: Durable, ws: MockWebSocket, extra: Record<string, unknown> = {}) {
  return sendWsJson(durable, ws, {
    type: "auth",
    token: "valid-token",
    communityContract: BUSINESS_SCHEMA_VERSION,
    ...extra,
  })
}

function postOwnedBotRuntime(
  durable: Durable,
  body?: Record<string, unknown>,
  targetUserId: string | null = "u_owner",
) {
  const headers: Record<string, string> = targetUserId
    ? { "Content-Type": "application/json", [INTERNAL_USER_TARGET_HEADER]: targetUserId }
    : {}
  return durable.fetch(new Request("http://internal/owned-bot-runtime", {
    method: "POST",
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  }))
}

async function enableRealD1Retry() {
  const { withD1Retry } = await vi.importActual<typeof import("@alook/shared/db")>("@alook/shared/db")
  mockWithD1Retry.mockImplementation(async <T>(fn: () => Promise<T>): Promise<T> =>
    withD1Retry(fn, { baseDelayMs: 0 }))
}

function makeNonMatchingSocket(kind: "none" | "unauthenticated" | "other-user" | "daemon") {
  const ws = createMockWebSocket()
  ws.serializeAttachment({
    communityContract: kind === "daemon" ? undefined : BUSINESS_SCHEMA_VERSION,
    type: kind === "daemon" ? "daemon" : "user",
    userId: kind === "other-user" ? "other" : "user-42",
    authenticated: kind !== "unauthenticated",
  })
  return ws
}

describe("WebSocketDurableObject", () => {
  beforeEach(() => resetHarness())
  afterEach(() => cleanupHarness())

  it("delivers preview output to current owner sockets without DO storage or replay progress", async () => {
    const { durable, getWebSockets, storage, store } = createDO()
    const owner = createAuthUserSocket("owner")
    const other = createAuthUserSocket("other")
    const ownerState = owner.deserializeAttachment()
    getWebSockets.mockReturnValue([owner, other])

    const event = {
      type: "community:bot.pii",
      machineId: "machine",
      botId: "bot",
      requestId: "preview",
      result: { status: "complete", snapshot: { revision: 1, plugins: [] }, output: "private-output-fixture" },
    }
    const response = await postCommunityBroadcast(durable, "owner", event)

    expect(await response.json()).toEqual({ sent: 1 })
    expect(owner.send).toHaveBeenCalledWith(JSON.stringify({ ...event, schemaVersion: BUSINESS_SCHEMA_VERSION }))
    expect(other.send).not.toHaveBeenCalled()
    expect(storage.put).not.toHaveBeenCalled()
    expect(owner.deserializeAttachment()).toEqual(ownerState)
    expect(JSON.stringify([...store])).not.toContain(event.result.output)
  })

  describe("fetch — strict community broadcast", () => {
    const event = {
      type: "community:status.update",
      userId: "user-42",
      statusEmoji: null,
      statusText: "ready",
    }

    it("delivers a validated self-event to the authenticated target socket", async () => {
      const { durable, ws } = setupAuthUserDO()

      const res = await postCommunityBroadcast(durable, "user-42", event)

      expect(res.status).toBe(200)
      await expect(res.json()).resolves.toEqual({ sent: 1 })
      expect(ws.send).toHaveBeenCalledWith(JSON.stringify({ ...event, schemaVersion: BUSINESS_SCHEMA_VERSION }))
    })

    it("rejects removed-version, invalid, and oversized frames before socket delivery", async () => {
      const { durable, ws } = setupAuthUserDO()

      expect((await postCommunityBroadcast(durable, "user-42", JSON.stringify({ ...event, contractVersion: 1 }))).status).toBe(400)
      expect((await postCommunityBroadcast(durable, "user-42", JSON.stringify({ ...event, extra: true }))).status).toBe(400)
      expect((await postCommunityBroadcast(durable, "user-42", "x".repeat(65_537))).status).toBe(400)
      expect(ws.send).not.toHaveBeenCalled()
    })
  })

  it("gates single content, preserves removal controls, and reports transient D1 failure", async () => {
    const { durable, ws: socket } = setupAuthUserDO()
    const typing = { type: "community:typing.start", channelId: "private", userId: "author" }

    mockListReadableChannelsForUser.mockResolvedValueOnce([])
    await expect((await postCommunityBroadcast(durable, "user-42", typing)).json()).resolves.toEqual({ sent: 0 })
    expect(socket.send).not.toHaveBeenCalled()

    const cause = new Error("D1_ERROR: Failed to get session commit token")
    const error = new Error("Failed query", { cause })
    mockListReadableChannelsForUser.mockRejectedValueOnce(error)
    expect((await postCommunityBroadcast(durable, "user-42", typing)).status).toBe(503)
    expect(mockLogWarn).toHaveBeenCalledWith("community_content_access_failed", {
      targetUserId: "user-42", error: String(error), cause: cause.message,
    })
    expect(socket.send).not.toHaveBeenCalled()

    const control = { type: "community:channel.membership.change", channelId: "private", serverId: "server", userId: "user-42", relation: "access", present: false }
    expect((await postCommunityBroadcast(durable, "user-42", control)).status).toBe(200)
    expect(socket.send).toHaveBeenCalledOnce()
  })

  it.each(["none", "unauthenticated", "other-user", "daemon"] as const)(
    "skips single-content D1 checks for %s sockets after strict validation",
    async (kind) => {
      const { durable, getWebSockets } = createDO()
      const ws = makeNonMatchingSocket(kind)
      getWebSockets.mockReturnValue(kind === "none" ? [] : [ws])
      const event = { type: "community:typing.start", channelId: "private", userId: "author" }
      mockListReadableChannelsForUser.mockRejectedValue(new Error("offline D1 must not run"))

      expect((await postCommunityBroadcast(durable, "user-42", { ...event, extra: true })).status).toBe(400)
      await expect((await postCommunityBroadcast(durable, "user-42", event)).json()).resolves.toEqual({ sent: 0 })
      expect(mockCreateDb).not.toHaveBeenCalled()
      expect(mockListReadableChannelsForUser).not.toHaveBeenCalled()
      expect(ws.send).not.toHaveBeenCalled()
    },
  )

  describe("fetch — strict community ordered bundle", () => {
    const events = [
      {
        type: "community:message.create",
        profiles: [{ id: "author", name: "Alice", discriminator: "0001", avatar: null, avatarVersion: 0 }],
        channelId: "ch-1",
        message: {
          id: "m-1",
          channelId: "ch-1",
          replyToId: null,
          clientNonce: null,
          attachments: [],
          seq: 1,
          authorId: "author",
          authorName: "Alice",
          authorAvatarVersion: 0,
          content: "hello",
          type: "chat",
          createdAt: "2026-08-18T00:00:00.000Z",
        },
      },
      { type: "community:unread.bump", userId: "user-42", channelId: "ch-1", isMention: false },
      { type: "community:mention.create", userId: "user-42", messageId: "m-1", channelId: "ch-1", authorName: "Alice" },
    ]

    async function requestFor(
      inputEvents: readonly unknown[] = events,
      overrides: {
        operationId?: string
        operationDigest?: string
        contract?: typeof BUSINESS_SCHEMA_VERSION
      } = {},
    ): Promise<Request> {
      const contract = overrides.contract ?? BUSINESS_SCHEMA_VERSION
      const prepared = await prepareCommunityDeliveryEvents(inputEvents, contract)
      if (!prepared.ok) throw new Error(`invalid fixture: ${prepared.reason}`)
      return new Request("http://internal/community-broadcast-bundle", {
        method: "POST",
        headers: {
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
          [INTERNAL_USER_TARGET_HEADER]: encodeURIComponent("user-42"),
        },
        body: JSON.stringify({
          operationId: overrides.operationId ?? await deriveCommunityDeliveryOperationId("m-1"),
          operationDigest: overrides.operationDigest ?? prepared.prepared.digest,
          events: prepared.prepared.envelopes,
          communityContract: contract,
        }),
      })
    }

    it.each([
      ["recover", 2, 200, 1],
      ["revoked", 2, 200, 0],
      ["exhausted", 4, 503, 0],
      ["permanent", 1, 503, 0],
      ["healthy", 1, 200, 1],
    ] as const)("uses real D1 retries for %s access checks on both routes", async (mode, calls, status, sent) => {
      await enableRealD1Retry()
      for (const bundle of [false, true]) {
        const { durable, ws } = setupAuthUserDO()
        mockListReadableChannelsForUser.mockReset()
        const failure = makeD1Error(mode === "permanent" ? "sqlite_constraint" : "internal_error")
        if (mode !== "permanent" && failure.cause instanceof Error) {
          failure.cause.message = "D1_ERROR: Failed to get session commit token: internal error; reference = fixture"
        }
        if (mode === "exhausted" || mode === "permanent") {
          mockListReadableChannelsForUser.mockRejectedValue(failure)
        } else {
          mockListReadableChannelsForUser.mockResolvedValue(mode === "revoked" ? [] : [{ id: "ch-1" }])
          if (mode !== "healthy") mockListReadableChannelsForUser.mockRejectedValueOnce(failure)
        }
        const response = bundle
          ? await durable.fetch(await requestFor([events[0]]))
          : await postCommunityBroadcast(durable, "user-42", events[0]!)
        expect(response.status).toBe(status)
        expect(mockListReadableChannelsForUser).toHaveBeenCalledTimes(calls)
        expect(ws.send).toHaveBeenCalledTimes(sent)
        if (mode === "revoked") {
          expect(await response.json()).toMatchObject(bundle ? { status: "cancelled", reason: "access-revoked" } : { sent: 0 })
        }
      }
    })

    it("cancels revoked content without changing progress, and retries transient failures", async () => {
      const { durable, ws } = setupAuthUserDO()
      const request = await requestFor()
      const original = ws.deserializeAttachment()
      const body = await request.clone().json() as { operationId: string; operationDigest: string; events: unknown[] }

      mockListReadableChannelsForUser.mockResolvedValueOnce([])
      const denied = await durable.fetch(request.clone())
      expect(await denied.json()).toEqual({
        status: "cancelled",
        reason: "access-revoked",
        targetUserId: "user-42",
        operationId: body.operationId,
        operationDigest: body.operationDigest,
        eventCount: body.events.length,
      })
      expect(ws.send).not.toHaveBeenCalled()
      expect(ws.close).not.toHaveBeenCalled()
      expect(ws.deserializeAttachment()).toEqual(original)

      const cause = new Error("D1_ERROR: Failed to get session commit token")
      const error = new Error("Failed query", { cause })
      mockListReadableChannelsForUser.mockRejectedValueOnce(error)
      expect((await durable.fetch(request.clone())).status).toBe(503)
      expect(mockLogWarn).toHaveBeenCalledWith("community_delivery_access_failed", {
        targetUserId: "user-42", error: String(error), cause: cause.message,
      })
      expect(ws.send).not.toHaveBeenCalled()
      expect(ws.close).not.toHaveBeenCalled()

      expect((await durable.fetch(request.clone())).status).toBe(200)
      expect(ws.send).toHaveBeenCalledTimes(1)

      await postCommunityBroadcast(durable, "user-42", {
        type: "community:channel.membership.change",
        serverId: null,
        channelId: "ch-1",
        userId: "user-42",
        relation: "access",
        present: false,
      })
      mockListReadableChannelsForUser.mockResolvedValueOnce([])
      expect(((await (await durable.fetch(request.clone())).json()) as { status?: string }).status).toBe("cancelled")
      expect((await durable.fetch(request.clone())).status).toBe(200)
      expect(ws.send).toHaveBeenCalledTimes(3)
    })

    it("closes only the throwing socket with 4000 when ws.send throws while keeping healthy sibling sockets open", async () => {
      const { durable, getWebSockets } = setupAuthUserDO()
      const broken = createAuthUserSocket()
      const healthy = createAuthUserSocket()
      broken.send.mockImplementation(() => {
        throw new Error("socket send failed")
      })
      getWebSockets.mockReturnValue([broken, healthy])

      const response = await durable.fetch(await requestFor())
      expect(response.status).toBe(503)
      expect(await response.json()).toMatchObject({
        status: "incomplete",
        matched: 2,
        enqueued: 1,
        failed: 1,
      })
      expect(broken.close).toHaveBeenCalledExactlyOnceWith(4000, "Delivery failed")
      expect(healthy.send).toHaveBeenCalledTimes(1)
      expect(healthy.close).not.toHaveBeenCalled()
    })

    it("reads current sockets only after concurrent authorization awaits", async () => {
      const { durable, getWebSockets, ws: old } = setupAuthUserDO()
      const releases: Array<(rows: Array<{ id: string }>) => void> = []
      mockListReadableChannelsForUser.mockImplementation(() => new Promise((resolve) => releases.push(resolve)))

      const request = await requestFor()
      const first = durable.fetch(request.clone())
      await vi.waitFor(() => expect(releases).toHaveLength(1))
      const second = durable.fetch(request.clone())
      await vi.waitFor(() => expect(releases).toHaveLength(2))

      const current = createAuthUserSocket()
      getWebSockets.mockReturnValue([current])
      releases[1]!([{ id: "ch-1" }])
      await second
      releases[0]!([{ id: "ch-1" }])
      await first

      expect(old.send).not.toHaveBeenCalled()
      expect(current.send).toHaveBeenCalledTimes(2)
    })

    it("rejects an invalid internal target before decoding the bundle", async () => {
      const { durable } = createDO()
      const response = await durable.fetch(new Request(
        "http://internal/community-broadcast-bundle",
        { headers: { [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION) }, method: "POST", body: "{}" },
      ))

      expect(response.status).toBe(400)
      await expect(response.json()).resolves.toMatchObject({
        status: "invalid",
        operationId: null,
        code: "invalid_request",
      })
    })

    it("sends one batch frame to every authenticated tab", async () => {
      const { durable, sockets: [first, second] } = setupAuthUserDO("user-42", 2)

      const response = await durable.fetch(await requestFor())

      expect(response.status).toBe(200)
      const receipt = await response.json() as Record<string, unknown>
      expect(receipt).toMatchObject({ status: "complete", eventCount: 3, matched: 2, enqueued: 2, failed: 0 })
      for (const tab of [first!, second!]) {
        expect(tab.send).toHaveBeenCalledTimes(1)
        expect(readSentFrames(tab)[0]).toMatchObject({
          type: `community:events.batch.v${BUSINESS_SCHEMA_VERSION}`,
          events: expect.any(Array),
        })
      }
    })

    it("retires old authenticated business sockets and delivers only the current tab", async () => {
      const { durable, getWebSockets } = createDO()
      const old = [undefined, 1, 2, 3, BUSINESS_SCHEMA_VERSION - 1].map((version) => {
        const ws = createMockWebSocket()
        ws.serializeAttachment({
          type: "user",
          userId: "user-42",
          authenticated: true,
          sessionId: "test-session",
          sessionValidUntil: Date.now() + 60_000,
          ...(version === undefined ? {} : { communityContract: version }),
        })
        return ws
      })
      const current = createAuthUserSocket()
      getWebSockets.mockReturnValue([...old, current])

      const change = { type: "community:channel.membership.change", channelId: "thread", serverId: "server", userId: "user-42", relation: "notify", present: true }
      const request = await requestFor([change])

      expect((await durable.fetch(request.clone())).status).toBe(200)
      for (const ws of old) {
        expect(ws.send).toHaveBeenCalledWith(JSON.stringify({
          type: "auth.error",
          error: "Unsupported community contract",
          communityContract: BUSINESS_SCHEMA_VERSION,
        }))
        expect(ws.close).toHaveBeenCalledWith(1008, "Unsupported community contract")
        expect(ws.deserializeAttachment()).toMatchObject({ authenticated: false })
      }
      const frame = readSentFrames(current)[0]!
      expect(frame.type).toBe(`community:events.batch.v${BUSINESS_SCHEMA_VERSION}`)
      expect(await decodeCommunityBrowserEventBatch(frame)).toMatchObject({ ok: true, events: [change] })
    })

    const resourceEvents = [
      {
        ...events[0],
        message: {
          ...events[0]!.message,
          channelId: "ch-1",
          authorAvatar: null,
          replyToId: null,
          clientNonce: null,
          attachments: [
            { id: "att-b", name: "é 😀.bin", url: "/b", thumbnailUrl: null, contentType: null, sizeBytes: null, width: null, height: null },
            { id: "att-a", name: "photo.png", url: "/a", thumbnailUrl: "/thumb", contentType: "image/png", sizeBytes: 1024, width: 640, height: 480 },
          ],
          embeds: [null, { unknown: "raw" }, { title: "é 😀", fields: [{ name: "key", value: "value", inline: true }] }],
        },
      },
      ...events.slice(1),
    ]

    it("delivers exact current resources with edge SHA-256 operationDigest to three tabs", async () => {
      const { durable, sockets } = setupAuthUserDO("user-42", 3)
      const request = await requestFor(resourceEvents)
      const source = await request.clone().json() as { operationId: string; operationDigest: string; events: unknown[] }

      expect((await durable.fetch(request.clone())).status).toBe(200)
      for (const ws of sockets) {
        const frame = ws.send.mock.calls[0]![0] as string
        expect(await decodeCommunityBrowserEventBatch(JSON.parse(frame))).toMatchObject({ ok: true, events: resourceEvents })
        expect(utf8ByteLength(frame)).toBe(new TextEncoder().encode(frame).byteLength)
        expect(JSON.parse(frame).events).toEqual(source.events)
        expect(JSON.parse(frame).operationDigest).toBe(source.operationDigest)
        expect(JSON.parse(frame).type).toBe(`community:events.batch.v${BUSINESS_SCHEMA_VERSION}`)
      }
    })

    it("rejects missing, old and future internal contracts and weak current resource bytes before delivery", async () => {
      const { durable, ws } = setupAuthUserDO()
      const request = await requestFor()
      const body = await request.clone().json() as { communityContract?: number; events: Array<{ message?: Record<string, unknown> }> }

      for (const version of [undefined, 1, 2, 3, BUSINESS_SCHEMA_VERSION - 1, BUSINESS_SCHEMA_VERSION + 1]) {
        const candidate = { ...body, communityContract: version }
        expect((await durable.fetch(new Request(request.url, { method: "POST", headers: request.headers, body: JSON.stringify(candidate) }))).status).toBe(400)
      }
      for (const version of [null, String(BUSINESS_SCHEMA_VERSION - 1)]) {
        const headers = new Headers(request.headers)
        if (version === null) headers.delete(COMMUNITY_CONTRACT_HEADER)
        else headers.set(COMMUNITY_CONTRACT_HEADER, version)
        expect((await durable.fetch(new Request(request.url, { method: "POST", headers, body: JSON.stringify(body) }))).status).toBe(400)
      }
      const weak = structuredClone(body)
      delete weak.events[0]!.message!.channelId
      expect((await durable.fetch(new Request(request.url, { method: "POST", headers: request.headers, body: JSON.stringify(weak) }))).status).toBe(400)
      expect(ws.send).not.toHaveBeenCalled()

      expect((await durable.fetch(request)).status).toBe(200)
      expect(ws.send).toHaveBeenCalledOnce()
    })

    it("sends zero frames when any event is invalid", async () => {
      const { durable, ws } = setupAuthUserDO()
      const prepared = await prepareCommunityDeliveryEvents(events)
      if (!prepared.ok) throw new Error("fixture must prepare")

      const response = await durable.fetch(new Request("http://internal/community-broadcast-bundle", {
        method: "POST",
        headers: {
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
          [INTERNAL_USER_TARGET_HEADER]: encodeURIComponent("user-42"),
        },
        body: JSON.stringify({
          operationId: await deriveCommunityDeliveryOperationId("m-1"),
          operationDigest: prepared.prepared.digest,
          events: [...prepared.prepared.envelopes, { schemaVersion: BUSINESS_SCHEMA_VERSION, type: "community:unknown" }],
          communityContract: BUSINESS_SCHEMA_VERSION,
        }),
      }))

      expect(response.status).toBe(400)
      expect(ws.send).not.toHaveBeenCalled()
    })

    it("reports 503 incomplete when a sibling tab send fails", async () => {
      const { durable, sockets: [first, second] } = setupAuthUserDO("user-42", 2)
      second!.send.mockImplementationOnce(() => { throw new Error("send failed") })

      const response = await durable.fetch(await requestFor())
      expect(response.status).toBe(503)
      await expect(response.json()).resolves.toMatchObject({
        status: "incomplete",
        matched: 2,
        enqueued: 1,
        failed: 1,
      })
      expect(first!.send).toHaveBeenCalledTimes(1)
    })

    it("treats a batch encoder invariant fault as all-socket zero-send", async () => {
      const { durable, sockets: [first, second] } = setupAuthUserDO("user-42", 2)
      mockEncodeCommunityBrowserEventBatchForContract.mockReturnValueOnce({
        ok: false,
        reason: "batch-invariant-oversized",
        byteLength: 328_705,
      })

      const response = await durable.fetch(await requestFor())
      expect(response.status).toBe(503)
      await expect(response.json()).resolves.toMatchObject({
        status: "incomplete",
        matched: 2,
        enqueued: 0,
        failed: 2,
      })
      expect(first!.send).not.toHaveBeenCalled()
      expect(second!.send).not.toHaveBeenCalled()
    })

    it.each(["none", "unauthenticated", "other-user", "daemon"] as const)(
      "returns an exact zero-matched completion without D1 for %s sockets",
      async (kind) => {
        const { durable, getWebSockets } = createDO()
        const ws = makeNonMatchingSocket(kind)
        getWebSockets.mockReturnValue(kind === "none" ? [] : [ws])
        mockListReadableChannelsForUser.mockRejectedValue(new Error("offline D1 must not run"))

        const request = await requestFor()
        const body = await request.clone().json() as { operationId: string; operationDigest: string; events: unknown[] }
        const invalid = await requestFor(events, { operationDigest: "0".repeat(64) })
        expect((await durable.fetch(invalid)).status).toBe(400)

        const response = await durable.fetch(request)
        expect(response.status).toBe(200)
        await expect(response.json()).resolves.toMatchObject({
          status: "complete",
          operationId: body.operationId,
          operationDigest: body.operationDigest,
          eventCount: body.events.length,
          matched: 0,
          enqueued: 0,
          failed: 0,
        })
        expect(mockCreateDb).not.toHaveBeenCalled()
        expect(mockListReadableChannelsForUser).not.toHaveBeenCalled()
        expect(mockEncodeCommunityBrowserEventBatchForContract).not.toHaveBeenCalled()
        expect(ws.send).not.toHaveBeenCalled()
      },
    )

    it("checks current access when a target connects after zero-match completion", async () => {
      const { durable, getWebSockets } = createDO()
      getWebSockets.mockReturnValue([])
      const request = await requestFor()

      await expect((await durable.fetch(request.clone())).json()).resolves.toMatchObject({ matched: 0, enqueued: 0 })
      expect(mockCreateDb).not.toHaveBeenCalled()

      const ws = createAuthUserSocket()
      getWebSockets.mockReturnValue([ws])
      mockListReadableChannelsForUser.mockResolvedValueOnce([])
      await expect((await durable.fetch(request.clone())).json()).resolves.toMatchObject({ status: "cancelled", targetUserId: "user-42" })
      expect(ws.send).not.toHaveBeenCalled()

      await expect((await durable.fetch(request.clone())).json()).resolves.toMatchObject({ matched: 1, enqueued: 1 })
      expect(mockListReadableChannelsForUser).toHaveBeenCalledTimes(2)
      expect(ws.send).toHaveBeenCalledOnce()
    })

    it("returns zero matches when the last target closes during its access query", async () => {
      const { durable, getWebSockets, ws } = setupAuthUserDO()
      let release!: (rows: Array<{ id: string }>) => void
      mockListReadableChannelsForUser.mockImplementation(() => new Promise((resolve) => { release = resolve }))

      const pending = durable.fetch(await requestFor())
      await vi.waitFor(() => expect(mockListReadableChannelsForUser).toHaveBeenCalledOnce())
      getWebSockets.mockReturnValue([])
      release([{ id: "ch-1" }])

      await expect((await pending).json()).resolves.toMatchObject({ matched: 0, enqueued: 0 })
      expect(mockEncodeCommunityBrowserEventBatchForContract).not.toHaveBeenCalled()
      expect(ws.send).not.toHaveBeenCalled()
      expect(ws.deserializeAttachment()).toMatchObject({
        communityContract: BUSINESS_SCHEMA_VERSION,
        type: "user",
        userId: "user-42",
        authenticated: true,
        sessionId: "test-session",
        sessionValidUntil: expect.any(Number),
      })
    })
  })

  describe("fetch — WebSocket upgrade", () => {
    it("returns 101 for valid WebSocket upgrade", async () => {
      const { durable } = createDO()
      const res = await durable.fetch(new Request("http://internal/?userId=u1", { headers: { Upgrade: "websocket" } }))

      expect(res.status).toBe(101)
      expect((res as unknown as CFResponse).webSocket).toBeDefined()
    })

    it("returns 426 for non-WebSocket request", async () => {
      const { durable } = createDO()
      const res = await durable.fetch(new Request("http://internal/"))

      expect(res.status).toBe(426)
    })

    it("attaches an unauthenticated ConnectionState on upgrade", async () => {
      const { durable, ctx } = createDO()
      await durable.fetch(new Request("http://internal/?userId=u1", { headers: { Upgrade: "websocket" } }))

      const serverWs = (ctx.acceptWebSocket as ReturnType<typeof vi.fn>).mock.calls[0][0]
      expect(serverWs.deserializeAttachment()).toMatchObject({
        type: "user",
        userId: "",
        targetUserId: "u1",
        authenticated: false,
      })
    })
  })

  describe("webSocketMessage — auth flow", () => {
    it("echoes an exact connection nonce only for an authenticated user", async () => {
      const { durable } = createDO()
      const ws = createAuthUserSocket("user-42", { targetUserId: "user-42" })

      await sendWsJson(durable, ws, { type: "connection.ping", nonce: "resume_123" })

      expect(ws.send).toHaveBeenCalledOnce()
      expect(ws.send).toHaveBeenCalledWith(JSON.stringify({ type: "connection.pong", nonce: "resume_123" }))
      expect(ws.close).not.toHaveBeenCalled()
    })

    it("closes a pre-authenticated connection validation request", async () => {
      const { durable } = createDO()
      const ws = createUnauthSocket("user-42")

      await sendWsJson(durable, ws, { type: "connection.ping", nonce: "resume_123" })

      expect(ws.close).toHaveBeenCalledWith(1008, "Not authenticated")
      expect(ws.send).not.toHaveBeenCalled()
    })

    it.each([
      { type: "connection.ping", nonce: "" },
      { type: "connection.ping", nonce: "resume_123", extra: true },
      { type: "connection.ping", nonce: "a".repeat(65) },
      { type: "connection.pong", nonce: "resume_123" },
    ])("consumes invalid or client-response control frame %#", async (frame) => {
      const { durable } = createDO()
      const ws = createAuthUserSocket("user-42", { targetUserId: "user-42" })

      await sendWsJson(durable, ws, frame)

      expect(ws.send).not.toHaveBeenCalled()
      expect(ws.close).not.toHaveBeenCalled()
      expect(mockGetChannelForMember).not.toHaveBeenCalled()
    })

    it.each([[], {}, { type: 4 }, null, "text", 4])("ignores malformed control frames %j", async (frame) => {
      const { durable } = createDO()
      const ws = createAuthUserSocket("user-42", { targetUserId: "user-42" })

      await sendWsJson(durable, ws, frame)

      expect(ws.send).not.toHaveBeenCalled()
      expect(ws.close).not.toHaveBeenCalled()
      expect(mockGetChannelForMember).not.toHaveBeenCalled()
    })

    it("consumes connection validation frames from authenticated non-user sockets", async () => {
      const { durable } = createDO()
      const ws = createMockWebSocket()
      ws.serializeAttachment({ type: "daemon", daemonId: "daemon-1", userId: "user-42", authenticated: true })

      await sendWsJson(durable, ws, { type: "connection.ping", nonce: "resume_123" })

      expect(ws.send).not.toHaveBeenCalled()
      expect(ws.close).not.toHaveBeenCalled()
    })

    it("authenticates with valid token and sends auth.ok", async () => {
      const { durable } = createDO()
      mockGetValidSessionWithIdentity.mockResolvedValue(ANA_IDENTITY)
      const ws = createUnauthSocket("user-42")

      await sendAuth(durable, ws)

      expect(mockGetValidSessionWithIdentity).toHaveBeenCalledWith({}, "valid-token")
      expect(ws.send).toHaveBeenCalledWith(JSON.stringify({ type: "auth.ok", communityContract: BUSINESS_SCHEMA_VERSION }))
      expect(ws.deserializeAttachment()).toMatchObject({
        type: "user",
        userId: "user-42",
        targetUserId: "user-42",
        authenticated: true,
        sessionId: "test-session",
        sessionValidUntil: expect.any(Number),
        communityContract: BUSINESS_SCHEMA_VERSION,
        name: "Ana",
        discriminator: "0012",
      })
    })

    it.each([1, 2, 3, BUSINESS_SCHEMA_VERSION - 1])("refuses reauthentication from an obsolete business socket %s", async (version) => {
      const { durable } = createDO()
      mockGetValidSessionWithIdentity.mockResolvedValue(ANA_IDENTITY)
      const ws = createAuthUserSocket("user-42", { targetUserId: "user-42", communityContract: version })

      await sendAuth(durable, ws)

      expect(ws.close).toHaveBeenCalledWith(1008, "Unsupported community contract")
      expect(ws.send).toHaveBeenCalledWith(JSON.stringify({
        type: "auth.error",
        error: "Unsupported community contract",
        communityContract: BUSINESS_SCHEMA_VERSION,
      }))
      expect(readSentFrames(ws).every((frame) => frame.type !== "auth.ok")).toBe(true)
    })

    it.each([undefined, 1, 2, 3, BUSINESS_SCHEMA_VERSION - 1, BUSINESS_SCHEMA_VERSION + 1])(
      "rejects requested contract %s before storing current authentication",
      async (version) => {
        const { durable } = createDO()
        mockGetValidSessionWithIdentity.mockResolvedValue(ANA_IDENTITY)
        const ws = createUnauthSocket("user-42")

        await sendWsJson(durable, ws, {
          type: "auth",
          token: "valid-token",
          ...(version === undefined ? {} : { communityContract: version }),
        })

        expect(ws.deserializeAttachment()).toMatchObject({ authenticated: false })
        expect(ws.close).toHaveBeenCalledWith(1008, "Unsupported community contract")
        expect(ws.send).toHaveBeenCalledWith(JSON.stringify({
          type: "auth.error",
          error: "Unsupported community contract",
          communityContract: BUSINESS_SCHEMA_VERSION,
        }))
      },
    )

    it("confirms the explicit current contract on first authentication", async () => {
      const { durable } = createDO()
      mockGetValidSessionWithIdentity.mockResolvedValue(ANA_IDENTITY)
      const ws = createUnauthSocket("user-42")

      await sendAuth(durable, ws)

      expect(ws.deserializeAttachment()).toMatchObject({ authenticated: true, communityContract: BUSINESS_SCHEMA_VERSION })
      expect(ws.send).toHaveBeenCalledWith(JSON.stringify({ type: "auth.ok", communityContract: BUSINESS_SCHEMA_VERSION }))
    })

    it("retries a transient session lookup before authenticating", async () => {
      const { durable } = createDO()
      mockGetValidSessionWithIdentity
        .mockRejectedValueOnce(new Error("SQLITE_BUSY"))
        .mockResolvedValueOnce(ANA_IDENTITY)
      mockWithD1Retry.mockImplementation(async (fn) => {
        try { return await fn() } catch { return fn() }
      })
      const ws = createUnauthSocket("user-42")

      await sendAuth(durable, ws)

      expect(mockWithD1Retry).toHaveBeenCalledWith(expect.any(Function), { route: "ws-do:user-auth-session" })
      expect(mockGetValidSessionWithIdentity).toHaveBeenCalledTimes(2)
      expect(ws.send).toHaveBeenCalledWith(JSON.stringify({ type: "auth.ok", communityContract: BUSINESS_SCHEMA_VERSION }))
      expect(ws.close).not.toHaveBeenCalled()
    })

    it("first authenticated user connection broadcasts online presence and starts a snapshot", async () => {
      const { durable } = createDO()
      mockGetValidSessionWithIdentity.mockResolvedValue(ANA_IDENTITY)
      mockGetFriendUserIds.mockResolvedValue(["friend-1"])
      mockStubFetch.mockImplementation(async (request: Request) =>
        new CFResponse(
          request.url.includes("/check-user-online")
            ? JSON.stringify({ online: false })
            : JSON.stringify({ sent: 1 }),
        ),
      )
      const ws = createUnauthSocket("user-42")

      await sendAuth(durable, ws)
      await flushAsyncWork()

      const requests = mockStubFetch.mock.calls.map(([request]) => request as Request)
      expect(requests.some((request) => request.method === "POST" && request.url.endsWith("/community-broadcast"))).toBe(true)
      expect(requests.some((request) => request.method === "GET" && request.url.includes("/check-user-online"))).toBe(true)
    })

    it("second authenticated user connection does not duplicate the online presence transition", async () => {
      const { durable } = setupAuthUserDO()
      mockGetValidSessionWithIdentity.mockResolvedValue(ANA_IDENTITY)
      mockGetFriendUserIds.mockResolvedValue(["friend-1"])
      mockStubFetch.mockResolvedValue(new CFResponse(JSON.stringify({ online: false })))
      const ws = createUnauthSocket("user-42")

      await sendAuth(durable, ws)
      await flushAsyncWork()

      const requests = mockStubFetch.mock.calls.map(([request]) => request as Request)
      expect(requests.some((request) => request.method === "POST" && request.url.endsWith("/broadcast"))).toBe(false)
      expect(requests.some((request) => request.method === "GET" && request.url.includes("/check-user-online"))).toBe(true)
    })

    it("closes an attacker token before auth.ok across router and victim-target DO", async () => {
      const { durable, ctx, env } = createDO()
      mockGetValidSessionWithIdentity.mockResolvedValue(ATTACKER_IDENTITY)
      ;(env.WS_DO.get as ReturnType<typeof vi.fn>).mockReturnValue({
        fetch: (request: Request) => durable.fetch(request),
      })
      const request = new Request("http://localhost/?userId=victim", { headers: { Upgrade: "websocket" } })
      const requestLog = { info: vi.fn() }

      await handleUpgrade({
        request,
        env,
        url: new URL(request.url),
        traceId: "trace-pr0",
        log: { child: vi.fn(() => requestLog) } as any,
      })
      const accepted = (ctx.acceptWebSocket as ReturnType<typeof vi.fn>).mock.calls[0][0]

      await sendAuth(durable, accepted, { token: "attacker-session-token" })
      await flushAsyncWork()

      expect(accepted.close).toHaveBeenCalledWith(1008, "Unauthorized")
      expect(accepted.send).not.toHaveBeenCalled()
      expect(mockGetCoMemberUserIds).not.toHaveBeenCalled()
      expect(mockStubFetch).not.toHaveBeenCalled()
      expect(env.WS_DO.idFromName).toHaveBeenCalledWith("user:victim")
      expect(mockLogWarn).toHaveBeenCalledWith("user websocket target mismatch", {
        source: "auth",
        targetUserId: "victim",
        authenticatedUserId: "attacker",
      })
      expect(JSON.stringify(mockLogWarn.mock.calls)).not.toContain("attacker-session-token")
    })

    it("invalidates a historical authenticated mismatch before re-auth close", async () => {
      const { durable, ws } = setupAuthUserDO("attacker")
      mockGetValidSessionWithIdentity.mockResolvedValue(ATTACKER_IDENTITY)

      await sendAuth(durable, ws, { token: "attacker-session-token" })

      expect(ws.deserializeAttachment()).toMatchObject({ type: "user", userId: "attacker", authenticated: false })
      expect(ws.close).toHaveBeenCalledWith(1008, "Unauthorized")

      await durable.webSocketClose(ws as any, 1000, "test complete", true)
      await flushAsyncWork()

      expect(mockGetCoMemberUserIds).not.toHaveBeenCalled()
      expect(mockStubFetch).not.toHaveBeenCalled()
    })

    it("keeps a correctly bound socket authenticated until mismatch close handling", async () => {
      const { durable, ws } = setupAuthUserDO("victim", 1, { targetUserId: "victim" })
      mockGetValidSessionWithIdentity.mockResolvedValue(ATTACKER_IDENTITY)
      mockGetFriendUserIds.mockResolvedValue(["friend-1"])
      mockStubFetch.mockResolvedValue(new CFResponse(JSON.stringify({ sent: 1 })))

      await sendAuth(durable, ws, { token: "attacker-session-token" })

      expect(ws.deserializeAttachment()).toMatchObject({
        communityContract: BUSINESS_SCHEMA_VERSION,
        type: "user",
        userId: "victim",
        targetUserId: "victim",
        authenticated: true,
        sessionId: "test-session",
        sessionValidUntil: expect.any(Number),
      })

      await durable.webSocketClose(ws as any, 1000, "test complete", true)
      await flushAsyncWork()

      const [request] = mockStubFetch.mock.calls[0] as [Request]
      expect(await request.clone().json()).toEqual({
        schemaVersion: BUSINESS_SCHEMA_VERSION,
        type: "community:presence.update",
        userId: "victim",
        online: false,
      })
    })

    it("closes with 1008 on invalid token", async () => {
      const { durable } = createDO()
      mockGetValidSessionWithIdentity.mockResolvedValue(null)
      const ws = createUnauthSocket()

      await sendAuth(durable, ws, { token: "bad" })

      expect(ws.close).toHaveBeenCalledWith(1008, "Unauthorized")
      expect(ws.send).not.toHaveBeenCalled()
      expect(mockGetValidSessionWithIdentity).toHaveBeenCalledTimes(1)
    })

    it("closes with 1008 when auth message has no token", async () => {
      const { durable } = createDO()
      const ws = createUnauthSocket()

      await sendWsJson(durable, ws, { type: "auth", communityContract: BUSINESS_SCHEMA_VERSION })

      expect(ws.close).toHaveBeenCalledWith(1008, "Unauthorized")
      expect(ws.send).not.toHaveBeenCalled()
      expect(mockGetValidSession).not.toHaveBeenCalled()
    })

    it("closes with 1008 when auth message has empty string token", async () => {
      const { durable } = createDO()
      const ws = createUnauthSocket()

      await sendAuth(durable, ws, { token: "" })

      expect(ws.close).toHaveBeenCalledWith(1008, "Unauthorized")
      expect(ws.send).not.toHaveBeenCalled()
      expect(mockGetValidSession).not.toHaveBeenCalled()
    })

    it("closes unauthenticated connection sending non-auth message", async () => {
      const { durable } = createDO()
      const ws = createUnauthSocket()

      await sendWsJson(durable, ws, { type: "some-event" })

      expect(ws.close).toHaveBeenCalledWith(1008, "Not authenticated")
    })

    it("closes with 1008 when session token is expired (getValidSession returns null)", async () => {
      const { durable } = createDO()
      mockGetValidSessionWithIdentity.mockResolvedValue(null)
      const ws = createUnauthSocket()

      await sendAuth(durable, ws, { token: "expired-token" })

      expect(ws.close).toHaveBeenCalledWith(1008, "Unauthorized")
      expect(ws.send).not.toHaveBeenCalled()
      expect(ws.deserializeAttachment()).toMatchObject({ type: "user", userId: "", authenticated: false })
    })

    it("closes on invalid JSON", async () => {
      const { durable } = createDO()
      const ws = createMockWebSocket()

      await durable.webSocketMessage(ws as any, "not-json")

      expect(ws.close).toHaveBeenCalledWith(1008, "Invalid JSON")
    })

    it("ignores binary messages on authenticated user sockets and closes unauthenticated binary/malformed/oversized frames (RedTeam P1-4)", async () => {
      const { durable } = createDO()
      const authWs = createAuthUserSocket("user-42", { targetUserId: "user-42" })
      await durable.webSocketMessage(authWs as any, new ArrayBuffer(4))
      expect(authWs.close).not.toHaveBeenCalled()
      expect(authWs.send).not.toHaveBeenCalled()

      await durable.webSocketMessage(authWs as any, JSON.stringify({ type: "noop", pad: "x".repeat(70_000) }))
      expect(authWs.close).toHaveBeenCalledWith(1009, "Message too big")

      const unauthBinary = createUnauthSocket("user-42")
      await durable.webSocketMessage(unauthBinary as any, new ArrayBuffer(4))
      expect(unauthBinary.close).toHaveBeenCalledWith(1008, "Not authenticated")

      const unauthBig = createUnauthSocket("user-42")
      await durable.webSocketMessage(unauthBig as any, JSON.stringify({ type: "auth", token: "a".repeat(5_000) }))
      expect(unauthBig.close).toHaveBeenCalledWith(1009, "Message too big")

      for (const frame of [{}, [], { type: 123 }, null, "hello", 42]) {
        const ws = createUnauthSocket("user-42")
        await sendWsJson(durable, ws, frame)
        expect(ws.close, `unauth frame ${JSON.stringify(frame)}`).toHaveBeenCalledWith(1008, "Not authenticated")
      }
    })

    it("enforces per-IP cap (429) without harming authenticated sockets and closes timed-out sockets on alarm (RedTeam P1-4)", async () => {
      vi.useFakeTimers()
      const { durable, getWebSockets, storage } = createDO()
      const authWs = createAuthUserSocket("u1", { targetUserId: "u1" })
      const unauthSockets = Array.from({ length: 4 }, (_, idx) =>
        createUserSocket({
          userId: "",
          targetUserId: "u1",
          authenticated: false,
          authDeadlineMs: 1_000 + idx * 100,
          clientIpKey: "ip-a",
        }),
      )
      getWebSockets.mockReturnValue([authWs, ...unauthSockets])

      const rejected = await durable.fetch(new Request("http://internal/?userId=u1", {
        headers: { Upgrade: "websocket", "X-Alook-Client-Ip-Key": "ip-a" },
      }))
      expect(rejected.status).toBe(429)
      expect(rejected.headers.get("Retry-After")).toBe("5")
      expect(authWs.close).not.toHaveBeenCalled()

      // Below cap: accepts socket, stamps authDeadlineMs, schedules alarm, and closes on timeout.
      const now = Date.now()
      const expiredWs = createUserSocket({ userId: "", targetUserId: "u1", authenticated: false, authDeadlineMs: now + 10_000 })
      const freshWs = createUserSocket({ userId: "", targetUserId: "u1", authenticated: false, authDeadlineMs: now + 15_000 })
      getWebSockets.mockReturnValue([authWs, expiredWs, freshWs])
      const accepted = await durable.fetch(new Request("http://internal/?userId=u1", { headers: { Upgrade: "websocket" } }))
      expect(accepted.status).toBe(101)
      for (let i = 0; i < 6; i += 1) await Promise.resolve()
      expect(storage.setAlarm).toHaveBeenCalled()

      vi.advanceTimersByTime(10_001)
      await durable.alarm()
      expect(expiredWs.close).toHaveBeenCalledWith(1008, "Auth timeout")
      expect(freshWs.close).not.toHaveBeenCalled()
      expect(authWs.close).not.toHaveBeenCalled()
      expect(storage.setAlarm).toHaveBeenLastCalledWith(now + 15_000)

      // Authenticating the last unauthenticated socket cancels the auth-timeout alarm immediately.
      mockGetValidSessionWithIdentity.mockResolvedValueOnce({ userId: "u1", name: "User", discriminator: "0001", sessionId: "s_auth", expiresAt: "2099-01-01T00:00:00.000Z" } as any)
      const soloUnauth = createUserSocket({ userId: "", targetUserId: "u1", authenticated: false, authDeadlineMs: now + 20_000 })
      getWebSockets.mockReturnValue([soloUnauth])
      storage.deleteAlarm.mockClear()
      await sendAuth(durable, soloUnauth)
      for (let i = 0; i < 6; i += 1) await Promise.resolve()
      expect(storage.deleteAlarm).toHaveBeenCalledTimes(1)

      // Last unauthenticated socket closes before timeout -> cancels alarm; even if a racing alarm fires on the idle user DO, it does not fall into room/machine storage lookups.
      getWebSockets.mockReturnValue([])
      storage.get.mockClear()
      storage.list.mockClear()
      storage.deleteAlarm.mockClear()
      await durable.webSocketClose(freshWs as any, 1000, "early disconnect", true)
      expect(storage.deleteAlarm).toHaveBeenCalledTimes(1)
      await durable.alarm()
      expect(storage.get).not.toHaveBeenCalled()
      expect(storage.list).not.toHaveBeenCalled()
    })
  })

  it("refuses the retired machine-token handshake without querying credentials", async () => {
    const { durable } = createDO()
    const ws = createMockWebSocket()
    ws.serializeAttachment({ type: "user", targetUserId: "user-1", authenticated: false })

    await sendWsJson(durable, ws, { type: "auth", machineToken: "al_retired", daemonId: "old-daemon" })

    expect(ws.close).toHaveBeenCalledWith(1008, "Unauthorized")
    expect(mockGetValidSessionWithIdentity).not.toHaveBeenCalled()
  })

  describe("webSocketError", () => {
    it("closes with 1011", async () => {
      const { durable } = createDO()
      const ws = createMockWebSocket()

      await durable.webSocketError(ws as any, new Error("boom"))

      expect(ws.close).toHaveBeenCalledWith(1011, "Internal error")
    })
  })

  describe("webSocketClose — user characterization", () => {
    it("keeps user presence online while another authenticated tab remains", async () => {
      const { durable, sockets: [closing] } = setupAuthUserDO("user-1", 2)

      await durable.webSocketClose(closing as any, 1000, "test complete", true)
      await flushAsyncWork()

      expect(mockGetCoMemberUserIds).not.toHaveBeenCalled()
      expect(mockStubFetch).not.toHaveBeenCalled()
    })

    it("keeps user presence online when auto-reply already removed the closing tab", async () => {
      const { durable, getWebSockets } = createDO()
      const closing = createAuthUserSocket("user-1")
      const other = createAuthUserSocket("user-1")
      getWebSockets.mockReturnValue([other])

      await durable.webSocketClose(closing as any, 1000, "test complete", true)
      await flushAsyncWork()

      expect(mockGetCoMemberUserIds).not.toHaveBeenCalled()
      expect(mockStubFetch).not.toHaveBeenCalled()
    })

    it("broadcasts offline presence when the last authenticated user tab closes", async () => {
      const { durable, ws: closing } = setupAuthUserDO("user-1")
      mockGetFriendUserIds.mockResolvedValue(["friend-1"])
      mockStubFetch.mockResolvedValue(new CFResponse(JSON.stringify({ sent: 1 })))

      await durable.webSocketClose(closing as any, 1000, "test complete", true)
      await flushAsyncWork()

      const [request] = mockStubFetch.mock.calls[0] as [Request]
      expect(await request.clone().json()).toEqual({
        schemaVersion: BUSINESS_SCHEMA_VERSION,
        type: "community:presence.update",
        userId: "user-1",
        online: false,
      })
    })
  })
})

describe("persisted user session lease", () => {
  beforeEach(() => resetHarness())
  afterEach(() => cleanupHarness())

  const statusUpdate = (statusText: string) => ({
    type: "community:status.update",
    userId: "user-42",
    statusEmoji: null,
    statusText,
  })

  it.each(["revoked", "historical"] as const)("does not deliver private events to a %s session", async (mode) => {
    const { durable, getWebSockets } = createDO()
    const ws = createMockWebSocket()
    ws.serializeAttachment({
      communityContract: BUSINESS_SCHEMA_VERSION,
      type: "user",
      userId: "user-42",
      authenticated: true,
      ...(mode === "historical" ? {} : { sessionId: "old-session", sessionValidUntil: 0 }),
    })
    getWebSockets.mockReturnValue([ws])
    mockGetValidSessionByIdForUser.mockResolvedValue(null)

    await postCommunityBroadcast(durable, "user-42", statusUpdate("private"))

    expect(ws.send).not.toHaveBeenCalled()
    expect(ws.close).toHaveBeenCalledWith(1008, "Session expired or revoked")
    expect(ws.deserializeAttachment()).toMatchObject({ authenticated: false })
  })

  it("retries transient D1 errors on session refresh and recovers without disconnecting", async () => {
    await enableRealD1Retry()
    const expiresAt = new Date(Date.now() + 120_000).toISOString()
    const { durable, ws } = setupAuthUserDO("user-42", 1, { sessionId: "live-session", sessionValidUntil: 0 })
    mockGetValidSessionByIdForUser
      .mockRejectedValueOnce(makeD1Error("internal_error"))
      .mockResolvedValueOnce({ expiresAt })

    const res = await postCommunityBroadcast(durable, "user-42", statusUpdate("recovered"))

    expect(res.status).toBe(200)
    expect(mockGetValidSessionByIdForUser).toHaveBeenCalledTimes(2)
    expect(ws.close).not.toHaveBeenCalled()
    expect(ws.send).toHaveBeenCalledOnce()
  })

  it("keeps the socket open on sustained D1 session refresh failure while refusing private delivery", async () => {
    const { durable, ws } = setupAuthUserDO("user-42", 1, { sessionId: "live-session", sessionValidUntil: 0 })
    mockGetValidSessionByIdForUser.mockRejectedValue(new Error("D1 unavailable"))

    const res = await postCommunityBroadcast(durable, "user-42", statusUpdate("private"))
    expect(res.status).toBe(503)
    expect(ws.send).not.toHaveBeenCalled()
    expect(ws.close).not.toHaveBeenCalled()
    expect(ws.deserializeAttachment()).toMatchObject({ authenticated: true, sessionValidUntil: 0 })

    await sendWsJson(durable, ws, { type: "connection.ping", nonce: "stay-alive" })
    expect(ws.close).not.toHaveBeenCalled()
    expect(ws.send).toHaveBeenCalledWith(JSON.stringify({ type: "connection.pong", nonce: "stay-alive" }))
  })

  it("refreshes a hibernated valid session and caps its lease at session expiry", async () => {
    const { durable } = createDO()
    const expiresAt = new Date(Date.now() + 10_000).toISOString()
    const ws = createAuthUserSocket("user-42", { sessionId: "session", sessionValidUntil: 0 })
    mockGetValidSessionByIdForUser.mockResolvedValue({ expiresAt })

    await sendWsJson(durable, ws, { type: "connection.ping", nonce: "ping" })

    expect(mockGetValidSessionByIdForUser).toHaveBeenCalledWith({}, "session", "user-42")
    expect(ws.deserializeAttachment()).toMatchObject({ sessionValidUntil: Date.parse(expiresAt) })
    expect(ws.close).not.toHaveBeenCalled()
  })
})

describe("current socket frame version admission", () => {
  beforeEach(() => resetHarness())
  afterEach(() => cleanupHarness())

  it.each([undefined, BUSINESS_SCHEMA_VERSION - 1, BUSINESS_SCHEMA_VERSION + 1])(
    "closes a current authenticated socket for community frame version %s before side effects",
    async (version) => {
      const { durable } = createDO()
      const ws = createAuthUserSocket("user-42", { sessionId: "session" })
      const state = ws.deserializeAttachment()

      await sendWsJson(durable, ws, {
        type: "community:status.update",
        schemaVersion: version,
        userId: "user-42",
        statusEmoji: null,
        statusText: "Must not publish",
      })

      expect(ws.close).toHaveBeenCalledWith(1008, "Unsupported community contract")
      expect(mockUpdateProfile).not.toHaveBeenCalled()
      expect(ws.send).not.toHaveBeenCalled()
      expect(ws.deserializeAttachment()).toEqual(state)
    },
  )

  it("sends one atomic BOT_RUNTIME_SNAPSHOT on auth & bot.runtime_resync and replaces per-machine state atomically", async () => {
    const { durable, getWebSockets } = createDO()
    getWebSockets.mockReturnValue([])
    const cloneA = {
      id: "c_0123456789abcdef",
      purpose: "Hydrate on refresh",
      status: "working" as const,
      createdAt: "2026-12-13T10:00:00.000Z",
      workingSince: "2026-12-13T10:01:00.000Z",
      model: "gpt-5.4",
    }

    // Seed two bots on m_1, one on m_2; legacy omitted-clones upsert preserves bot_1 clones
    expect((await postOwnedBotRuntime(durable, { op: "upsert_bot", botId: "bot_1", machineId: "m_1", online: true, state: "working", clones: [cloneA] })).status).toBe(200)
    expect((await postOwnedBotRuntime(durable, { op: "upsert_bot", botId: "bot_ghost", machineId: "m_1", online: true, state: "working", clones: [cloneA] })).status).toBe(200)
    expect((await postOwnedBotRuntime(durable, { op: "upsert_bot", botId: "bot_2", machineId: "m_2", online: true, state: "idle", clones: [] })).status).toBe(200)
    expect((await postOwnedBotRuntime(durable, { op: "upsert_bot", botId: "bot_1", machineId: "m_1", online: true, state: "working" })).status).toBe(200)

    mockGetValidSessionWithIdentity.mockResolvedValue(OWNER_IDENTITY)
    const ws1 = createUnauthSocket("u_owner")
    getWebSockets.mockReturnValue([ws1])
    await sendAuth(durable, ws1)
    await flushAsyncWork()

    expect(readSentFrames(ws1).filter((f) => f.type === "community:bot.runtime_snapshot")).toEqual([{
      type: "community:bot.runtime_snapshot",
      bots: [
        { botId: "bot_1", machineId: "m_1", online: true, state: "working", clones: [cloneA] },
        { botId: "bot_ghost", machineId: "m_1", online: true, state: "working", clones: [cloneA] },
        { botId: "bot_2", machineId: "m_2", online: true, state: "idle", clones: [] },
      ],
      snapshotAt: expect.any(String),
      schemaVersion: BUSINESS_SCHEMA_VERSION,
    }])

    // replace_machine clears bot_1 ghost clones & purges deleted bot_ghost without touching m_2
    ws1.send.mockClear()
    expect((await postOwnedBotRuntime(durable, { op: "replace_machine", machineId: "m_1", bots: [{ botId: "bot_1", online: true, state: "idle" }] })).status).toBe(200)
    expect(readSentFrames(ws1)).toEqual([{
      type: "community:bot.runtime_update",
      bots: [{ botId: "bot_1", machineId: "m_1", online: true, state: "idle", clones: [] }],
      removedBotIds: ["bot_ghost"],
      schemaVersion: BUSINESS_SCHEMA_VERSION,
    }])

    // offline_machine marks m_1 offline without touching m_2; bot.runtime_resync replies with atomic snapshot
    ws1.send.mockClear()
    expect((await postOwnedBotRuntime(durable, { op: "offline_machine", machineId: "m_1" })).status).toBe(200)
    expect(readSentFrames(ws1)).toEqual([{
      type: "community:bot.runtime_update",
      bots: [{ botId: "bot_1", machineId: "m_1", online: false, state: "offline", clones: [] }],
      schemaVersion: BUSINESS_SCHEMA_VERSION,
    }])

    ws1.send.mockClear()
    mockHasOwnerBotTasks.mockResolvedValueOnce(true)
    await sendWsJson(durable, ws1, { type: "community:bot.runtime_resync", schemaVersion: BUSINESS_SCHEMA_VERSION })
    await flushAsyncWork()
    expect(readSentFrames(ws1)).toEqual([{
      type: "community:bot.runtime_snapshot",
      bots: [
        { botId: "bot_2", machineId: "m_2", online: true, state: "idle", clones: [] },
        { botId: "bot_1", machineId: "m_1", online: false, state: "offline", clones: [] },
      ],
      snapshotAt: expect.any(String),
      schemaVersion: BUSINESS_SCHEMA_VERSION,
    }, {
      type: "community:bot_task.update",
      botId: "*",
      channelId: "*",
      messageId: "*",
      state: "sync",
      updatedAt: expect.any(String),
      schemaVersion: BUSINESS_SCHEMA_VERSION,
    }])
  })

  it("skips duplicate owned-bot-runtime updates when unchanged and clears clones only on explicit clones: []", async () => {
    const { durable, ws } = setupAuthUserDO("u_owner")
    const postJson = (body: Record<string, unknown>) => postOwnedBotRuntime(durable, body).then((r) => r.json())
    const snapshot = [{
      id: "c_0123456789abcdef",
      purpose: "Dedupe test",
      status: "working" as const,
      createdAt: "2026-12-13T10:00:00.000Z",
      workingSince: "2026-12-13T10:01:00.000Z",
      model: "gpt-5.4",
    }]

    await expect(postJson({ op: "upsert_bot", botId: "bot_1", machineId: "m_1", online: true, state: "working", clones: snapshot })).resolves.toEqual({ sent: 1, changed: true })
    await expect(postJson({ op: "upsert_bot", botId: "bot_1", machineId: "m_1", online: true, state: "working", clones: snapshot })).resolves.toEqual({ sent: 0, changed: false })
    await expect(postJson({ op: "upsert_bot", botId: "bot_1", machineId: "m_1", online: true, state: "working" })).resolves.toEqual({ sent: 0, changed: false })
    const withBackend = [{ ...snapshot[0]!, backend: "claude" }]
    await expect(postJson({ op: "upsert_bot", botId: "bot_1", machineId: "m_1", online: true, state: "working", clones: withBackend })).resolves.toEqual({ sent: 1, changed: true })
    await expect(postJson({ op: "upsert_bot", botId: "bot_1", machineId: "m_1", online: true, state: "working", clones: withBackend })).resolves.toEqual({ sent: 0, changed: false })
    await expect(postJson({ op: "upsert_bot", botId: "bot_1", machineId: "m_1", online: true, state: "idle", clones: [] })).resolves.toEqual({ sent: 1, changed: true })
    await expect(postJson({ op: "upsert_bot", botId: "bot_1", machineId: "m_1", online: true, state: "idle", clones: [] })).resolves.toEqual({ sent: 0, changed: false })
    expect(ws.send).toHaveBeenCalledTimes(3)
  })

  it("preserveOnlineState on replace_machine keeps online idle bots idle and working bots working while still clearing stale working bots and handling cold reconnect", async () => {
    const { durable, ws } = setupAuthUserDO("u_owner")
    const postJson = (body: Record<string, unknown>) => postOwnedBotRuntime(durable, body).then((r) => r.json())
    const clone = {
      id: "c_0123456789abcdef",
      purpose: "Active clone",
      status: "working" as const,
      createdAt: "2026-12-19T00:00:00.000Z",
      workingSince: "2026-12-19T00:01:00.000Z",
      model: "gpt-5.4",
    }

    await postJson({ op: "upsert_bot", botId: "bot_idle", machineId: "m_1", online: true, state: "idle", clones: [clone] })
    await postJson({ op: "upsert_bot", botId: "bot_work", machineId: "m_1", online: true, state: "working", clones: [clone] })
    await postJson({ op: "upsert_bot", botId: "bot_stale", machineId: "m_1", online: true, state: "working", clones: [clone] })
    ws.send.mockClear()

    // In-place ready resend: bot_idle (with idle/bound clones) and bot_work both keep state + clones!
    await expect(postJson({
      op: "replace_machine",
      machineId: "m_1",
      bots: [
        { botId: "bot_idle", online: true, state: "working", preserveExistingClones: true, preserveOnlineState: true },
        { botId: "bot_work", online: true, state: "working", preserveExistingClones: true, preserveOnlineState: true },
        { botId: "bot_stale", online: true, state: "idle", preserveExistingClones: false, preserveOnlineState: false },
      ],
    })).resolves.toEqual({ sent: 1, changed: true })
    // Only bot_stale changed (cleared to idle); bot_idle did NOT resurrect to working, bot_work kept working + clones!
    expect(readSentFrames(ws)).toEqual([{
      type: "community:bot.runtime_update",
      bots: [{ botId: "bot_stale", machineId: "m_1", online: true, state: "idle", clones: [] }],
      schemaVersion: BUSINESS_SCHEMA_VERSION,
    }])

    // Second identical resend emits 0 updates (bot_idle stays idle, bot_work stays working with clone).
    ws.send.mockClear()
    await expect(postJson({
      op: "replace_machine",
      machineId: "m_1",
      bots: [
        { botId: "bot_idle", online: true, state: "working", preserveExistingClones: true, preserveOnlineState: true },
        { botId: "bot_work", online: true, state: "working", preserveExistingClones: true, preserveOnlineState: true },
        { botId: "bot_stale", online: true, state: "idle", preserveExistingClones: false, preserveOnlineState: false },
      ],
    })).resolves.toEqual({ sent: 0, changed: false })
    expect(ws.send).not.toHaveBeenCalled()

    // Offline -> cold reconnect transitions running bot_work back to working and bot_idle to idle.
    await postJson({ op: "offline_machine", machineId: "m_1" })
    ws.send.mockClear()
    await expect(postJson({
      op: "replace_machine",
      machineId: "m_1",
      bots: [
        { botId: "bot_idle", online: true, state: "idle", preserveExistingClones: false, preserveOnlineState: false },
        { botId: "bot_work", online: true, state: "working", preserveExistingClones: true, preserveOnlineState: true },
      ],
    })).resolves.toEqual({ sent: 1, changed: true })
    expect(readSentFrames(ws)).toEqual([{
      type: "community:bot.runtime_update",
      bots: [
        { botId: "bot_idle", machineId: "m_1", online: true, state: "idle", clones: [] },
        { botId: "bot_work", machineId: "m_1", online: true, state: "working", clones: [] },
      ],
      removedBotIds: ["bot_stale"],
      schemaVersion: BUSINESS_SCHEMA_VERSION,
    }])
  })

  it("bounds ownedBotRuntime to MAX_OWNED_BOT_RUNTIME_ENTRIES by evicting oldest bots on overflow", async () => {
    const { durable, getWebSockets } = createDO()
    getWebSockets.mockReturnValue([])
    const overflow = 5
    const total = MAX_OWNED_BOT_RUNTIME_ENTRIES + overflow
    for (let i = 0; i < total; i += 1) {
      const res = await postOwnedBotRuntime(durable, {
        op: "upsert_bot",
        botId: `bot_${i}`,
        machineId: "m_1",
        online: true,
        state: "working",
        clones: [{ id: `c_${String(i).padStart(16, "0")}`, purpose: `Task ${i}`, status: "working", createdAt: "2026-12-13T10:00:00.000Z" }],
      })
      expect(res.status).toBe(200)
    }

    mockGetValidSessionWithIdentity.mockResolvedValue(OWNER_IDENTITY)
    const ws = createUnauthSocket("u_owner")
    getWebSockets.mockReturnValue([ws])
    await sendAuth(durable, ws)
    await flushAsyncWork()

    const snap = readSentFrames<{ type?: string; bots?: Array<{ botId: string }> }>(ws)
      .find((f) => f.type === "community:bot.runtime_snapshot")
    const hydratedBotIds = (snap?.bots ?? []).map((b) => b.botId)
    expect(hydratedBotIds).toHaveLength(MAX_OWNED_BOT_RUNTIME_ENTRIES)
    for (let i = 0; i < overflow; i += 1) expect(hydratedBotIds).not.toContain(`bot_${i}`)
    expect(hydratedBotIds[0]).toBe(`bot_${overflow}`)
    expect(hydratedBotIds.at(-1)).toBe(`bot_${total - 1}`)
  })

  it("persists ownedBotRuntime across User DO hibernation, replays atomically on auth, and deletes storage when removed", async () => {
    const { durable, ctx, env, getWebSockets, storage, store } = createDO()
    getWebSockets.mockReturnValue([])
    expect((await postOwnedBotRuntime(durable, {
      op: "upsert_bot",
      botId: "bot_hibernated",
      machineId: "m_1",
      online: true,
      state: "working",
      clones: [{
        id: "c_fedcba9876543210",
        purpose: "Survive DO hibernation",
        status: "working",
        createdAt: "2026-12-15T01:00:00.000Z",
        workingSince: "2026-12-15T01:02:00.000Z",
        model: "gpt-5.4",
      }],
    })).status).toBe(200)
    expect(store.has(OWNED_BOT_RUNTIME_KEY)).toBe(true)

    const wokenDurable = new WebSocketDurableObject(ctx, env)
    mockGetValidSessionWithIdentity.mockResolvedValue(OWNER_IDENTITY)
    const ws = createUnauthSocket("u_owner")
    getWebSockets.mockReturnValue([ws])
    await sendAuth(wokenDurable, ws)
    await flushAsyncWork()

    expect(readSentFrames(ws)).toContainEqual(expect.objectContaining({
      type: "community:bot.runtime_snapshot",
      bots: [expect.objectContaining({ botId: "bot_hibernated", state: "working" })],
    }))

    const removeRes = await postCommunityBroadcast(wokenDurable, "u_owner", {
      type: "community:bot.runtime_update",
      bots: [],
      removedBotIds: ["bot_hibernated"],
    })
    expect(removeRes.status).toBe(200)
    expect(storage.delete).toHaveBeenCalledWith(OWNED_BOT_RUNTIME_KEY)
    expect(store.has(OWNED_BOT_RUNTIME_KEY)).toBe(false)
  })

  it("summarizes owned bot runtime from single store across hibernation for GET /bots", async () => {
    const { durable, ctx, env, getWebSockets } = createDO()
    getWebSockets.mockReturnValue([])
    const readSummary = (target: Durable) => postOwnedBotRuntime(target, undefined, null).then((r) => r.json())

    expect((await postOwnedBotRuntime(durable, {
      op: "upsert_bot",
      botId: "bot_live",
      machineId: "m_1",
      online: true,
      state: "working",
      clones: [
        { id: "c_1", purpose: "Task A", status: "working", createdAt: "2026-12-15T01:00:00.000Z" },
        { id: "c_2", purpose: "Task B", status: "idle", createdAt: "2026-12-15T01:01:00.000Z" },
      ],
    })).status).toBe(200)

    const woken = new WebSocketDurableObject(ctx, env)
    await expect(readSummary(woken)).resolves.toEqual({
      bots: { bot_live: { online: true, activityState: "running", workingClones: 1, totalClones: 2 } },
    })

    // Clone-to-zero clears clones while keeping main-bot working
    expect((await postOwnedBotRuntime(woken, { op: "upsert_bot", botId: "bot_live", machineId: "m_1", online: true, state: "working", clones: [] })).status).toBe(200)
    await expect(readSummary(woken)).resolves.toEqual({
      bots: { bot_live: { online: true, activityState: "running", workingClones: 0, totalClones: 0 } },
    })

    // Offline transition resets online/activityState/clones cleanly; remove_bot deletes entry
    expect((await postOwnedBotRuntime(woken, { op: "offline_machine", machineId: "m_1" })).status).toBe(200)
    await expect(readSummary(woken)).resolves.toEqual({
      bots: { bot_live: { online: false, activityState: "idle", workingClones: 0, totalClones: 0 } },
    })
    expect((await postOwnedBotRuntime(woken, { op: "remove_bot", botId: "bot_live" })).status).toBe(200)
    await expect(readSummary(woken)).resolves.toEqual({ bots: {} })
  })

  it("cleans legacy owned-bot-clones/activity keys on cold wake, isolates users, validates /owned-bot-runtime payloads, and throttles/orders resync snapshots", async () => {
    vi.useFakeTimers()
    // 1. Cold-DO legacy key cleanup (only when owned-bot-runtime is absent)
    const { durable, getWebSockets, storage, store } = createDO()
    store.set("owned-bot-clones", { bot_legacy: [{ id: "c_old", purpose: "Ghost", status: "working", createdAt: "2026-12-10T00:00:00.000Z" }] })
    store.set("owned-bot-activity", { bot_legacy: "running" })
    getWebSockets.mockReturnValue([])
    await expect((await postOwnedBotRuntime(durable, undefined, null)).json()).resolves.toEqual({ bots: {} })
    expect(store.has("owned-bot-clones")).toBe(false)
    expect(store.has("owned-bot-activity")).toBe(false)
    expect(storage.delete).toHaveBeenCalledWith("owned-bot-clones")
    expect(storage.delete).toHaveBeenCalledWith("owned-bot-activity")

    // 2. Validation (400 on missing/invalid target header, unknown op, or missing required fields)
    expect((await postOwnedBotRuntime(durable, { op: "remove_bot", botId: "b1" }, null)).status).toBe(400)
    expect((await postOwnedBotRuntime(durable, { op: "unknown_op" })).status).toBe(400)
    expect((await postOwnedBotRuntime(durable, { op: "upsert_bot", botId: "b1" })).status).toBe(400)

    // 3. Cross-user isolation: u_stranger never receives u_owner's BOT_RUNTIME_UPDATE
    const ownerWs = createAuthUserSocket("u_owner", { sessionId: "s1" })
    const strangerWs = createAuthUserSocket("u_stranger", { sessionId: "s2" })
    getWebSockets.mockReturnValue([ownerWs, strangerWs])
    expect((await postOwnedBotRuntime(durable, { op: "upsert_bot", botId: "bot_priv", machineId: "m_1", online: true, state: "working", clones: [] })).status).toBe(200)
    expect(ownerWs.send).toHaveBeenCalledTimes(1)
    expect(strangerWs.send).not.toHaveBeenCalled()

    // 4. Per-socket resync throttle/coalescing + monotonic seq drop + auth.ok exempt from cooldown
    ownerWs.send.mockClear()
    mockHasOwnerBotTasks.mockClear()
    let resolveSlowTasks!: (hasTasks: boolean) => void
    mockHasOwnerBotTasks.mockReturnValueOnce(new Promise((r) => { resolveSlowTasks = r }))
    const resyncFrame = { type: "community:bot.runtime_resync", schemaVersion: BUSINESS_SCHEMA_VERSION }
    const firstResync = sendWsJson(durable, ownerWs, resyncFrame)
    await Promise.resolve()
    // Burst while in-flight is coalesced (still only 1 task lookup)
    await sendWsJson(durable, ownerWs, resyncFrame)
    expect(mockHasOwnerBotTasks).toHaveBeenCalledTimes(1)

    // Newer auth.ok on same socket (e.g. re-auth handshake) is exempt from cooldown and supersedes slow resync via monotonic seq
    ownerWs.serializeAttachment({ type: "user", userId: "", targetUserId: "u_owner", authenticated: false })
    mockGetValidSessionWithIdentity.mockResolvedValue(OWNER_IDENTITY)
    mockHasOwnerBotTasks.mockResolvedValueOnce(false)
    await sendAuth(durable, ownerWs)
    for (let i = 0; i < 6; i += 1) await Promise.resolve()
    expect(mockHasOwnerBotTasks).toHaveBeenCalledTimes(2)

    // Slow older resync finishes AFTER auth -> its late bot_task.update hint is dropped by monotonic seq guard
    resolveSlowTasks(true)
    await firstResync
    for (let i = 0; i < 6; i += 1) await Promise.resolve()
    expect(readSentFrames(ownerWs).filter((f) => f.type === "community:bot_task.update")).toEqual([])

    // Within cooldown, resync is throttled; after cooldown elapses, resync executes again
    await sendWsJson(durable, ownerWs, resyncFrame)
    expect(mockHasOwnerBotTasks).toHaveBeenCalledTimes(2)
    vi.advanceTimersByTime(BOT_RUNTIME_RESYNC_COOLDOWN_MS + 1)
    mockHasOwnerBotTasks.mockResolvedValueOnce(false)
    await sendWsJson(durable, ownerWs, resyncFrame)
    expect(mockHasOwnerBotTasks).toHaveBeenCalledTimes(3)
  })

  it("refreshes user session on /owned-bot-runtime, closes revoked sockets, and skips BOT_RUNTIME_UPDATE on revoked/unverified sockets (RedTeam P2-2)", async () => {
    const { durable, getWebSockets } = createDO()
    const revokedWs = createAuthUserSocket("u_owner", {
      targetUserId: "u_owner",
      sessionId: "sess_revoked",
      sessionValidUntil: Date.now() - 1_000,
    })
    const transientWs = createAuthUserSocket("u_owner", {
      targetUserId: "u_owner",
      sessionId: "sess_transient",
      sessionValidUntil: Date.now() - 1_000,
    })
    const validWs = createAuthUserSocket("u_owner", {
      targetUserId: "u_owner",
      sessionId: "sess_valid",
      sessionValidUntil: Date.now() + 60_000,
    })
    getWebSockets.mockReturnValue([revokedWs, transientWs, validWs])
    mockGetValidSessionByIdForUser
      .mockResolvedValueOnce(null)
      .mockRejectedValueOnce(new Error("D1 transient"))

    const res = await postOwnedBotRuntime(durable, {
      op: "upsert_bot",
      botId: "bot_1",
      machineId: "m_1",
      online: true,
      state: "working",
      clones: [],
    })
    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toEqual({ sent: 1, changed: true })
    expect(revokedWs.close).toHaveBeenCalledWith(1008, "Session expired or revoked")
    expect(revokedWs.send).not.toHaveBeenCalled()
    expect(transientWs.send).not.toHaveBeenCalled()
    expect(validWs.send).toHaveBeenCalledTimes(1)
  })

  it("single-flights expired session refreshes across multiple tabs and concurrent fetches sharing a sessionId", async () => {
    const { durable, getWebSockets } = createDO()
    const expiredAt = Date.now() - 1_000
    const tabs = Array.from({ length: 4 }, () =>
      createAuthUserSocket("u_multi", {
        targetUserId: "u_multi",
        sessionId: "sess_shared",
        sessionValidUntil: expiredAt,
      }),
    )
    getWebSockets.mockReturnValue(tabs)
    let resolveSession!: (val: { id: string; expiresAt: string }) => void
    mockGetValidSessionByIdForUser.mockImplementation(
      () => new Promise((resolve) => { resolveSession = resolve }),
    )

    const p1 = durable.fetch(new Request("http://internal/check-user-online?userId=u_multi"))
    const p2 = durable.fetch(new Request("http://internal/check-user-online?userId=u_multi"))
    await Promise.resolve()
    resolveSession({ id: "sess_shared", expiresAt: new Date(Date.now() + 3600_000).toISOString() })

    const [r1, r2] = await Promise.all([p1, p2])
    expect(r1.status).toBe(200)
    expect(r2.status).toBe(200)
    expect(mockGetValidSessionByIdForUser).toHaveBeenCalledTimes(1)
    for (const ws of tabs) {
      expect((ws.deserializeAttachment() as { sessionValidUntil?: number }).sessionValidUntil).toBeGreaterThan(Date.now())
    }
  })

  it("single-flights concurrent revocation and transient D1 errors across sibling tabs, and ignores stale outcomes after sessionId rotation", async () => {
    const statusEvent = {
      type: "community:status.update",
      userId: "u_multi",
      statusEmoji: null,
      statusText: "hello",
    }

    // 1. Concurrent revocation across 3 tabs sharing sessionId -> 1 D1 query, all tabs deactivated & closed, 0 deliveries
    const { durable: revDo, getWebSockets: revSockets } = createDO()
    const revTabs = Array.from({ length: 3 }, () =>
      createAuthUserSocket("u_multi", { targetUserId: "u_multi", sessionId: "sess_rev", sessionValidUntil: 0 }),
    )
    revSockets.mockReturnValue(revTabs)
    let resolveRevoke!: (v: null) => void
    mockGetValidSessionByIdForUser.mockImplementationOnce(() => new Promise((r) => { resolveRevoke = r }))
    const revP1 = postCommunityBroadcast(revDo, "u_multi", statusEvent)
    const revP2 = postCommunityBroadcast(revDo, "u_multi", statusEvent)
    await Promise.resolve()
    resolveRevoke(null)
    const [revR1, revR2] = await Promise.all([revP1, revP2])
    expect(revR1.status).toBe(200)
    expect(revR2.status).toBe(200)
    expect(mockGetValidSessionByIdForUser).toHaveBeenCalledTimes(1)
    for (const ws of revTabs) {
      expect(ws.deserializeAttachment()).toMatchObject({ authenticated: false })
      expect(ws.close).toHaveBeenCalledWith(1008, "Session expired or revoked")
      expect(ws.send).not.toHaveBeenCalled()
    }

    // 2. Concurrent transient D1 error across tabs -> 1 D1 query, 503 without closing tabs
    mockGetValidSessionByIdForUser.mockClear()
    const { durable: errDo, getWebSockets: errSockets } = createDO()
    const errTabs = Array.from({ length: 2 }, () =>
      createAuthUserSocket("u_multi", { targetUserId: "u_multi", sessionId: "sess_err", sessionValidUntil: 0 }),
    )
    errSockets.mockReturnValue(errTabs)
    let rejectTransient!: (e: Error) => void
    mockGetValidSessionByIdForUser.mockImplementationOnce(() => new Promise((_, rej) => { rejectTransient = rej }))
    const errP1 = postCommunityBroadcast(errDo, "u_multi", statusEvent)
    const errP2 = postCommunityBroadcast(errDo, "u_multi", statusEvent)
    await Promise.resolve()
    rejectTransient(new Error("D1 down"))
    const [errR1, errR2] = await Promise.all([errP1, errP2])
    expect(errR1.status).toBe(503)
    expect(errR2.status).toBe(503)
    expect(mockGetValidSessionByIdForUser).toHaveBeenCalledTimes(1)
    for (const ws of errTabs) {
      expect(ws.close).not.toHaveBeenCalled()
      expect(ws.send).not.toHaveBeenCalled()
    }

    // 3. Re-auth rotates sessionId mid-flight while old refresh resolves revoked or transient-error -> new session unaffected
    for (const mode of ["revoked", "transient-error"] as const) {
      mockGetValidSessionByIdForUser.mockClear()
      const { durable: rotDo, getWebSockets: rotSockets } = createDO()
      const ws = createAuthUserSocket("u_multi", {
        targetUserId: "u_multi",
        sessionId: "sess_old",
        sessionValidUntil: 0,
      })
      rotSockets.mockReturnValue([ws])
      let settleOld!: (action: () => void) => void
      mockGetValidSessionByIdForUser.mockImplementationOnce(() => new Promise((res, rej) => {
        settleOld = (fn) => {
          try { res(fn() as never) } catch (e) { rej(e) }
        }
      }))
      const deliveryPromise = postCommunityBroadcast(rotDo, "u_multi", statusEvent)
      await Promise.resolve()

      // Mid-flight re-auth rotates the socket onto a fresh valid session
      ws.serializeAttachment({
        ...(ws.deserializeAttachment() as Record<string, unknown>),
        sessionId: "sess_new",
        sessionValidUntil: Date.now() + 60_000,
      })

      settleOld(() => {
        if (mode === "transient-error") throw new Error("D1 transient")
        return null
      })
      const res = await deliveryPromise
      expect(res.status).toBe(200)
      expect(ws.close).not.toHaveBeenCalled()
      expect(ws.deserializeAttachment()).toMatchObject({ authenticated: true, sessionId: "sess_new" })
      expect(ws.send).toHaveBeenCalledTimes(1)
    }
  })

  describe("per-user-DO pre-auth per-IP cap and fair eviction", () => {
    function makeUpgradeRequest(userId: string, ipKey?: string) {
      const headers: Record<string, string> = { Upgrade: "websocket" }
      if (ipKey !== undefined) headers["X-Alook-Client-Ip-Key"] = ipKey
      return new Request(`http://internal/ws?userId=${encodeURIComponent(userId)}`, { headers })
    }

    function createLiveSocketDO(initialSockets: MockWebSocket[] = []) {
      const { durable, acceptWebSocket, getWebSockets } = createDO()
      const liveSockets: MockWebSocket[] = [...initialSockets]
      getWebSockets.mockImplementation(() => liveSockets)
      acceptWebSocket.mockImplementation((ws: MockWebSocket) => {
        ws.close.mockImplementation(() => {
          const idx = liveSockets.indexOf(ws)
          if (idx >= 0) liveSockets.splice(idx, 1)
        })
        liveSockets.push(ws)
      })
      return { durable, liveSockets }
    }

    it("caps a single attacker IP at 4 unauthenticated slots, evicts oldest attacker slot at cap 8 for legitimate victim, and never evicts authenticated sockets", async () => {
      vi.useFakeTimers()
      vi.setSystemTime(new Date("2026-12-20T00:00:00.000Z"))
      const existingAuth = createAuthUserSocket("user-42", { targetUserId: "user-42" })
      const { durable, liveSockets } = createLiveSocketDO([existingAuth])

      // Single IP can open at most 4 unauthenticated sockets; 5th gets 429.
      for (let i = 0; i < 4; i++) {
        vi.advanceTimersByTime(100)
        expect((await durable.fetch(makeUpgradeRequest("user-42", "attacker-ip-1"))).status).toBe(101)
      }
      expect((await durable.fetch(makeUpgradeRequest("user-42", "attacker-ip-1"))).status).toBe(429)

      const oldestAttackerSocket = liveSockets[1]!
      // Second attacker IP fills remaining 4 slots -> total 8 unauthenticated sockets.
      for (let i = 0; i < 4; i++) {
        vi.advanceTimersByTime(100)
        expect((await durable.fetch(makeUpgradeRequest("user-42", "attacker-ip-2"))).status).toBe(101)
      }
      expect(liveSockets.filter((ws) => !(ws.deserializeAttachment() as { authenticated?: boolean })?.authenticated)).toHaveLength(8)

      // Legitimate victim from a different IP STILL gets 101 and evicts oldest attacker socket with 1008.
      vi.advanceTimersByTime(100)
      expect((await durable.fetch(makeUpgradeRequest("user-42", "victim-ip"))).status).toBe(101)
      expect(oldestAttackerSocket.close).toHaveBeenCalledWith(1008, "Pre-auth slot reclaimed")
      expect(existingAuth.close).not.toHaveBeenCalled()

      // Victim authenticates cleanly on the accepted socket.
      const victimServerWs = liveSockets[liveSockets.length - 1]!
      mockGetValidSessionWithIdentity.mockResolvedValueOnce({
        ...ANA_IDENTITY,
        sessionId: "sess-victim",
        expiresAt: "2099-01-01T00:00:00.000Z",
      } as never)
      await sendAuth(durable, victimServerWs)
      expect(victimServerWs.deserializeAttachment()).toMatchObject({ authenticated: true, userId: "user-42" })
      expect(readSentFrames(victimServerWs)).toContainEqual({
        type: "auth.ok",
        communityContract: BUSINESS_SCHEMA_VERSION,
      })
    })

    it("remains compatible when X-Alook-Client-Ip-Key is absent (N-1 API) and evicts oldest unauthenticated socket at cap 8", async () => {
      vi.useFakeTimers()
      vi.setSystemTime(new Date("2026-12-20T00:00:00.000Z"))
      const { durable, liveSockets } = createLiveSocketDO()

      for (let i = 0; i < 8; i++) {
        vi.advanceTimersByTime(50)
        expect((await durable.fetch(makeUpgradeRequest("user-42"))).status).toBe(101)
      }
      const oldest = liveSockets[0]!
      vi.advanceTimersByTime(50)
      expect((await durable.fetch(makeUpgradeRequest("user-42"))).status).toBe(101)
      expect(oldest.close).toHaveBeenCalledWith(1008, "Pre-auth slot reclaimed")
      expect(liveSockets).toHaveLength(8)
    })

    it("skips closing/closed sockets when counting per-IP pre-auth slots and never invokes internal DO RPCs on Upgrade: websocket", async () => {
      const { durable, getWebSockets } = createDO()
      const closedSockets = Array.from({ length: 4 }, (_, idx) => {
        const ws = createUserSocket({
          userId: "",
          targetUserId: "user-42",
          authenticated: false,
          authDeadlineMs: 1_000 + idx,
          clientIpKey: "same-ip",
        })
        ;(ws as unknown as { readyState: number }).readyState = idx < 2 ? 2 : 3
        return ws
      })
      getWebSockets.mockReturnValue(closedSockets)

      const upgradeRes = await durable.fetch(makeUpgradeRequest("user-42", "same-ip"))
      expect(upgradeRes.status).toBe(101)
      for (const ws of closedSockets) expect(ws.close).not.toHaveBeenCalled()

      // Defense-in-depth inside DO: GET /owned-bot-runtime with Upgrade: websocket upgrades instead of running internal RPC
      const spoofedRpc = await durable.fetch(new Request("http://internal/owned-bot-runtime?userId=user-42", {
        method: "GET",
        headers: { Upgrade: "websocket" },
      }))
      expect(spoofedRpc.status).toBe(101)
    })

    it("ignores duplicate auth on an authenticated socket without clobbering focusedChannelIds or re-emitting snapshots", async () => {
      const { durable, ws } = setupAuthUserDO("user-42", 1, {
        targetUserId: "user-42",
        focusedServerId: "srv-1",
        focusedChannelIds: ["ch-1", "ch-2"],
      })
      mockGetValidSessionWithIdentity.mockResolvedValue(ANA_IDENTITY)
      mockGetValidSessionWithIdentity.mockClear()
      ws.send.mockClear()

      await sendAuth(durable, ws, { token: "valid-token" })
      await flushAsyncWork()

      expect(ws.deserializeAttachment()).toMatchObject({
        authenticated: true,
        userId: "user-42",
        focusedServerId: "srv-1",
        focusedChannelIds: ["ch-1", "ch-2"],
      })
      expect(readSentFrames(ws)).toEqual([])
      expect(mockGetValidSessionWithIdentity).not.toHaveBeenCalled()
    })

    it("revokes matching session sockets immediately via POST /revoke-session and all sockets when sessionId is omitted", async () => {
      const { durable, getWebSockets } = createDO()
      const ws1 = createUserSocket({
        userId: "user-42",
        targetUserId: "user-42",
        authenticated: true,
        sessionId: "sess-1",
        sessionValidUntil: Date.now() + 60_000,
        communityContract: BUSINESS_SCHEMA_VERSION,
        focusedServerId: "srv-1",
        focusedChannelIds: ["ch-1"],
      })
      const ws2 = createUserSocket({
        userId: "user-42",
        targetUserId: "user-42",
        authenticated: true,
        sessionId: "sess-2",
        sessionValidUntil: Date.now() + 60_000,
        communityContract: BUSINESS_SCHEMA_VERSION,
      })
      getWebSockets.mockReturnValue([ws1, ws2])

      const singleRes = await durable.fetch(new Request("http://internal/revoke-session", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userId: "user-42", sessionId: "sess-1" }),
      }))
      expect(singleRes.status).toBe(200)
      expect(await singleRes.json()).toEqual({ closed: 1 })
      expect(ws1.close).toHaveBeenCalledWith(1008, "Session revoked")
      expect(ws1.deserializeAttachment()).toMatchObject({ authenticated: false })
      expect(ws2.close).not.toHaveBeenCalled()

      const allRes = await durable.fetch(new Request("http://internal/revoke-session", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userId: "user-42" }),
      }))
      expect(allRes.status).toBe(200)
      expect(await allRes.json()).toEqual({ closed: 1 })
      expect(ws2.close).toHaveBeenCalledWith(1008, "Session revoked")
    })

    const sdkCode = (codeId: string, canWrite: boolean) => ({
      codeId,
      userId: "user-42",
      email: "ana@example.test",
      name: "Ana",
      discriminator: "0042",
      expiresAt: null,
      canRead: true,
      canWrite,
    })
    const expireSessionLease = (ws: ReturnType<typeof createUnauthSocket>) => {
      ws.serializeAttachment({ ...(ws.deserializeAttachment() as Record<string, unknown>), sessionValidUntil: 0 })
    }

    it("authenticates signed wst1. tickets and rejects tampered, revoked, or malformed-expiry tickets", async () => {
      const { durable, getWebSockets, env } = createDO()
      env.ALOOK_INTERNAL_TOKEN = "ws-ticket-secret"
      const roTicket = await signSdkWsTicket({ userId: "user-42", codeId: "code_ro", canWrite: false }, "ws-ticket-secret")
      const roWs = createUnauthSocket("user-42")
      const badWs = createUnauthSocket("user-42")
      const revokedWs = createUnauthSocket("user-42")
      const malformedExpWs = createUnauthSocket("user-42")
      getWebSockets.mockReturnValue([roWs, badWs, revokedWs, malformedExpWs])

      mockGetActiveSdkAccessCode.mockResolvedValueOnce(sdkCode("code_ro", false))
      await sendAuth(durable, roWs, { token: roTicket! })
      await flushAsyncWork()
      expect(roWs.deserializeAttachment()).toMatchObject({ authenticated: true, sessionId: "aac:code_ro", sdkReadOnly: true })
      expect(readSentFrames(roWs).some((f) => f.type === "auth.ok")).toBe(true)

      await sendAuth(durable, badWs, { token: `${roTicket!.slice(0, -1)}X` })
      expect(badWs.close).toHaveBeenCalledWith(1008, "Unauthorized")
      mockGetActiveSdkAccessCode.mockResolvedValueOnce(null)
      await sendAuth(durable, revokedWs, { token: roTicket! })
      expect(revokedWs.close).toHaveBeenCalledWith(1008, "Unauthorized")
      mockGetActiveSdkAccessCode.mockResolvedValueOnce({ ...sdkCode("code_ro", false), expiresAt: "not-a-date" })
      await sendAuth(durable, malformedExpWs, { token: roTicket! })
      expect(malformedExpWs.close).toHaveBeenCalledWith(1008, "Unauthorized")
    })

    it("blocks typing and agent:interrupt write frames on sdkReadOnly sockets", async () => {
      const { durable, getWebSockets } = createDO()
      const roWs = createAuthUserSocket("user-42", { targetUserId: "user-42", sessionId: "aac:code_ro", sdkReadOnly: true })
      getWebSockets.mockReturnValue([roWs])

      await sendWsJson(durable, roWs, { type: WS_EVENTS.TYPING_START, schemaVersion: BUSINESS_SCHEMA_VERSION, channelId: "ch-1" })
      await sendWsJson(durable, roWs, { type: "agent:interrupt", requestId: "req-1", agentId: "bot-1", reason: "stop" })
      await flushAsyncWork()
      expect(mockStubFetch).not.toHaveBeenCalled()
    })

    it("refuses clientKind=desktop and client.activity desktop push suppression on aac:* SDK sockets", async () => {
      const { durable, getWebSockets, env } = createDO()
      env.ALOOK_INTERNAL_TOKEN = "ws-ticket-secret"
      const roTicket = await signSdkWsTicket({ userId: "user-42", codeId: "code_ro", canWrite: false }, "ws-ticket-secret")
      const sdkWs = createUnauthSocket("user-42")
      getWebSockets.mockReturnValue([sdkWs])
      mockGetActiveSdkAccessCode.mockResolvedValueOnce(sdkCode("code_ro", false))

      await sendAuth(durable, sdkWs, { token: roTicket!, clientKind: "desktop" })
      await flushAsyncWork()
      expect((sdkWs.deserializeAttachment() as { clientKind?: string }).clientKind).toBeUndefined()

      sdkWs.serializeAttachment({ ...(sdkWs.deserializeAttachment() as Record<string, unknown>), clientKind: "desktop" })
      await sendWsJson(durable, sdkWs, { type: "client.activity", active: true })
      expect((sdkWs.deserializeAttachment() as { desktopActiveUntil?: number }).desktopActiveUntil).toBeUndefined()
      const activeRes = await durable.fetch(new Request("http://internal/check-desktop-active?userId=user-42"))
      await expect(activeRes.json()).resolves.toEqual({ active: false })
    })

    it("deduplicates 60s refresh per code across RO/RW sockets and closes downgraded RW sockets", async () => {
      const { durable, getWebSockets, env } = createDO()
      env.ALOOK_INTERNAL_TOKEN = "ws-ticket-secret"
      const roTicket = await signSdkWsTicket({ userId: "user-42", codeId: "code_shared", canWrite: false }, "ws-ticket-secret")
      const rwTicket = await signSdkWsTicket({ userId: "user-42", codeId: "code_shared", canWrite: true }, "ws-ticket-secret")
      const roWs = createUnauthSocket("user-42")
      const rwWs = createUnauthSocket("user-42")
      getWebSockets.mockReturnValue([roWs, rwWs])

      mockGetActiveSdkAccessCode
        .mockResolvedValueOnce(sdkCode("code_shared", true))
        .mockResolvedValueOnce(sdkCode("code_shared", true))
      await sendAuth(durable, roWs, { token: roTicket! })
      await sendAuth(durable, rwWs, { token: rwTicket! })
      await flushAsyncWork()
      expect((rwWs.deserializeAttachment() as { sdkReadOnly?: boolean }).sdkReadOnly).toBeUndefined()

      expireSessionLease(roWs)
      expireSessionLease(rwWs)
      mockGetActiveSdkAccessCode.mockResolvedValueOnce(sdkCode("code_shared", false))
      const checkRes = await durable.fetch(new Request("http://internal/check-user-online?userId=user-42"))
      expect(checkRes.status).toBe(200)
      expect(roWs.close).not.toHaveBeenCalled()
      expect(rwWs.close).toHaveBeenCalledWith(1008, "Session expired or revoked")
      expect(mockGetActiveSdkAccessCode).toHaveBeenCalledTimes(3)
    })

    it("revokes solo downgraded, deleted, malformed-expiry, and /revoke-session aac:* sockets", async () => {
      const { durable, getWebSockets } = createDO()
      const soloRw = createAuthUserSocket("user-42", { targetUserId: "user-42", sessionId: "aac:code_solo", sessionValidUntil: 0 })
      const deletedRo = createAuthUserSocket("user-42", {
        targetUserId: "user-42",
        sessionId: "aac:code_del",
        sdkReadOnly: true,
        sessionValidUntil: 0,
      })
      const corruptWs = createAuthUserSocket("user-42", {
        targetUserId: "user-42",
        sessionId: "aac:code_bad",
        sdkReadOnly: true,
        sessionValidUntil: 0,
      })
      const keepWs = createAuthUserSocket("user-42", { targetUserId: "user-42", sessionId: "aac:code_shared" })
      getWebSockets.mockReturnValue([keepWs])

      mockGetActiveSdkAccessCode.mockResolvedValueOnce(sdkCode("code_solo", false))
      await sendWsJson(durable, soloRw, { type: "connection.ping", nonce: "p-solo" })
      expect(soloRw.close).toHaveBeenCalledWith(1008, "Session expired or revoked")

      mockGetActiveSdkAccessCode.mockResolvedValueOnce(null)
      await sendWsJson(durable, deletedRo, { type: "connection.ping", nonce: "p-del" })
      expect(deletedRo.close).toHaveBeenCalledWith(1008, "Session expired or revoked")

      mockGetActiveSdkAccessCode.mockResolvedValueOnce({ ...sdkCode("code_bad", false), expiresAt: "not-a-date" })
      await sendWsJson(durable, corruptWs, { type: "connection.ping", nonce: "p-bad" })
      expect(corruptWs.close).toHaveBeenCalledWith(1008, "Session expired or revoked")

      const revRes = await durable.fetch(new Request("http://internal/revoke-session", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userId: "user-42", sessionId: "aac:code_shared" }),
      }))
      expect(revRes.status).toBe(200)
      expect(await revRes.json()).toEqual({ closed: 1 })
      expect(keepWs.close).toHaveBeenCalledWith(1008, "Session revoked")
    })

    const inviteEvent = {
      type: WS_EVENTS.INVITE_CREATE,
      serverId: "srv-1",
      invite: { id: "inv-1", token: "SECRET_JOIN", createdAt: "2026-12-26T00:00:00.000Z" },
    } as const

    it("withholds BOT_AUDIT_EVENT and INVITE_CREATE community broadcasts from aac:* SDK sockets", async () => {
      const { durable, getWebSockets } = createDO()
      const browserWs = createAuthUserSocket("user-42", { targetUserId: "user-42", sessionId: "sess-browser" })
      const sdkWs = createAuthUserSocket("user-42", { targetUserId: "user-42", sessionId: "aac:code_ro", sdkReadOnly: true })
      getWebSockets.mockReturnValue([browserWs, sdkWs])

      const auditEvent = {
        type: WS_EVENTS.BOT_AUDIT_EVENT,
        botId: "bot-1",
        id: "evt-1",
        kind: "tool_call",
        payload: { tool: "bash", command: "ls" },
        createdAt: "2026-12-26T00:00:00.000Z",
      } as const
      for (const evt of [auditEvent, inviteEvent]) {
        const res = await postCommunityBroadcast(durable, "user-42", evt)
        expect(res.status).toBe(200)
        expect(await res.json()).toEqual({ sent: 1 })
      }
      expect(browserWs.send).toHaveBeenCalledTimes(2)
      expect(sdkWs.send).not.toHaveBeenCalled()
    })

    it("withholds sensitive ordered bundles and raw /broadcast frames from aac:* SDK sockets", async () => {
      const { durable, getWebSockets } = createDO()
      const browserWs = createAuthUserSocket("user-42", { targetUserId: "user-42", sessionId: "sess-browser" })
      const sdkWs = createAuthUserSocket("user-42", { targetUserId: "user-42", sessionId: "aac:code_ro", sdkReadOnly: true })
      getWebSockets.mockReturnValue([browserWs, sdkWs])

      const prepared = await prepareCommunityDeliveryEvents([inviteEvent], BUSINESS_SCHEMA_VERSION)
      if (!prepared.ok) throw new Error(prepared.reason)
      const bundleRes = await durable.fetch(new Request("http://internal/community-broadcast-bundle", {
        method: "POST",
        headers: {
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
          [INTERNAL_USER_TARGET_HEADER]: "user-42",
        },
        body: JSON.stringify({
          operationId: await deriveCommunityDeliveryOperationId("op-sdk"),
          operationDigest: prepared.prepared.digest,
          events: prepared.prepared.envelopes,
          communityContract: BUSINESS_SCHEMA_VERSION,
        }),
      }))
      expect(bundleRes.status).toBe(200)
      expect(await bundleRes.json()).toMatchObject({ matched: 1, enqueued: 1 })

      const rawRes = await durable.fetch(new Request("http://internal/broadcast", {
        method: "POST",
        headers: { "Content-Type": "application/json", [INTERNAL_USER_TARGET_HEADER]: "user-42" },
        body: JSON.stringify({ type: "raw:internal" }),
      }))
      expect(rawRes.status).toBe(200)
      expect(await rawRes.json()).toEqual({ sent: 1 })
      expect(browserWs.send).toHaveBeenCalledTimes(2)
      expect(sdkWs.send).not.toHaveBeenCalled()
    })

    it("withholds owned-bot runtime snapshots and machine telemetry from authenticated aac:* sockets", async () => {
      const { durable, getWebSockets, env } = createDO()
      env.ALOOK_INTERNAL_TOKEN = "ws-ticket-secret"
      const browserWs = createAuthUserSocket("user-42", {
        targetUserId: "user-42",
        sessionId: "sess-browser",
        sessionValidUntil: Date.now() + 60_000,
      })
      const sdkUnauthWs = createUnauthSocket("user-42")
      getWebSockets.mockReturnValue([browserWs, sdkUnauthWs])
      const sentContains = (ws: { send: ReturnType<typeof vi.fn> }, needle: string) =>
        ws.send.mock.calls.some(([raw]) => String(raw).includes(needle))

      const clone = (id: string, purpose: string) => ({
        id,
        purpose,
        status: "working" as const,
        createdAt: "2026-12-26T10:00:00.000Z",
      })
      expect((await postOwnedBotRuntime(durable, {
        op: "upsert_bot",
        botId: "bot-1",
        machineId: "cm_owner_1",
        online: true,
        state: "working",
        clones: [clone("c_1", "PRIVATE_CLONE_SECRET")],
      }, "user-42")).status).toBe(200)

      mockGetActiveSdkAccessCode.mockResolvedValueOnce(sdkCode("code_ro", false))
      const ticket = await signSdkWsTicket(
        { userId: "user-42", codeId: "code_ro", canWrite: false },
        "ws-ticket-secret",
      )
      await sendAuth(durable, sdkUnauthWs, { token: ticket! })
      await flushAsyncWork()
      expect(sdkUnauthWs.close).not.toHaveBeenCalled()
      expect(sdkUnauthWs.deserializeAttachment()).toMatchObject({
        authenticated: true,
        sessionId: "aac:code_ro",
      })
      expect(readSentFrames(sdkUnauthWs).some((f) => f.type === "auth.ok")).toBe(true)
      expect(sentContains(sdkUnauthWs, "PRIVATE_CLONE_SECRET")).toBe(false)

      // Resync snapshot delivers to browser socket but is withheld from authenticated SDK socket
      const resyncFrame = {
        type: "community:bot.runtime_resync",
        schemaVersion: BUSINESS_SCHEMA_VERSION,
      }
      await sendWsJson(durable, browserWs, resyncFrame)
      await sendWsJson(durable, sdkUnauthWs, resyncFrame)
      await flushAsyncWork()
      expect(sdkUnauthWs.close).not.toHaveBeenCalled()
      expect(sentContains(browserWs, "PRIVATE_CLONE_SECRET")).toBe(true)
      expect(sentContains(sdkUnauthWs, "PRIVATE_CLONE_SECRET")).toBe(false)

      // Live clone update delivers to browser socket only
      const liveRes = await postOwnedBotRuntime(durable, {
        op: "upsert_bot",
        botId: "bot-1",
        machineId: "cm_owner_1",
        online: true,
        state: "working",
        clones: [clone("c_2", "LIVE_PRIVATE_CLONE_SECRET")],
      }, "user-42")
      expect(liveRes.status).toBe(200)
      expect(sentContains(browserWs, "LIVE_PRIVATE_CLONE_SECRET")).toBe(true)
      expect(sentContains(sdkUnauthWs, "LIVE_PRIVATE_CLONE_SECRET")).toBe(false)

      // Machine telemetry & runtime models blocked on SDK socket; BOT_MODEL_CHANGED allowed for SDK state
      const quotaRes = await postCommunityBroadcast(durable, "user-42", {
        type: WS_EVENTS.MACHINE_QUOTA_UPDATED,
        machineId: "cm_owner_1",
        observedAt: "2026-12-26T10:00:00.000Z",
        quota: {
          agentBackendId: "claude",
          observation: {
            status: "error",
            sourceEpoch: "AAAAAAAAAAAAAAAAAAAAAA",
            code: "unavailable",
            retryable: true,
          },
        },
      })
      expect(quotaRes.status).toBe(200)
      expect(await quotaRes.json()).toEqual({ sent: 1 })

      const updateRes = await postCommunityBroadcast(durable, "user-42", {
        type: WS_EVENTS.MACHINE_UPDATE_STATUS,
        machineId: "cm_owner_1",
        phase: "started",
        code: "helper_started",
      })
      expect(updateRes.status).toBe(200)
      expect(await updateRes.json()).toEqual({ sent: 1 })

      const modelsRes = await postCommunityBroadcast(durable, "user-42", {
        type: WS_EVENTS.RUNTIME_MODELS,
        requestId: "req-1",
        machineId: "cm_owner_1",
        runtimeId: "codex",
        result: { status: "complete", catalog: null },
      })
      expect(modelsRes.status).toBe(200)
      expect(await modelsRes.json()).toEqual({ sent: 1 })

      const modelChangedRes = await postCommunityBroadcast(durable, "user-42", {
        type: WS_EVENTS.BOT_MODEL_CHANGED,
        botId: "bot-1",
        runtimeConfigRevision: 1,
      })
      expect(modelChangedRes.status).toBe(200)
      expect(await modelChangedRes.json()).toEqual({ sent: 2 })
    })
  })

  describe("desktop clientKind & client.activity tracking", () => {
    it("persists valid clientKind on auth and silently ignores unknown clientKind values", async () => {
      const { durable, getWebSockets } = createDO()
      const desktopWs = createUnauthSocket("user-42")
      const webWs = createUnauthSocket("user-42")
      const unknownWs = createUnauthSocket("user-42")
      getWebSockets.mockReturnValue([desktopWs, webWs, unknownWs])
      mockGetValidSessionWithIdentity.mockResolvedValue({
        ...ANA_IDENTITY,
        sessionId: "sess-1",
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      })

      await sendAuth(durable, desktopWs, { clientKind: "desktop" })
      await sendAuth(durable, webWs, { clientKind: "web" })
      await sendAuth(durable, unknownWs, { clientKind: "smartwatch" })
      await flushAsyncWork()

      expect(desktopWs.deserializeAttachment()).toMatchObject({ authenticated: true, clientKind: "desktop" })
      expect(webWs.deserializeAttachment()).toMatchObject({ authenticated: true, clientKind: "web" })
      expect(unknownWs.deserializeAttachment()).toMatchObject({ authenticated: true })
      expect((unknownWs.deserializeAttachment() as { clientKind?: unknown }).clientKind).toBeUndefined()
    })

    it("handles client.activity only for desktop sockets with zero D1 calls and zero DO alarms", async () => {
      vi.useFakeTimers()
      vi.setSystemTime(new Date("2026-05-01T12:00:00Z"))
      const { durable, getWebSockets, storage } = createDO()
      const desktopWs = createAuthUserSocket("user-42", {
        targetUserId: "user-42",
        clientKind: "desktop",
        sessionId: "sess-desktop",
        sessionValidUntil: Date.now() + 60_000,
      })
      const webWs = createAuthUserSocket("user-42", {
        targetUserId: "user-42",
        clientKind: "web",
        sessionId: "sess-web",
        sessionValidUntil: Date.now() + 60_000,
      })
      getWebSockets.mockReturnValue([desktopWs, webWs])
      mockCreateDb.mockClear()
      storage.setAlarm.mockClear()

      await sendWsJson(durable, webWs, { type: "client.activity", active: true })
      expect((webWs.deserializeAttachment() as { desktopActiveUntil?: number }).desktopActiveUntil).toBeUndefined()

      await sendWsJson(durable, desktopWs, { type: "client.activity", active: true })
      expect((desktopWs.deserializeAttachment() as { desktopActiveUntil?: number }).desktopActiveUntil).toBe(
        Date.now() + 180_000,
      )
      expect(mockCreateDb).not.toHaveBeenCalled()
      expect(storage.setAlarm).not.toHaveBeenCalled()

      const activeRes = await durable.fetch(new Request("http://internal/check-desktop-active?userId=user-42"))
      expect(activeRes.status).toBe(200)
      await expect(activeRes.json()).resolves.toEqual({ active: true })

      await sendWsJson(durable, desktopWs, { type: "client.activity", active: false })
      expect((desktopWs.deserializeAttachment() as { desktopActiveUntil?: number }).desktopActiveUntil).toBeUndefined()

      const inactiveRes = await durable.fetch(new Request("http://internal/check-desktop-active?userId=user-42"))
      await expect(inactiveRes.json()).resolves.toEqual({ active: false })
      expect(mockCreateDb).not.toHaveBeenCalled()
      expect(storage.setAlarm).not.toHaveBeenCalled()
    })

    it("expires desktop activity after TTL, ORs across multiple sockets, and excludes revoked sessions", async () => {
      vi.useFakeTimers()
      vi.setSystemTime(new Date("2026-05-01T12:00:00Z"))
      const { durable, getWebSockets } = createDO()
      const idleDesktop = createAuthUserSocket("user-42", {
        targetUserId: "user-42",
        clientKind: "desktop",
        sessionId: "sess-idle",
        sessionValidUntil: Date.now() + 600_000,
      })
      const activeDesktop = createAuthUserSocket("user-42", {
        targetUserId: "user-42",
        clientKind: "desktop",
        sessionId: "sess-active",
        sessionValidUntil: Date.now() + 600_000,
        desktopActiveUntil: Date.now() + 180_000,
      })
      getWebSockets.mockReturnValue([idleDesktop, activeDesktop])

      const beforeExpiry = await durable.fetch(new Request("http://internal/check-desktop-active?userId=user-42"))
      await expect(beforeExpiry.json()).resolves.toEqual({ active: true })

      vi.advanceTimersByTime(180_000)
      const atExpiry = await durable.fetch(new Request("http://internal/check-desktop-active?userId=user-42"))
      await expect(atExpiry.json()).resolves.toEqual({ active: false })

      await sendWsJson(durable, activeDesktop, { type: "client.activity", active: true })
      const currentState = activeDesktop.deserializeAttachment() as Record<string, unknown>
      activeDesktop.serializeAttachment({ ...currentState, sessionValidUntil: 0 })
      mockGetValidSessionByIdForUser.mockResolvedValueOnce(null)

      const afterRevoke = await durable.fetch(new Request("http://internal/check-desktop-active?userId=user-42"))
      await expect(afterRevoke.json()).resolves.toEqual({ active: false })
      expect(activeDesktop.close).toHaveBeenCalledWith(1008, "Session expired or revoked")
    })

    it("executes zero D1 calls on client.activity with expired sessionValidUntil and on /check-desktop-active with web or idle desktop sockets", async () => {
      vi.useFakeTimers()
      vi.setSystemTime(new Date("2026-05-01T12:00:00Z"))
      const { durable, getWebSockets } = createDO()
      const expiredDesktop = createAuthUserSocket("user-42", {
        targetUserId: "user-42",
        clientKind: "desktop",
        sessionId: "sess-expired-desktop",
        sessionValidUntil: 0,
      })
      const expiredWeb = createAuthUserSocket("user-42", {
        targetUserId: "user-42",
        clientKind: "web",
        sessionId: "sess-expired-web",
        sessionValidUntil: 0,
      })
      getWebSockets.mockReturnValue([expiredDesktop, expiredWeb])
      mockCreateDb.mockClear()
      mockGetValidSessionByIdForUser.mockClear()

      const idleRes = await durable.fetch(new Request("http://internal/check-desktop-active?userId=user-42"))
      await expect(idleRes.json()).resolves.toEqual({ active: false })
      expect(mockCreateDb).not.toHaveBeenCalled()
      expect(mockGetValidSessionByIdForUser).not.toHaveBeenCalled()

      await sendWsJson(durable, expiredDesktop, { type: "client.activity", active: true })
      expect((expiredDesktop.deserializeAttachment() as { desktopActiveUntil?: number }).desktopActiveUntil).toBe(
        Date.now() + 180_000,
      )
      expect(mockCreateDb).not.toHaveBeenCalled()
      expect(mockGetValidSessionByIdForUser).not.toHaveBeenCalled()
    })

    it("fails open to active: false on /check-desktop-active when D1 session refresh hits a transient error", async () => {
      vi.useFakeTimers()
      vi.setSystemTime(new Date("2026-05-01T12:00:00Z"))
      const { durable, getWebSockets } = createDO()
      const activeDesktop = createAuthUserSocket("user-42", {
        targetUserId: "user-42",
        clientKind: "desktop",
        sessionId: "sess-transient",
        sessionValidUntil: 0,
        desktopActiveUntil: Date.now() + 180_000,
      })
      getWebSockets.mockReturnValue([activeDesktop])
      mockGetValidSessionByIdForUser.mockRejectedValueOnce(new Error("D1 temporary outage"))

      const res = await durable.fetch(new Request("http://internal/check-desktop-active?userId=user-42"))
      expect(res.status).toBe(200)
      await expect(res.json()).resolves.toEqual({ active: false })
    })

    it("keeps legacy clients without clientKind inactive and keeps user active when closing an idle desktop window", async () => {
      const { durable, getWebSockets } = createDO()
      const legacyWs = createUnauthSocket("user-42")
      getWebSockets.mockReturnValue([legacyWs])
      mockGetValidSessionWithIdentity.mockResolvedValue({
        ...ANA_IDENTITY,
        sessionId: "sess-legacy",
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      })

      await sendAuth(durable, legacyWs)
      await flushAsyncWork()
      await sendWsJson(durable, legacyWs, { type: "client.activity", active: true })
      const legacyRes = await durable.fetch(new Request("http://internal/check-desktop-active?userId=user-42"))
      await expect(legacyRes.json()).resolves.toEqual({ active: false })

      const activeDesktop = createAuthUserSocket("user-42", {
        targetUserId: "user-42",
        clientKind: "desktop",
        sessionId: "sess-d1",
        sessionValidUntil: Date.now() + 600_000,
        desktopActiveUntil: Date.now() + 180_000,
      })
      const idleDesktop = createAuthUserSocket("user-42", {
        targetUserId: "user-42",
        clientKind: "desktop",
        sessionId: "sess-d2",
        sessionValidUntil: Date.now() + 600_000,
      })
      getWebSockets.mockReturnValue([activeDesktop, idleDesktop])

      await durable.webSocketClose(idleDesktop as unknown as WebSocket, 1000, "closed", true)
      const stillActiveRes = await durable.fetch(new Request("http://internal/check-desktop-active?userId=user-42"))
      await expect(stillActiveRes.json()).resolves.toEqual({ active: true })
    })
  })

  describe("1-RTT cookie upgrade authentication", () => {
    const INTERNAL_SECRET = "ws-upgrade-internal-secret"

    async function makeSignedUpgradeReq(opts: {
      userId?: string
      sessionToken?: string
      contract?: string
      clientKind?: string
      headerOverride?: string
      secret?: string
    }) {
      const userId = opts.userId ?? "user-42"
      const sessionToken = opts.sessionToken ?? "valid-cookie-session-tok"
      const contract = opts.contract ?? String(BUSINESS_SCHEMA_VERSION)
      const headerValue = opts.headerOverride
        ?? (await signWsUpgradeAuth(userId, contract, sessionToken, opts.secret ?? INTERNAL_SECRET))!
      const qs = new URLSearchParams({ userId, communityContract: contract })
      if (opts.clientKind) qs.set("clientKind", opts.clientKind)
      return new Request(`http://internal/ws?${qs.toString()}`, {
        headers: {
          Upgrade: "websocket",
          [WS_UPGRADE_AUTH_HEADER]: headerValue,
        },
      })
    }

    it("authenticates on Upgrade in 1 RTT with 0 auth alarms, ignores redundant auth, sends snapshots", async () => {
      const { durable, env, acceptWebSocket, getWebSockets, storage } = createDO()
      env.ALOOK_INTERNAL_TOKEN = INTERNAL_SECRET
      const liveSockets: MockWebSocket[] = []
      getWebSockets.mockImplementation(() => liveSockets)
      acceptWebSocket.mockImplementation((ws: MockWebSocket) => { liveSockets.push(ws) })
      mockGetValidSessionWithIdentity.mockResolvedValueOnce({
        ...ANA_IDENTITY,
        sessionId: "sess-1rtt",
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      })

      const res = await durable.fetch(await makeSignedUpgradeReq({ clientKind: "desktop" }))
      await flushAsyncWork()

      expect(res.status).toBe(101)
      expect(liveSockets).toHaveLength(1)
      const serverWs = liveSockets[0]!
      expect(serverWs.deserializeAttachment()).toMatchObject({
        type: "user",
        userId: "user-42",
        targetUserId: "user-42",
        authenticated: true,
        sessionId: "sess-1rtt",
        communityContract: BUSINESS_SCHEMA_VERSION,
        clientKind: "desktop",
      })
      const frames = readSentFrames(serverWs)
      expect(frames[0]).toEqual({ type: "auth.ok", communityContract: BUSINESS_SCHEMA_VERSION })
      expect(storage.setAlarm).not.toHaveBeenCalled()

      // Redundant post-open auth frame (warm client / N-1 compat) is silently ignored with 0 extra auth.ok & 0 D1 calls
      mockGetValidSessionWithIdentity.mockClear()
      await sendAuth(durable, serverWs, { token: "valid-cookie-session-tok", clientKind: "desktop" })
      await flushAsyncWork()
      expect(serverWs.close).not.toHaveBeenCalled()
      expect(readSentFrames(serverWs).filter((f) => f.type === "auth.ok")).toHaveLength(1)
      expect(mockGetValidSessionWithIdentity).not.toHaveBeenCalled()
    })

    it("falls back to legacy unauthenticated accept when proof is missing, forged, or wrong secret", async () => {
      const { durable, env, acceptWebSocket, getWebSockets } = createDO()
      env.ALOOK_INTERNAL_TOKEN = INTERNAL_SECRET
      const liveSockets: MockWebSocket[] = []
      getWebSockets.mockImplementation(() => liveSockets)
      acceptWebSocket.mockImplementation((ws: MockWebSocket) => { liveSockets.push(ws) })

      const forged = await makeSignedUpgradeReq({ headerOverride: "valid-cookie-session-tok.forged-sig" })
      const wrongSecret = await makeSignedUpgradeReq({ secret: "wrong-secret" })
      for (const req of [forged, wrongSecret]) {
        const res = await durable.fetch(req)
        expect(res.status).toBe(101)
      }
      expect(liveSockets).toHaveLength(2)
      for (const ws of liveSockets) {
        expect(ws.deserializeAttachment()).toMatchObject({ authenticated: false, targetUserId: "user-42" })
        expect(readSentFrames(ws)).toEqual([])
      }
      expect(mockGetValidSessionWithIdentity).not.toHaveBeenCalled()
    })

    it("falls back to post-101 auth on bad session, SDK smuggling, target mismatch, or stale contract", async () => {
      const { durable, env, acceptWebSocket, getWebSockets } = createDO()
      env.ALOOK_INTERNAL_TOKEN = INTERNAL_SECRET
      const liveSockets: MockWebSocket[] = []
      getWebSockets.mockImplementation(() => liveSockets)
      acceptWebSocket.mockImplementation((ws: MockWebSocket) => { liveSockets.push(ws) })

      // 1. Expired / unknown D1 session -> falls back to unauthenticated legacy accept (0 pre-101 close)
      mockGetValidSessionWithIdentity.mockResolvedValueOnce(null)
      expect((await durable.fetch(await makeSignedUpgradeReq({}))).status).toBe(101)
      expect(liveSockets[0]!.deserializeAttachment()).toMatchObject({ authenticated: false, targetUserId: "user-42" })
      expect(liveSockets[0]!.close).not.toHaveBeenCalled()
      expect(readSentFrames(liveSockets[0]!)).toEqual([])

      // 2. Signed SDK ticket in upgrade auth header -> never invokes SDK auth path, falls back unauthenticated
      mockGetValidSessionWithIdentity.mockResolvedValueOnce(null)
      mockGetActiveSdkAccessCode.mockClear()
      const sdkTicket = (await signSdkWsTicket(
        { userId: "user-42", codeId: "code-1", canWrite: true },
        INTERNAL_SECRET,
      ))!
      expect((await durable.fetch(await makeSignedUpgradeReq({ sessionToken: sdkTicket }))).status).toBe(101)
      expect(liveSockets[1]!.deserializeAttachment()).toMatchObject({ authenticated: false })
      expect(mockGetActiveSdkAccessCode).not.toHaveBeenCalled()

      // 3. Target userId mismatch -> falls back unauthenticated (never authenticates to victim DO)
      mockGetValidSessionWithIdentity.mockResolvedValueOnce({
        ...ATTACKER_IDENTITY,
        sessionId: "sess-attacker",
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      })
      expect((await durable.fetch(await makeSignedUpgradeReq({ userId: "user-42" }))).status).toBe(101)
      expect(liveSockets[2]!.deserializeAttachment()).toMatchObject({ authenticated: false })
      expect(liveSockets[2]!.close).not.toHaveBeenCalled()

      // 4. Stale contract -> skips D1 and falls back to legacy post-101 auth so auth.error cannot be dropped pre-101
      mockGetValidSessionWithIdentity.mockClear()
      expect(
        (await durable.fetch(await makeSignedUpgradeReq({ contract: String(BUSINESS_SCHEMA_VERSION - 1) }))).status,
      ).toBe(101)
      expect(liveSockets[3]!.deserializeAttachment()).toMatchObject({ authenticated: false })
      expect(liveSockets[3]!.close).not.toHaveBeenCalled()
      expect(mockGetValidSessionWithIdentity).not.toHaveBeenCalled()
    })

    it("returns 503 with Retry-After on transient D1 failure during upgrade auth", async () => {
      const { durable, env } = createDO()
      env.ALOOK_INTERNAL_TOKEN = INTERNAL_SECRET
      mockGetValidSessionWithIdentity.mockRejectedValueOnce(new Error("D1 busy"))

      const res = await durable.fetch(await makeSignedUpgradeReq({}))
      expect(res.status).toBe(503)
      expect(res.headers.get("Retry-After")).toBe("1")
    })
  })
})
