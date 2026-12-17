import { BUSINESS_SCHEMA_VERSION, COMMUNITY_CONTRACT_HEADER } from "@alook/shared"
import { makeD1Error } from "@alook/shared/db/resilience-testing"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  deriveCommunityDeliveryOperationId,
  prepareCommunityDeliveryEvents,
  decodeCommunityBrowserEventBatch,
  utf8ByteLength,
} from "@alook/shared"
import { createMockWebSocket } from "../__mocks__/cf"
import { handleUpgrade } from "../routes/upgrade"
import { INTERNAL_USER_TARGET_HEADER } from "../internal-user-broadcast"
import type { CommunityDeliveryReceipt } from "../community-delivery-receipt"
import { COMMUNITY_CONNECTION_STATE_JSON_MAX_BYTES, MAX_OWNED_BOT_RUNTIME_ENTRIES } from "./internal"
import {
  CFResponse,
  WebSocketDurableObject,
  cleanupHarness,
  createDO,
  flushAsyncWork,
  mockCreateDb,
  mockEncodeCommunityBrowserEventBatchForContract,
  mockGetChannelForMember,
  mockListReadableChannelsForUser,
  mockListRunningWorkThreadsForOwner,
  mockGetCoMemberUserIds,
  mockGetFriendUserIds,
  mockGetValidSession,
  mockGetValidSessionWithIdentity,
  mockGetValidSessionByIdForUser,
  mockLogWarn,
  mockStubFetch,
  mockUpdateProfile,
  mockWithD1Retry,
  resetHarness,
  createUserSocket,
} from "./test-harness"
import { BOT_RUNTIME_RESYNC_COOLDOWN_MS, OWNED_BOT_RUNTIME_KEY } from "./owned-bot-runtime"

describe("WebSocketDurableObject", () => {
  beforeEach(() => resetHarness())
  afterEach(() => cleanupHarness())

  it("delivers preview output to current owner sockets without DO storage or replay progress", async () => {
    const { durable, getWebSockets, storage, store } = createDO()
    const owner = createMockWebSocket()
    const other = createMockWebSocket()
    const ownerState = { communityContract: BUSINESS_SCHEMA_VERSION, type: "user", userId: "owner", authenticated: true, sessionId: "test-session", sessionValidUntil: Date.now() + 60_000 }
    owner.serializeAttachment(ownerState)
    other.serializeAttachment({ ...ownerState, userId: "other" })
    getWebSockets.mockReturnValue([owner, other])
    const event = { type: "community:bot.pii", machineId: "machine", botId: "bot", requestId: "preview", result: { status: "complete", snapshot: { revision: 1, plugins: [] }, output: "private-output-fixture" } }
    const response = await durable.fetch(new Request("http://internal/community-broadcast", {
      method: "POST", headers: { [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION), [INTERNAL_USER_TARGET_HEADER]: "owner" }, body: JSON.stringify({ ...event, schemaVersion: BUSINESS_SCHEMA_VERSION }),
    }))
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
      const { durable, ctx } = createDO()
      const ws = createMockWebSocket()
      ws.serializeAttachment({ communityContract: BUSINESS_SCHEMA_VERSION, type: "user", userId: "user-42", authenticated: true, sessionId: "test-session", sessionValidUntil: Date.now() + 60_000 })
      ;(ctx.getWebSockets as ReturnType<typeof vi.fn>).mockReturnValue([ws])

      const res = await durable.fetch(new Request("http://internal/community-broadcast", {
        method: "POST",
        headers: { [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION), [INTERNAL_USER_TARGET_HEADER]: encodeURIComponent("user-42") },
        body: JSON.stringify({ ...event, schemaVersion: BUSINESS_SCHEMA_VERSION }),
      }))

      expect(res.status).toBe(200)
      await expect(res.json()).resolves.toEqual({ sent: 1 })
      expect(ws.send).toHaveBeenCalledWith(JSON.stringify({ ...event, schemaVersion: BUSINESS_SCHEMA_VERSION }))
    })

    it("rejects removed-version, invalid, and oversized frames before socket delivery", async () => {
      const { durable, ctx } = createDO()
      const ws = createMockWebSocket()
      ws.serializeAttachment({ communityContract: BUSINESS_SCHEMA_VERSION, type: "user", userId: "user-42", authenticated: true, sessionId: "test-session", sessionValidUntil: Date.now() + 60_000 })
      ;(ctx.getWebSockets as ReturnType<typeof vi.fn>).mockReturnValue([ws])
      const request = (body: string) => new Request("http://internal/community-broadcast", {
        method: "POST",
        headers: { [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION), [INTERNAL_USER_TARGET_HEADER]: "user-42" },
        body,
      })

      expect((await durable.fetch(request(JSON.stringify({
        ...event,
        contractVersion: 1,
      })))).status).toBe(400)
      expect((await durable.fetch(request(JSON.stringify({
        ...event,
        extra: true,
      })))).status).toBe(400)
      expect((await durable.fetch(request("x".repeat(65_537)))).status).toBe(400)
      expect(ws.send).not.toHaveBeenCalled()
    })
  })

  it("gates single content, preserves removal controls, and reports transient D1 failure", async () => {
    const { durable, ctx } = createDO()
    const socket = createMockWebSocket()
    socket.serializeAttachment({ communityContract: BUSINESS_SCHEMA_VERSION, type: "user", userId: "user-42", authenticated: true, sessionId: "test-session", sessionValidUntil: Date.now() + 60_000 })
    ;(ctx.getWebSockets as ReturnType<typeof vi.fn>).mockReturnValue([socket])
    const send = (event: unknown) => durable.fetch(new Request("http://internal/community-broadcast", {
      method: "POST",
      headers: { [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION), [INTERNAL_USER_TARGET_HEADER]: "user-42" },
      body: JSON.stringify({ ...event, schemaVersion: BUSINESS_SCHEMA_VERSION }),
    }))
    const typing = { type: "community:typing.start", channelId: "private", userId: "author" }
    mockListReadableChannelsForUser.mockResolvedValueOnce([])
    await expect((await send(typing)).json()).resolves.toEqual({ sent: 0 })
    expect(socket.send).not.toHaveBeenCalled()
    const cause = new Error("D1_ERROR: Failed to get session commit token")
    const error = new Error("Failed query", { cause })
    mockListReadableChannelsForUser.mockRejectedValueOnce(error)
    expect((await send(typing)).status).toBe(503)
    expect(mockLogWarn).toHaveBeenCalledWith("community_content_access_failed", {
      targetUserId: "user-42", error: String(error), cause: cause.message,
    })
    expect(socket.send).not.toHaveBeenCalled()
    const control = { type: "community:channel.membership.change", channelId: "private", serverId: "server", userId: "user-42", relation: "access", present: false }
    expect((await send(control)).status).toBe(200)
    expect(socket.send).toHaveBeenCalledOnce()
  })

  it.each(["none", "unauthenticated", "other-user", "daemon"])("skips single-content D1 checks for %s sockets after strict validation", async (kind) => {
    const { durable, ctx } = createDO()
    const ws = createMockWebSocket()
    ws.serializeAttachment({ communityContract: kind === "daemon" ? undefined : BUSINESS_SCHEMA_VERSION, type: kind === "daemon" ? "daemon" : "user", userId: kind === "other-user" ? "other" : "user-42", authenticated: kind !== "unauthenticated" })
    ;(ctx.getWebSockets as ReturnType<typeof vi.fn>).mockReturnValue(kind === "none" ? [] : [ws])
    const send = (event: unknown) => durable.fetch(new Request("http://internal/community-broadcast", {
      method: "POST",
      headers: { [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION), [INTERNAL_USER_TARGET_HEADER]: "user-42" },
      body: JSON.stringify({ ...event, schemaVersion: BUSINESS_SCHEMA_VERSION }),
    }))
    const event = { type: "community:typing.start", channelId: "private", userId: "author" }
    mockListReadableChannelsForUser.mockRejectedValue(new Error("offline D1 must not run"))
    expect((await send({ ...event, extra: true })).status).toBe(400)
    await expect((await send(event)).json()).resolves.toEqual({ sent: 0 })
    expect(mockCreateDb).not.toHaveBeenCalled()
    expect(mockListReadableChannelsForUser).not.toHaveBeenCalled()
    expect(ws.send).not.toHaveBeenCalled()
  })

  describe("fetch — strict community ordered bundle", () => {
    const events = [
      {
        type: "community:message.create",
        profiles: [{ id: "author", name: "Alice", discriminator: "0001", avatar: null, avatarVersion: 0 }],
        channelId: "ch-1",
        message: {
          id: "m-1", channelId: "ch-1", replyToId: null, clientNonce: null, attachments: [],
          seq: 1,
          authorId: "author",
          authorName: "Alice",
          authorAvatarVersion: 0,
          content: "hello",
          type: "chat",
          createdAt: "2026-08-18T00:00:00.000Z",
        },
      },
      {
        type: "community:unread.bump",
        userId: "user-42",
        channelId: "ch-1",
        isMention: false,
      },
      {
        type: "community:mention.create",
        userId: "user-42",
        messageId: "m-1",
        channelId: "ch-1",
        authorName: "Alice",
      },
    ]

    async function requestFor(
      inputEvents: readonly unknown[] = events,
      overrides: { operationId?: string; operationDigest?: string; contract?: number } = {},
    ): Promise<Request> {
      const prepared = await prepareCommunityDeliveryEvents(inputEvents, overrides.contract ?? BUSINESS_SCHEMA_VERSION)
      if (!prepared.ok) throw new Error(`invalid fixture: ${prepared.reason}`)
      return new Request("http://internal/community-broadcast-bundle", {
        method: "POST",
        headers: { [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION), [INTERNAL_USER_TARGET_HEADER]: encodeURIComponent("user-42") },
        body: JSON.stringify({ operationId: overrides.operationId ?? await deriveCommunityDeliveryOperationId("m-1"),
          operationDigest: overrides.operationDigest ?? prepared.prepared.digest,
          events: prepared.prepared.envelopes,
          communityContract: overrides.contract ?? BUSINESS_SCHEMA_VERSION,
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
      const { withD1Retry } = await vi.importActual<typeof import("@alook/shared/db")>("@alook/shared/db")
      mockWithD1Retry.mockImplementation(async <T>(fn: () => Promise<T>): Promise<T> =>
        withD1Retry(fn, { baseDelayMs: 0 }))
      for (const bundle of [false, true]) {
        const { durable, ctx } = createDO()
        const ws = createMockWebSocket()
        ws.serializeAttachment({ communityContract: BUSINESS_SCHEMA_VERSION, type: "user", userId: "user-42", authenticated: true, sessionId: "test-session", sessionValidUntil: Date.now() + 60_000 })
        ;(ctx.getWebSockets as ReturnType<typeof vi.fn>).mockReturnValue([ws])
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
        const request = bundle ? await requestFor([events[0]]) : new Request("http://internal/community-broadcast", {
          method: "POST",
          headers: { [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION), [INTERNAL_USER_TARGET_HEADER]: "user-42" },
          body: JSON.stringify({ ...events[0], schemaVersion: BUSINESS_SCHEMA_VERSION }),
        })
        const response = await durable.fetch(request)
        expect(response.status).toBe(status)
        expect(mockListReadableChannelsForUser).toHaveBeenCalledTimes(calls)
        expect(ws.send).toHaveBeenCalledTimes(sent)
        if (mode === "revoked") {
          expect(await response.json()).toMatchObject(bundle ? { status: "cancelled", reason: "access-revoked" } : { sent: 0 })
        }
      }
    })

    it("cancels revoked content without changing progress, and retries transient failures", async () => {
      const { durable, ctx } = createDO()
      const ws = createMockWebSocket()
      ws.serializeAttachment({ communityContract: BUSINESS_SCHEMA_VERSION, type: "user", userId: "user-42", authenticated: true, sessionId: "test-session", sessionValidUntil: Date.now() + 60_000 })
      ;(ctx.getWebSockets as ReturnType<typeof vi.fn>).mockReturnValue([ws])
      const request = await requestFor()
      const original = ws.deserializeAttachment()
      const body = await request.clone().json() as { operationId: string; operationDigest: string; events: unknown[] }
      mockListReadableChannelsForUser.mockResolvedValueOnce([])
      const denied = await durable.fetch(request.clone())
      expect(await denied.json()).toEqual({ status: "cancelled", reason: "access-revoked", targetUserId: "user-42", operationId: body.operationId, operationDigest: body.operationDigest, eventCount: body.events.length })
      expect(ws.send).not.toHaveBeenCalled()
      expect(ws.deserializeAttachment()).toEqual(original)
      const cause = new Error("D1_ERROR: Failed to get session commit token")
      const error = new Error("Failed query", { cause })
      mockListReadableChannelsForUser.mockRejectedValueOnce(error)
      expect((await durable.fetch(request.clone())).status).toBe(503)
      expect(mockLogWarn).toHaveBeenCalledWith("community_delivery_access_failed", {
        targetUserId: "user-42", error: String(error), cause: cause.message,
      })
      expect(ws.send).not.toHaveBeenCalled()
      expect((await durable.fetch(request.clone())).status).toBe(200)
      expect(ws.send).toHaveBeenCalledTimes(1)
      await durable.fetch(new Request("http://internal/community-broadcast", {
        method: "POST",
        headers: { [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION), [INTERNAL_USER_TARGET_HEADER]: "user-42" },
        body: JSON.stringify({
          type: "community:channel.membership.change",
          serverId: null,
          channelId: "ch-1",
          userId: "user-42",
          relation: "access",
          present: false,
          schemaVersion: BUSINESS_SCHEMA_VERSION,
        }),
      }))
      mockListReadableChannelsForUser.mockResolvedValueOnce([])
      expect((await (await durable.fetch(request.clone())).json()).status).toBe("cancelled")
      expect((await durable.fetch(request.clone())).status).toBe(200)
      expect(ws.send).toHaveBeenCalledTimes(2)
    })

    it("reads current sockets and progress only after concurrent authorization awaits", async () => {
      const { durable, ctx } = createDO()
      const old = createMockWebSocket()
      old.serializeAttachment({ communityContract: BUSINESS_SCHEMA_VERSION, type: "user", userId: "user-42", authenticated: true, sessionId: "test-session", sessionValidUntil: Date.now() + 60_000 })
      const sockets = ctx.getWebSockets as ReturnType<typeof vi.fn>
      sockets.mockReturnValue([old])
      const releases: Array<(rows: Array<{ id: string }>) => void> = []
      mockListReadableChannelsForUser.mockImplementation(() => new Promise((resolve) => releases.push(resolve)))
      const request = await requestFor()
      const first = durable.fetch(request.clone())
      await vi.waitFor(() => expect(releases).toHaveLength(1))
      const second = durable.fetch(request.clone())
      await vi.waitFor(() => expect(releases).toHaveLength(2))
      const current = createMockWebSocket()
      current.serializeAttachment({ communityContract: BUSINESS_SCHEMA_VERSION, type: "user", userId: "user-42", authenticated: true, sessionId: "test-session", sessionValidUntil: Date.now() + 60_000 })
      sockets.mockReturnValue([current])
      releases[1]!([{ id: "ch-1" }])
      await second
      releases[0]!([{ id: "ch-1" }])
      await first
      expect(old.send).not.toHaveBeenCalled()
      expect(current.send).toHaveBeenCalledTimes(1)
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
      const { durable, ctx } = createDO()
      const first = createMockWebSocket()
      const second = createMockWebSocket()
      first.serializeAttachment({ communityContract: BUSINESS_SCHEMA_VERSION,
        type: "user",
        userId: "user-42",
        authenticated: true, sessionId: "test-session", sessionValidUntil: Date.now() + 60_000,
      })
      second.serializeAttachment({ communityContract: BUSINESS_SCHEMA_VERSION, type: "user", userId: "user-42", authenticated: true, sessionId: "test-session", sessionValidUntil: Date.now() + 60_000 })
      ;(ctx.getWebSockets as ReturnType<typeof vi.fn>).mockReturnValue([first, second])

      const response = await durable.fetch(await requestFor())

      expect(response.status).toBe(200)
      const receipt = await response.json() as CommunityDeliveryReceipt
      expect(receipt).toMatchObject({
        status: "complete",
        eventCount: 3,
        matched: 2,
        attempted: 2,
        enqueued: 2,
      })
      expect(first.send).toHaveBeenCalledTimes(1)
      expect(JSON.parse(first.send.mock.calls[0][0] as string)).toMatchObject({
        type: `community:events.batch.v${BUSINESS_SCHEMA_VERSION}`,
        events: expect.any(Array),
      })
      expect(second.send).toHaveBeenCalledTimes(1)
      expect(JSON.parse(second.send.mock.calls[0][0] as string)).toMatchObject({
        type: `community:events.batch.v${BUSINESS_SCHEMA_VERSION}`,
        events: expect.any(Array),
      })
      expect(first.deserializeAttachment()).toMatchObject({
        communityDeliveryProgress: [[expect.any(String), expect.any(String), 1, 1]],
      })
      expect(second.deserializeAttachment()).toMatchObject({
        communityDeliveryProgress: [[expect.any(String), expect.any(String), 1, 1]],
      })
    })

    it("retires old authenticated business sockets and delivers only the current tab", async () => {
      const { durable, ctx } = createDO()
      const old = [undefined, 1, 2, 3, BUSINESS_SCHEMA_VERSION - 1].map(version => {
        const ws = createMockWebSocket()
        ws.serializeAttachment({ type: "user", userId: "user-42", authenticated: true, sessionId: "test-session", sessionValidUntil: Date.now() + 60_000, ...(version === undefined ? {} : { communityContract: version }) })
        return ws
      })
      const current = createMockWebSocket()
      current.serializeAttachment({ type: "user", userId: "user-42", authenticated: true, sessionId: "test-session", sessionValidUntil: Date.now() + 60_000, communityContract: BUSINESS_SCHEMA_VERSION })
      ;(ctx.getWebSockets as ReturnType<typeof vi.fn>).mockReturnValue([...old, current])
      const change = { type: "community:channel.membership.change", channelId: "thread", serverId: "server", userId: "user-42", relation: "notify", present: true }
      const request = await requestFor([change])
      const source = await request.clone().json() as { operationDigest: string }
      expect((await durable.fetch(request.clone())).status).toBe(200)
      for (const ws of old) {
        expect(ws.send).toHaveBeenCalledWith(JSON.stringify({ type: "auth.error", error: "Unsupported community contract", communityContract: BUSINESS_SCHEMA_VERSION }))
        expect(ws.close).toHaveBeenCalledWith(1008, "Unsupported community contract")
        expect(ws.deserializeAttachment()).toMatchObject({ authenticated: false })
        expect(ws.deserializeAttachment()).not.toHaveProperty("communityDeliveryProgress")
      }
      const frame = JSON.parse(current.send.mock.calls[0]![0] as string)
      expect(frame.type).toBe(`community:events.batch.v${BUSINESS_SCHEMA_VERSION}`)
      expect(await decodeCommunityBrowserEventBatch(frame)).toMatchObject({ ok: true, events: [change] })
      expect((current.deserializeAttachment() as { communityDeliveryProgress: string[][] }).communityDeliveryProgress[0]![1]).toBe(source.operationDigest)
      expect((await durable.fetch(request)).status).toBe(200)
      expect(current.send).toHaveBeenCalledOnce()
      for (const ws of old) expect(ws.send).toHaveBeenCalledOnce()
    })

    const resourceEvents = [
      { ...events[0], message: {
        ...events[0]!.message,
        channelId: "ch-1", authorAvatar: null, replyToId: null, clientNonce: null,
        attachments: [
          { id: "att-b", name: "é 😀.bin", url: "/b", thumbnailUrl: null, contentType: null, sizeBytes: null, width: null, height: null },
          { id: "att-a", name: "photo.png", url: "/a", thumbnailUrl: "/thumb", contentType: "image/png", sizeBytes: 1024, width: 640, height: 480 },
        ],
        embeds: [null, { unknown: "raw" }, { title: "é 😀", fields: [{ name: "key", value: "value", inline: true }] }],
      } },
      ...events.slice(1),
    ]

    it("delivers exact current resources to three tabs and restores their progress after reconstruction", async () => {
      const { durable, ctx, env } = createDO()
      const sockets = Array.from({ length: 3 }, () => {
        const ws = createMockWebSocket()
        ws.serializeAttachment({ type: "user", userId: "user-42", authenticated: true, sessionId: "test-session", sessionValidUntil: Date.now() + 60_000, communityContract: BUSINESS_SCHEMA_VERSION })
        return ws
      })
      ;(ctx.getWebSockets as ReturnType<typeof vi.fn>).mockReturnValue(sockets)
      const request = await requestFor(resourceEvents)
      const source = await request.clone().json() as { operationId: string; operationDigest: string; events: unknown[] }
      expect((await durable.fetch(request.clone())).status).toBe(200)
      for (const ws of sockets) {
        const frame = ws.send.mock.calls[0]![0] as string
        expect(await decodeCommunityBrowserEventBatch(JSON.parse(frame))).toMatchObject({ ok: true, events: resourceEvents })
        expect(utf8ByteLength(frame)).toBe(new TextEncoder().encode(frame).byteLength)
        expect(JSON.parse(frame).events).toEqual(source.events)
        expect(JSON.parse(frame).type).toBe(`community:events.batch.v${BUSINESS_SCHEMA_VERSION}`)
        expect(ws.deserializeAttachment()).toMatchObject({ communityDeliveryProgress: [[source.operationId, source.operationDigest, 1, 1]] })
        ws.send.mockClear()
      }
      const { WebSocketDurableObject } = await import("../ws-durable")
      const restored = new WebSocketDurableObject(ctx, env)
      const retry = await restored.fetch(request)
      expect(retry.status).toBe(200)
      await expect(retry.json()).resolves.toMatchObject({ operationDigest: source.operationDigest, alreadyEnqueued: 3, attempted: 0 })
      for (const ws of sockets) expect(ws.send).not.toHaveBeenCalled()
    })

    it("retries exact current bytes after reconstruction and rejects changed bytes before progress or sends", async () => {
      const { durable, ctx, env } = createDO()
      const completed = createMockWebSocket(), retrying = createMockWebSocket()
      for (const ws of [completed, retrying]) ws.serializeAttachment({ type: "user", userId: "user-42", authenticated: true, sessionId: "test-session", sessionValidUntil: Date.now() + 60_000, communityContract: BUSINESS_SCHEMA_VERSION })
      retrying.send.mockImplementationOnce(() => { throw new Error("transient send") })
      ;(ctx.getWebSockets as ReturnType<typeof vi.fn>).mockReturnValue([completed, retrying])
      const original = await requestFor()
      const originalBody = await original.clone().text()
      expect(Object.keys(JSON.parse(originalBody)).sort()).toEqual(["communityContract", "events", "operationDigest", "operationId"])
      expect((await durable.fetch(original.clone())).status).toBe(503)
      const saved = [completed, retrying].map(ws => ws.deserializeAttachment())
      completed.send.mockClear(); retrying.send.mockClear()
      const unstarted = createMockWebSocket()
      unstarted.serializeAttachment({ type: "user", userId: "user-42", authenticated: true, sessionId: "test-session", sessionValidUntil: Date.now() + 60_000, communityContract: BUSINESS_SCHEMA_VERSION })
      ;(ctx.getWebSockets as ReturnType<typeof vi.fn>).mockReturnValue([completed, retrying, unstarted])
      const { WebSocketDurableObject } = await import("../ws-durable")
      const restored = new WebSocketDurableObject(ctx, env)
      expect((await restored.fetch(await requestFor(resourceEvents))).status).toBe(409)
      expect([completed, retrying].map(ws => ws.deserializeAttachment())).toEqual(saved)
      expect(unstarted.deserializeAttachment()).not.toHaveProperty("communityDeliveryProgress")
      for (const ws of [completed, retrying, unstarted]) expect(ws.send).not.toHaveBeenCalled()
      ;(ctx.getWebSockets as ReturnType<typeof vi.fn>).mockReturnValue([completed, retrying])
      const retry = await restored.fetch(original.clone())
      expect(await original.text()).toBe(originalBody)
      expect(retry.status).toBe(200)
      await expect(retry.json()).resolves.toMatchObject({ enqueued: 1, alreadyEnqueued: 1, attempted: 1 })
      expect(completed.send).not.toHaveBeenCalled(); expect(retrying.send).toHaveBeenCalledOnce()
    })

    it("rejects missing, old and future internal contracts and weak current resource bytes before delivery", async () => {
      const { durable, ctx } = createDO()
      const ws = createMockWebSocket()
      ws.serializeAttachment({ type: "user", userId: "user-42", authenticated: true, sessionId: "test-session", sessionValidUntil: Date.now() + 60_000, communityContract: BUSINESS_SCHEMA_VERSION })
      ;(ctx.getWebSockets as ReturnType<typeof vi.fn>).mockReturnValue([ws])
      const request = await requestFor()
      const body = await request.clone().json() as { communityContract?: number; events: Array<{ message?: Record<string, unknown> }> }
      for (const version of [undefined, 1, 2, 3, BUSINESS_SCHEMA_VERSION - 1, BUSINESS_SCHEMA_VERSION + 1]) {
        const candidate = { ...body, communityContract: version }
        expect((await durable.fetch(new Request(request.url, { method: "POST", headers: request.headers, body: JSON.stringify(candidate) }))).status).toBe(400)
      }
      for (const version of [null, String(BUSINESS_SCHEMA_VERSION - 1)]) {
        const headers = new Headers(request.headers)
        if (version === null) headers.delete(COMMUNITY_CONTRACT_HEADER); else headers.set(COMMUNITY_CONTRACT_HEADER, version)
        expect((await durable.fetch(new Request(request.url, { method: "POST", headers, body: JSON.stringify(body) }))).status).toBe(400)
      }
      const weak = structuredClone(body)
      delete weak.events[0]!.message!.channelId
      expect((await durable.fetch(new Request(request.url, { method: "POST", headers: request.headers, body: JSON.stringify(weak) }))).status).toBe(400)
      expect(ws.send).not.toHaveBeenCalled(); expect(ws.deserializeAttachment()).not.toHaveProperty("communityDeliveryProgress")
      expect((await durable.fetch(request)).status).toBe(200)
      expect(ws.send).toHaveBeenCalledOnce()
    })

    it("sends zero frames when any event is invalid", async () => {
      const { durable, ctx } = createDO()
      const ws = createMockWebSocket()
      ws.serializeAttachment({ communityContract: BUSINESS_SCHEMA_VERSION, type: "user", userId: "user-42", authenticated: true, sessionId: "test-session", sessionValidUntil: Date.now() + 60_000 })
      ;(ctx.getWebSockets as ReturnType<typeof vi.fn>).mockReturnValue([ws])
      const prepared = await prepareCommunityDeliveryEvents(events)
      if (!prepared.ok) throw new Error("fixture must prepare")
      const response = await durable.fetch(new Request("http://internal/community-broadcast-bundle", {
        method: "POST",
        headers: { [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION), [INTERNAL_USER_TARGET_HEADER]: encodeURIComponent("user-42") },
        body: JSON.stringify({ operationId: await deriveCommunityDeliveryOperationId("m-1"), operationDigest: prepared.prepared.digest, events: [...prepared.prepared.envelopes, { schemaVersion: BUSINESS_SCHEMA_VERSION, type: "community:unknown" }], communityContract: BUSINESS_SCHEMA_VERSION }),
      }))

      expect(response.status).toBe(400)
      expect(ws.send).not.toHaveBeenCalled()
    })

    it("suppresses a completed same-digest retry and rejects same-ID/different-digest before sends", async () => {
      const { durable, ctx } = createDO()
      const ws = createMockWebSocket()
      ws.serializeAttachment({ communityContract: BUSINESS_SCHEMA_VERSION,
        type: "user",
        userId: "user-42",
        authenticated: true, sessionId: "test-session", sessionValidUntil: Date.now() + 60_000,
      })
      ;(ctx.getWebSockets as ReturnType<typeof vi.fn>).mockReturnValue([ws])

      expect((await durable.fetch(await requestFor())).status).toBe(200)
      expect(ws.send).toHaveBeenCalledTimes(1)
      const retry = await durable.fetch(await requestFor())
      expect(retry.status).toBe(200)
      await expect(retry.json()).resolves.toMatchObject({
        enqueued: 0,
        alreadyEnqueued: 1,
        attempted: 0,
      })
      expect(ws.send).toHaveBeenCalledTimes(1)

      const conflict = await durable.fetch(await requestFor(events.slice(0, 2)))
      expect(conflict.status).toBe(409)
      expect(ws.send).toHaveBeenCalledTimes(1)
    })

    it("records a successful tab, reports a sibling batch send failure, and retries only the sibling", async () => {
      const { durable, ctx } = createDO()
      const first = createMockWebSocket()
      first.serializeAttachment({ communityContract: BUSINESS_SCHEMA_VERSION, type: "user", userId: "user-42", authenticated: true, sessionId: "test-session", sessionValidUntil: Date.now() + 60_000 })
      const second = createMockWebSocket()
      second.serializeAttachment({ communityContract: BUSINESS_SCHEMA_VERSION, type: "user", userId: "user-42", authenticated: true, sessionId: "test-session", sessionValidUntil: Date.now() + 60_000 })
      second.send.mockImplementationOnce(() => { throw new Error("send failed") })
      ;(ctx.getWebSockets as ReturnType<typeof vi.fn>).mockReturnValue([first, second])

      const response = await durable.fetch(await requestFor())
      expect(response.status).toBe(503)
      await expect(response.json()).resolves.toMatchObject({
        attempted: 2,
        enqueued: 1,
        failed: 1,
        partial: 0,
        results: [
          { socketIndex: 0, outcome: "enqueued", persistedNextFrameIndex: 1, frameCount: 1 },
          { socketIndex: 1, outcome: "failed", persistedNextFrameIndex: 0, frameCount: 1 },
        ],
      })

      first.send.mockClear()
      second.send.mockReset()
      const retry = await durable.fetch(await requestFor())
      expect(retry.status).toBe(200)
      await expect(retry.json()).resolves.toMatchObject({ attempted: 1, enqueued: 1, alreadyEnqueued: 1 })
      expect(first.send).not.toHaveBeenCalled()
      expect(second.send).toHaveBeenCalledTimes(1)
      expect(JSON.parse(second.send.mock.calls[0][0] as string).type).toBe(`community:events.batch.v${BUSINESS_SCHEMA_VERSION}`)
    })

    it("aborts phase A for every socket when one attachment preflight fails", async () => {
      const { durable, ctx } = createDO()
      const ready = createMockWebSocket()
      ready.serializeAttachment({ communityContract: BUSINESS_SCHEMA_VERSION,
        type: "user",
        userId: "user-42",
        authenticated: true, sessionId: "test-session", sessionValidUntil: Date.now() + 60_000,
      })
      const malformed = createMockWebSocket()
      malformed.serializeAttachment({ communityContract: BUSINESS_SCHEMA_VERSION,
        type: "user",
        userId: "user-42",
        authenticated: true, sessionId: "test-session", sessionValidUntil: Date.now() + 60_000,
        communityDeliveryProgress: [["not-an-operation-id", "a".repeat(64), 0, 1]],
      })
      ;(ctx.getWebSockets as ReturnType<typeof vi.fn>).mockReturnValue([ready, malformed])

      const response = await durable.fetch(await requestFor())
      expect(response.status).toBe(503)
      await expect(response.json()).resolves.toMatchObject({
        attempted: 0,
        enqueued: 0,
        preflightFailed: 1,
        notAttempted: 1,
        partial: 0,
        failed: 0,
        ambiguousClosed: 0,
        results: [
          { socketIndex: 0, outcome: "notAttempted" },
          { socketIndex: 1, outcome: "preflightFailed" },
        ],
      })
      expect(ready.send).not.toHaveBeenCalled()
      expect(malformed.send).not.toHaveBeenCalled()
    })

    it("fails phase A when stored frame metadata conflicts with the fixed batch frame", async () => {
      const { durable, ctx } = createDO()
      const ws = createMockWebSocket()
      const operationId = await deriveCommunityDeliveryOperationId("m-1")
      const prepared = await prepareCommunityDeliveryEvents(events)
      if (!prepared.ok) throw new Error("fixture must prepare")
      ws.serializeAttachment({ communityContract: BUSINESS_SCHEMA_VERSION,
        type: "user",
        userId: "user-42",
        authenticated: true, sessionId: "test-session", sessionValidUntil: Date.now() + 60_000,
        communityDeliveryProgress: [[operationId, prepared.prepared.digest, 0, 3]],
      })
      ;(ctx.getWebSockets as ReturnType<typeof vi.fn>).mockReturnValue([ws])

      const response = await durable.fetch(await requestFor())

      expect(response.status).toBe(503)
      await expect(response.json()).resolves.toMatchObject({
        preflightFailed: 1,
        results: [{ outcome: "preflightFailed" }],
      })
      expect(ws.send).not.toHaveBeenCalled()
    })

    it("fails phase A when progress state becomes malformed during candidate construction", async () => {
      const { durable, ctx } = createDO()
      const ws = createMockWebSocket()
      let progressReads = 0
      const state = {
        type: "user" as const, communityContract: BUSINESS_SCHEMA_VERSION, sessionId: "test-session", sessionValidUntil: Date.now() + 60_000,
        userId: "user-42",
        authenticated: true,
        get communityDeliveryProgress() {
          progressReads += 1
          return progressReads === 1 ? undefined : [["invalid"]]
        },
      }
      ws.deserializeAttachment.mockReturnValue(state)
      ;(ctx.getWebSockets as ReturnType<typeof vi.fn>).mockReturnValue([ws])

      const response = await durable.fetch(await requestFor())

      expect(response.status).toBe(503)
      await expect(response.json()).resolves.toMatchObject({ preflightFailed: 1 })
      expect(ws.send).not.toHaveBeenCalled()
    })

    it("fails phase A when the next persisted cursor would exceed the attachment budget", async () => {
      const { durable, ctx } = createDO()
      const ws = createMockWebSocket()
      ws.serializeAttachment({ communityContract: BUSINESS_SCHEMA_VERSION,
        type: "user",
        userId: "user-42",
        authenticated: true, sessionId: "test-session", sessionValidUntil: Date.now() + 60_000,
        name: "x".repeat(COMMUNITY_CONNECTION_STATE_JSON_MAX_BYTES),
      })
      ;(ctx.getWebSockets as ReturnType<typeof vi.fn>).mockReturnValue([ws])

      const response = await durable.fetch(await requestFor())

      expect(response.status).toBe(503)
      await expect(response.json()).resolves.toMatchObject({ preflightFailed: 1 })
      expect(ws.send).not.toHaveBeenCalled()
    })

    it("treats a batch encoder invariant fault as all-socket zero-send", async () => {
      const { durable, ctx } = createDO()
      const first = createMockWebSocket()
      first.serializeAttachment({ communityContract: BUSINESS_SCHEMA_VERSION,
        type: "user",
        userId: "user-42",
        authenticated: true, sessionId: "test-session", sessionValidUntil: Date.now() + 60_000,
      })
      const second = createMockWebSocket()
      second.serializeAttachment({ communityContract: BUSINESS_SCHEMA_VERSION, type: "user", userId: "user-42", authenticated: true, sessionId: "test-session", sessionValidUntil: Date.now() + 60_000 })
      ;(ctx.getWebSockets as ReturnType<typeof vi.fn>).mockReturnValue([first, second])
      mockEncodeCommunityBrowserEventBatchForContract.mockReturnValueOnce({
        ok: false,
        reason: "batch-invariant-oversized",
        byteLength: 328_705,
      })

      const response = await durable.fetch(await requestFor())
      expect(response.status).toBe(503)
      await expect(response.json()).resolves.toMatchObject({
        attempted: 0,
        preflightFailed: 2,
        notAttempted: 0,
        results: [
          { socketIndex: 0, outcome: "preflightFailed", frameCount: 1 },
          { socketIndex: 1, outcome: "preflightFailed", frameCount: 1 },
        ],
      })
      expect(first.send).not.toHaveBeenCalled()
      expect(second.send).not.toHaveBeenCalled()
    })

    it.each(["none", "unauthenticated", "other-user", "daemon"])("returns an exact zero-matched receipt without D1 for %s sockets", async (kind) => {
      const { durable, ctx } = createDO()
      const ws = createMockWebSocket()
      ws.serializeAttachment({ communityContract: kind === "daemon" ? undefined : BUSINESS_SCHEMA_VERSION, type: kind === "daemon" ? "daemon" : "user", userId: kind === "other-user" ? "other" : "user-42", authenticated: kind !== "unauthenticated" })
      ;(ctx.getWebSockets as ReturnType<typeof vi.fn>).mockReturnValue(kind === "none" ? [] : [ws])
      mockListReadableChannelsForUser.mockRejectedValue(new Error("offline D1 must not run"))

      const request = await requestFor()
      const body = await request.clone().json() as { operationId: string; operationDigest: string; events: unknown[] }
      const invalid = await requestFor(events, { operationDigest: "0".repeat(64) })
      expect((await durable.fetch(invalid)).status).toBe(400)
      const response = await durable.fetch(request)
      expect(response.status).toBe(200)
      await expect(response.json()).resolves.toMatchObject({
        status: "complete",
        validated: true,
        operationId: body.operationId,
        operationDigest: body.operationDigest,
        eventCount: body.events.length,
        matched: 0,
        attempted: 0,
        enqueued: 0,
        alreadyEnqueued: 0,
        preflightFailed: 0,
        notAttempted: 0,
        partial: 0,
        failed: 0,
        ambiguousClosed: 0,
        results: [],
      })
      expect(mockCreateDb).not.toHaveBeenCalled()
      expect(mockListReadableChannelsForUser).not.toHaveBeenCalled()
      expect(mockEncodeCommunityBrowserEventBatchForContract).not.toHaveBeenCalled()
      expect(ws.send).not.toHaveBeenCalled()
    })

    it("checks current access when a target connects after zero-match completion", async () => {
      const { durable, ctx } = createDO()
      const sockets = ctx.getWebSockets as ReturnType<typeof vi.fn>
      sockets.mockReturnValue([])
      const request = await requestFor()
      await expect((await durable.fetch(request.clone())).json()).resolves.toMatchObject({ matched: 0, enqueued: 0 })
      expect(mockCreateDb).not.toHaveBeenCalled()
      const ws = createMockWebSocket()
      ws.serializeAttachment({ communityContract: BUSINESS_SCHEMA_VERSION, type: "user", userId: "user-42", authenticated: true, sessionId: "test-session", sessionValidUntil: Date.now() + 60_000 })
      sockets.mockReturnValue([ws])
      mockListReadableChannelsForUser.mockResolvedValueOnce([])
      await expect((await durable.fetch(request.clone())).json()).resolves.toMatchObject({ status: "cancelled", targetUserId: "user-42" })
      expect(ws.send).not.toHaveBeenCalled()
      await expect((await durable.fetch(request.clone())).json()).resolves.toMatchObject({ matched: 1, enqueued: 1 })
      expect(mockListReadableChannelsForUser).toHaveBeenCalledTimes(2)
      expect(ws.send).toHaveBeenCalledOnce()
    })

    it("returns zero matches when the last target closes during its access query", async () => {
      const { durable, ctx } = createDO()
      const ws = createMockWebSocket()
      ws.serializeAttachment({ communityContract: BUSINESS_SCHEMA_VERSION, type: "user", userId: "user-42", authenticated: true, sessionId: "test-session", sessionValidUntil: Date.now() + 60_000 })
      const sockets = ctx.getWebSockets as ReturnType<typeof vi.fn>
      sockets.mockReturnValue([ws])
      let release!: (rows: Array<{ id: string }>) => void
      mockListReadableChannelsForUser.mockImplementation(() => new Promise((resolve) => { release = resolve }))
      const pending = durable.fetch(await requestFor())
      await vi.waitFor(() => expect(mockListReadableChannelsForUser).toHaveBeenCalledOnce())
      sockets.mockReturnValue([])
      release([{ id: "ch-1" }])
      await expect((await pending).json()).resolves.toMatchObject({ matched: 0, enqueued: 0 })
      expect(mockEncodeCommunityBrowserEventBatchForContract).not.toHaveBeenCalled()
      expect(ws.send).not.toHaveBeenCalled()
      expect(ws.deserializeAttachment()).toMatchObject({ communityContract: BUSINESS_SCHEMA_VERSION, type: "user", userId: "user-42", authenticated: true, sessionId: "test-session", sessionValidUntil: expect.any(Number) })
    })

    it("closes a socket and reports ambiguity when attachment persistence fails after send", async () => {
      const { durable, ctx } = createDO()
      const ws = createMockWebSocket()
      ws.serializeAttachment({ communityContract: BUSINESS_SCHEMA_VERSION,
        type: "user",
        userId: "user-42",
        authenticated: true, sessionId: "test-session", sessionValidUntil: Date.now() + 60_000,
      })
      ws.serializeAttachment.mockImplementationOnce(() => {
        throw new Error("attachment failed")
      })
      ;(ctx.getWebSockets as ReturnType<typeof vi.fn>).mockReturnValue([ws])

      const response = await durable.fetch(await requestFor())
      expect(response.status).toBe(503)
      await expect(response.json()).resolves.toMatchObject({
        status: "incomplete",
        failed: 1,
        ambiguousClosed: 1,
        results: [{ persistedNextFrameIndex: 0, ambiguousClosed: true }],
      })
      expect(ws.send).toHaveBeenCalledTimes(1)
      expect(ws.close).toHaveBeenCalledWith(1011, "Delivery state unavailable")
    })
  })


  describe("fetch — WebSocket upgrade", () => {
    it("returns 101 for valid WebSocket upgrade", async () => {
      const { durable } = createDO()
      const req = new Request("http://internal/?userId=u1", {
        headers: { Upgrade: "websocket" },
      })

      const res = await durable.fetch(req)

      expect(res.status).toBe(101)
      expect((res as unknown as CFResponse).webSocket).toBeDefined()
    })

    it("returns 426 for non-WebSocket request", async () => {
      const { durable } = createDO()
      const req = new Request("http://internal/")

      const res = await durable.fetch(req)

      expect(res.status).toBe(426)
    })

    it("attaches an unauthenticated ConnectionState on upgrade", async () => {
      const { durable, ctx } = createDO()
      const req = new Request("http://internal/?userId=u1", {
        headers: { Upgrade: "websocket" },
      })

      await durable.fetch(req)

      const acceptCall = (ctx.acceptWebSocket as ReturnType<typeof vi.fn>).mock.calls[0]
      const serverWs = acceptCall[0]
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
      const ws = createMockWebSocket()
      ws.serializeAttachment({ communityContract: BUSINESS_SCHEMA_VERSION,
        type: "user",
        userId: "user-42",
        targetUserId: "user-42",
        authenticated: true, sessionId: "test-session", sessionValidUntil: Date.now() + 60_000,
      })

      await durable.webSocketMessage(
        ws as any,
        JSON.stringify({ type: "connection.ping", nonce: "resume_123" }),
      )

      expect(ws.send).toHaveBeenCalledOnce()
      expect(ws.send).toHaveBeenCalledWith(JSON.stringify({
        type: "connection.pong",
        nonce: "resume_123",
      }))
      expect(ws.close).not.toHaveBeenCalled()
    })

    it("closes a pre-authenticated connection validation request", async () => {
      const { durable } = createDO()
      const ws = createUserSocket({ userId: "", targetUserId: "user-42", authenticated: false })

      await durable.webSocketMessage(
        ws as any,
        JSON.stringify({ type: "connection.ping", nonce: "resume_123" }),
      )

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
      const ws = createMockWebSocket()
      ws.serializeAttachment({ communityContract: BUSINESS_SCHEMA_VERSION,
        type: "user",
        userId: "user-42",
        targetUserId: "user-42",
        authenticated: true, sessionId: "test-session", sessionValidUntil: Date.now() + 60_000,
      })

      await durable.webSocketMessage(ws as any, JSON.stringify(frame))

      expect(ws.send).not.toHaveBeenCalled()
      expect(ws.close).not.toHaveBeenCalled()
      expect(mockGetChannelForMember).not.toHaveBeenCalled()
    })

    it.each([[], {}, { type: 4 }, null, "text", 4])("ignores malformed control frames %j", async frame => {
      const { durable } = createDO()
      const ws = createMockWebSocket()
      ws.serializeAttachment({ communityContract: BUSINESS_SCHEMA_VERSION,
        type: "user",
        userId: "user-42",
        targetUserId: "user-42",
        authenticated: true, sessionId: "test-session", sessionValidUntil: Date.now() + 60_000,
      })

      await durable.webSocketMessage(ws as any, JSON.stringify(frame))

      expect(ws.send).not.toHaveBeenCalled()
      expect(ws.close).not.toHaveBeenCalled()
      expect(mockGetChannelForMember).not.toHaveBeenCalled()
    })

    it("consumes connection validation frames from authenticated non-user sockets", async () => {
      const { durable } = createDO()
      const ws = createMockWebSocket()
      ws.serializeAttachment({
        type: "daemon",
        daemonId: "daemon-1",
        userId: "user-42",
        authenticated: true,
      })

      await durable.webSocketMessage(
        ws as any,
        JSON.stringify({ type: "connection.ping", nonce: "resume_123" }),
      )

      expect(ws.send).not.toHaveBeenCalled()
      expect(ws.close).not.toHaveBeenCalled()
    })

    it("authenticates with valid token and sends auth.ok", async () => {
      const { durable } = createDO()
      mockGetValidSessionWithIdentity.mockResolvedValue({ userId: "user-42", name: "Ana", discriminator: "0012" })

      const ws = createUserSocket({ userId: "", targetUserId: "user-42", authenticated: false })

      await durable.webSocketMessage(ws as any, JSON.stringify({ type: "auth", token: "valid-token", communityContract: BUSINESS_SCHEMA_VERSION }))

      expect(mockGetValidSessionWithIdentity).toHaveBeenCalledWith({}, "valid-token")
      expect(ws.send).toHaveBeenCalledWith(JSON.stringify({ type: "auth.ok", communityContract: BUSINESS_SCHEMA_VERSION }))
      expect(ws.deserializeAttachment()).toMatchObject({
        type: "user",
        userId: "user-42",
        targetUserId: "user-42",
        authenticated: true, sessionId: "test-session", sessionValidUntil: expect.any(Number),
        communityContract: BUSINESS_SCHEMA_VERSION,
        name: "Ana",
        discriminator: "0012",
      })
    })

    it("preserves delivery progress when an existing user socket reauthenticates", async () => {
      const { durable } = createDO()
      mockGetValidSessionWithIdentity.mockResolvedValue({ userId: "user-42", name: "Ana", discriminator: "0012" })
      const operationId = await deriveCommunityDeliveryOperationId("message-reauth")
      const progress = [[operationId, "a".repeat(64), 1, 1]]
      const ws = createMockWebSocket()
      ws.serializeAttachment({ communityContract: BUSINESS_SCHEMA_VERSION,
        type: "user",
        userId: "user-42",
        targetUserId: "user-42",
        authenticated: true, sessionId: "test-session", sessionValidUntil: Date.now() + 60_000,
        communityDeliveryProgress: progress,
      })

      await durable.webSocketMessage(ws as any, JSON.stringify({ type: "auth", token: "valid-token", communityContract: BUSINESS_SCHEMA_VERSION }))

      expect(ws.deserializeAttachment()).toMatchObject({ communityContract: BUSINESS_SCHEMA_VERSION,
        type: "user",
        userId: "user-42",
        authenticated: true, sessionId: "test-session", sessionValidUntil: expect.any(Number),
        communityDeliveryProgress: progress,
      })
    })

    it.each([1, 2, 3, BUSINESS_SCHEMA_VERSION - 1])("refuses reauthentication from an obsolete business socket %s", async version => {
      const { durable } = createDO()
      mockGetValidSessionWithIdentity.mockResolvedValue({ userId: "user-42", name: "Ana", discriminator: "0012" })
      const ws = createMockWebSocket()
      ws.serializeAttachment({ type: "user", userId: "user-42", targetUserId: "user-42", authenticated: true, sessionId: "test-session", sessionValidUntil: Date.now() + 60_000, communityContract: version })
      await durable.webSocketMessage(ws as any, JSON.stringify({ type: "auth", token: "valid-token", communityContract: BUSINESS_SCHEMA_VERSION }))
      expect(ws.close).toHaveBeenCalledWith(1008, "Unsupported community contract")
      expect(ws.send).toHaveBeenCalledWith(JSON.stringify({ type: "auth.error", error: "Unsupported community contract", communityContract: BUSINESS_SCHEMA_VERSION }))
      expect(ws.send.mock.calls.every(([frame]) => JSON.parse(frame).type !== "auth.ok")).toBe(true)
    })

    it.each([undefined, 1, 2, 3, BUSINESS_SCHEMA_VERSION - 1, BUSINESS_SCHEMA_VERSION + 1])("rejects requested contract %s before storing current authentication", async version => {
      const { durable } = createDO()
      mockGetValidSessionWithIdentity.mockResolvedValue({ userId: "user-42", name: "Ana", discriminator: "0012" })
      const ws = createMockWebSocket()
      ws.serializeAttachment({ type: "user", userId: "", targetUserId: "user-42", authenticated: false })
      await durable.webSocketMessage(ws as any, JSON.stringify({ type: "auth", token: "valid-token", ...(version === undefined ? {} : { communityContract: version }) }))
      expect(ws.deserializeAttachment()).toMatchObject({ authenticated: false })
      expect(ws.close).toHaveBeenCalledWith(1008, "Unsupported community contract")
      expect(ws.send).toHaveBeenCalledWith(JSON.stringify({ type: "auth.error", error: "Unsupported community contract", communityContract: BUSINESS_SCHEMA_VERSION }))
    })

    it("confirms the explicit current contract on first authentication", async () => {
      const { durable } = createDO()
      mockGetValidSessionWithIdentity.mockResolvedValue({ userId: "user-42", name: "Ana", discriminator: "0012" })
      const ws = createMockWebSocket()
      ws.serializeAttachment({ type: "user", userId: "", targetUserId: "user-42", authenticated: false })
      await durable.webSocketMessage(ws as any, JSON.stringify({ type: "auth", token: "valid-token", communityContract: BUSINESS_SCHEMA_VERSION }))
      expect(ws.deserializeAttachment()).toMatchObject({ authenticated: true, communityContract: BUSINESS_SCHEMA_VERSION })
      expect(ws.send).toHaveBeenCalledWith(JSON.stringify({ type: "auth.ok", communityContract: BUSINESS_SCHEMA_VERSION }))
    })

    it("retries a transient session lookup before authenticating", async () => {
      const { durable } = createDO()
      mockGetValidSessionWithIdentity
        .mockRejectedValueOnce(new Error("SQLITE_BUSY"))
        .mockResolvedValueOnce({ userId: "user-42", name: "Ana", discriminator: "0012" })
      mockWithD1Retry.mockImplementation(async (fn) => {
        try {
          return await fn()
        } catch {
          return fn()
        }
      })
      const ws = createUserSocket({ userId: "", targetUserId: "user-42", authenticated: false })

      await durable.webSocketMessage(ws as any, JSON.stringify({ type: "auth", token: "valid-token", communityContract: BUSINESS_SCHEMA_VERSION }))

      expect(mockWithD1Retry).toHaveBeenCalledWith(expect.any(Function), {
        route: "ws-do:user-auth-session",
      })
      expect(mockGetValidSessionWithIdentity).toHaveBeenCalledTimes(2)
      expect(ws.send).toHaveBeenCalledWith(JSON.stringify({ type: "auth.ok", communityContract: BUSINESS_SCHEMA_VERSION }))
      expect(ws.close).not.toHaveBeenCalled()
    })

    it("first authenticated user connection broadcasts online presence and starts a snapshot", async () => {
      const { durable } = createDO()
      mockGetValidSessionWithIdentity.mockResolvedValue({ userId: "user-42", name: "Ana", discriminator: "0012" })
      mockGetFriendUserIds.mockResolvedValue(["friend-1"])
      mockStubFetch.mockImplementation(async (request: Request) =>
        new (globalThis.Response as any)(
          request.url.includes("/check-user-online")
            ? JSON.stringify({ online: false })
            : JSON.stringify({ sent: 1 }),
        ),
      )
      const ws = createUserSocket({ userId: "", targetUserId: "user-42", authenticated: false })

      await durable.webSocketMessage(ws as any, JSON.stringify({ type: "auth", token: "valid-token", communityContract: BUSINESS_SCHEMA_VERSION }))
      await flushAsyncWork()

      const requests = mockStubFetch.mock.calls.map(([request]) => request as Request)
      expect(requests.some((request) => request.method === "POST" && request.url.endsWith("/community-broadcast"))).toBe(true)
      expect(requests.some((request) => request.method === "GET" && request.url.includes("/check-user-online"))).toBe(true)
    })

    it("second authenticated user connection does not duplicate the online presence transition", async () => {
      const { durable, ctx } = createDO()
      mockGetValidSessionWithIdentity.mockResolvedValue({ userId: "user-42", name: "Ana", discriminator: "0012" })
      mockGetFriendUserIds.mockResolvedValue(["friend-1"])
      mockStubFetch.mockResolvedValue(new (globalThis.Response as any)(JSON.stringify({ online: false })))
      const existing = createMockWebSocket()
      existing.serializeAttachment({ communityContract: BUSINESS_SCHEMA_VERSION, type: "user", userId: "user-42", authenticated: true, sessionId: "test-session", sessionValidUntil: Date.now() + 60_000 })
      ;(ctx.getWebSockets as ReturnType<typeof vi.fn>).mockReturnValue([existing])
      const ws = createUserSocket({ userId: "", targetUserId: "user-42", authenticated: false })

      await durable.webSocketMessage(ws as any, JSON.stringify({ type: "auth", token: "valid-token", communityContract: BUSINESS_SCHEMA_VERSION }))
      await flushAsyncWork()

      const requests = mockStubFetch.mock.calls.map(([request]) => request as Request)
      expect(requests.some((request) => request.method === "POST" && request.url.endsWith("/broadcast"))).toBe(false)
      expect(requests.some((request) => request.method === "GET" && request.url.includes("/check-user-online"))).toBe(true)
    })

    it("closes an attacker token before auth.ok across router and victim-target DO", async () => {
      const { durable, ctx, env } = createDO()
      mockGetValidSessionWithIdentity.mockResolvedValue({
        userId: "attacker",
        name: "Attacker",
        discriminator: "0066",
      })
      ;(env.WS_DO.get as ReturnType<typeof vi.fn>).mockReturnValue({
        fetch: (request: Request) => durable.fetch(request),
      })
      const request = new Request("http://localhost/?userId=victim", {
        headers: { Upgrade: "websocket" },
      })
      const requestLog = { info: vi.fn() }

      await handleUpgrade({
        request,
        env,
        url: new URL(request.url),
        traceId: "trace-pr0",
        log: { child: vi.fn(() => requestLog) } as any,
      })
      const accepted = (ctx.acceptWebSocket as ReturnType<typeof vi.fn>).mock.calls[0][0]

      await durable.webSocketMessage(
        accepted,
        JSON.stringify({ type: "auth", token: "attacker-session-token", communityContract: BUSINESS_SCHEMA_VERSION }),
      )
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
      const { durable, ctx } = createDO()
      mockGetValidSessionWithIdentity.mockResolvedValue({
        userId: "attacker",
        name: "Attacker",
        discriminator: "0066",
      })
      const ws = createMockWebSocket()
      ws.serializeAttachment({ communityContract: BUSINESS_SCHEMA_VERSION, type: "user", userId: "attacker", authenticated: true, sessionId: "test-session", sessionValidUntil: Date.now() + 60_000 })
      ;(ctx.getWebSockets as ReturnType<typeof vi.fn>).mockReturnValue([ws])

      await durable.webSocketMessage(
        ws as any,
        JSON.stringify({ type: "auth", token: "attacker-session-token", communityContract: BUSINESS_SCHEMA_VERSION }),
      )

      expect(ws.deserializeAttachment()).toMatchObject({
        type: "user",
        userId: "attacker",
        authenticated: false,
      })
      expect(ws.close).toHaveBeenCalledWith(1008, "Unauthorized")

      await durable.webSocketClose(ws as any, 1000, "test complete", true)
      await flushAsyncWork()

      expect(mockGetCoMemberUserIds).not.toHaveBeenCalled()
      expect(mockStubFetch).not.toHaveBeenCalled()
    })

    it("keeps a correctly bound socket authenticated until mismatch close handling", async () => {
      const { durable, ctx } = createDO()
      mockGetValidSessionWithIdentity.mockResolvedValue({
        userId: "attacker",
        name: "Attacker",
        discriminator: "0066",
      })
      mockGetFriendUserIds.mockResolvedValue(["friend-1"])
      mockStubFetch.mockResolvedValue(
        new (globalThis.Response as any)(JSON.stringify({ sent: 1 })),
      )
      const ws = createMockWebSocket()
      ws.serializeAttachment({ communityContract: BUSINESS_SCHEMA_VERSION,
        type: "user",
        userId: "victim",
        targetUserId: "victim",
        authenticated: true, sessionId: "test-session", sessionValidUntil: Date.now() + 60_000,
      })
      ;(ctx.getWebSockets as ReturnType<typeof vi.fn>).mockReturnValue([ws])

      await durable.webSocketMessage(
        ws as any,
        JSON.stringify({ type: "auth", token: "attacker-session-token", communityContract: BUSINESS_SCHEMA_VERSION }),
      )

      expect(ws.deserializeAttachment()).toMatchObject({ communityContract: BUSINESS_SCHEMA_VERSION,
        type: "user",
        userId: "victim",
        targetUserId: "victim",
        authenticated: true, sessionId: "test-session", sessionValidUntil: expect.any(Number),
      })

      await durable.webSocketClose(ws as any, 1000, "test complete", true)
      await flushAsyncWork()

      const [request] = mockStubFetch.mock.calls[0] as [Request]
      expect(await request.clone().json()).toEqual({ schemaVersion: BUSINESS_SCHEMA_VERSION,
        type: "community:presence.update",
        userId: "victim",
        online: false,
      })
    })

    it("closes with 1008 on invalid token", async () => {
      const { durable } = createDO()
      mockGetValidSessionWithIdentity.mockResolvedValue(null)

      const ws = createMockWebSocket()
      ws.serializeAttachment({ type: "user", userId: "", authenticated: false })

      await durable.webSocketMessage(ws as any, JSON.stringify({ type: "auth", token: "bad", communityContract: BUSINESS_SCHEMA_VERSION }))

      expect(ws.close).toHaveBeenCalledWith(1008, "Unauthorized")
      expect(ws.send).not.toHaveBeenCalled()
      expect(mockGetValidSessionWithIdentity).toHaveBeenCalledTimes(1)
    })

    it("closes with 1008 when auth message has no token", async () => {
      const { durable } = createDO()

      const ws = createMockWebSocket()
      ws.serializeAttachment({ type: "user", userId: "", authenticated: false })

      await durable.webSocketMessage(ws as any, JSON.stringify({ type: "auth", communityContract: BUSINESS_SCHEMA_VERSION }))

      expect(ws.close).toHaveBeenCalledWith(1008, "Unauthorized")
      expect(ws.send).not.toHaveBeenCalled()
      expect(mockGetValidSession).not.toHaveBeenCalled()
    })

    it("closes with 1008 when auth message has empty string token", async () => {
      const { durable } = createDO()

      const ws = createMockWebSocket()
      ws.serializeAttachment({ type: "user", userId: "", authenticated: false })

      await durable.webSocketMessage(ws as any, JSON.stringify({ type: "auth", token: "", communityContract: BUSINESS_SCHEMA_VERSION }))

      expect(ws.close).toHaveBeenCalledWith(1008, "Unauthorized")
      expect(ws.send).not.toHaveBeenCalled()
      expect(mockGetValidSession).not.toHaveBeenCalled()
    })

    it("closes unauthenticated connection sending non-auth message", async () => {
      const { durable } = createDO()

      const ws = createMockWebSocket()
      ws.serializeAttachment({ type: "user", userId: "", authenticated: false })

      await durable.webSocketMessage(ws as any, JSON.stringify({ type: "some-event" }))

      expect(ws.close).toHaveBeenCalledWith(1008, "Not authenticated")
    })

    it("closes with 1008 when session token is expired (getValidSession returns null)", async () => {
      const { durable } = createDO()
      mockGetValidSessionWithIdentity.mockResolvedValue(null)

      const ws = createMockWebSocket()
      ws.serializeAttachment({ type: "user", userId: "", authenticated: false })

      await durable.webSocketMessage(ws as any, JSON.stringify({ type: "auth", token: "expired-token", communityContract: BUSINESS_SCHEMA_VERSION }))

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

    it("ignores binary messages", async () => {
      const { durable } = createDO()

      const ws = createMockWebSocket()

      await durable.webSocketMessage(ws as any, new ArrayBuffer(4))

      expect(ws.close).not.toHaveBeenCalled()
      expect(ws.send).not.toHaveBeenCalled()
    })
  })


  it("refuses the retired machine-token handshake without querying credentials", async () => {
    const { durable } = createDO()
    const ws = createMockWebSocket()
    ws.serializeAttachment({ type: "user", targetUserId: "user-1", authenticated: false })
    await durable.webSocketMessage(ws as any, JSON.stringify({ type: "auth", machineToken: "al_retired", daemonId: "old-daemon" }))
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
      const { durable, ctx } = createDO()
      const closing = createMockWebSocket()
      closing.serializeAttachment({ communityContract: BUSINESS_SCHEMA_VERSION, type: "user", userId: "user-1", authenticated: true, sessionId: "test-session", sessionValidUntil: Date.now() + 60_000 })
      const other = createMockWebSocket()
      other.serializeAttachment({ communityContract: BUSINESS_SCHEMA_VERSION, type: "user", userId: "user-1", authenticated: true, sessionId: "test-session", sessionValidUntil: Date.now() + 60_000 })
      ;(ctx.getWebSockets as ReturnType<typeof vi.fn>).mockReturnValue([closing, other])

      await durable.webSocketClose(closing as any, 1000, "test complete", true)
      await flushAsyncWork()

      expect(mockGetCoMemberUserIds).not.toHaveBeenCalled()
      expect(mockStubFetch).not.toHaveBeenCalled()
    })

    it("keeps user presence online when auto-reply already removed the closing tab", async () => {
      const { durable, ctx } = createDO()
      const closing = createMockWebSocket()
      closing.serializeAttachment({ communityContract: BUSINESS_SCHEMA_VERSION, type: "user", userId: "user-1", authenticated: true, sessionId: "test-session", sessionValidUntil: Date.now() + 60_000 })
      const other = createMockWebSocket()
      other.serializeAttachment({ communityContract: BUSINESS_SCHEMA_VERSION, type: "user", userId: "user-1", authenticated: true, sessionId: "test-session", sessionValidUntil: Date.now() + 60_000 })
      ;(ctx.getWebSockets as ReturnType<typeof vi.fn>).mockReturnValue([other])

      await durable.webSocketClose(closing as any, 1000, "test complete", true)
      await flushAsyncWork()

      expect(mockGetCoMemberUserIds).not.toHaveBeenCalled()
      expect(mockStubFetch).not.toHaveBeenCalled()
    })

    it("broadcasts offline presence when the last authenticated user tab closes", async () => {
      const { durable, ctx } = createDO()
      mockGetFriendUserIds.mockResolvedValue(["friend-1"])
      mockStubFetch.mockResolvedValue(new (globalThis.Response as any)(JSON.stringify({ sent: 1 })))
      const closing = createMockWebSocket()
      closing.serializeAttachment({ communityContract: BUSINESS_SCHEMA_VERSION, type: "user", userId: "user-1", authenticated: true, sessionId: "test-session", sessionValidUntil: Date.now() + 60_000 })
      ;(ctx.getWebSockets as ReturnType<typeof vi.fn>).mockReturnValue([closing])

      await durable.webSocketClose(closing as any, 1000, "test complete", true)
      await flushAsyncWork()

      const [request] = mockStubFetch.mock.calls[0] as [Request]
      expect(await request.clone().json()).toEqual({ schemaVersion: BUSINESS_SCHEMA_VERSION,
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
  it.each(["revoked", "historical"])("does not deliver private events to a %s session", async (mode) => {
    const { durable, ctx } = createDO()
    const ws = createMockWebSocket()
    ws.serializeAttachment({ communityContract: BUSINESS_SCHEMA_VERSION, type: "user", userId: "user-42", authenticated: true,
      ...(mode === "historical" ? {} : { sessionId: "old-session", sessionValidUntil: 0 }),
    })
    ;(ctx.getWebSockets as ReturnType<typeof vi.fn>).mockReturnValue([ws])
    mockGetValidSessionByIdForUser.mockResolvedValue(null)
    await durable.fetch(new Request("http://internal/community-broadcast", {
      method: "POST", headers: { [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION), [INTERNAL_USER_TARGET_HEADER]: "user-42" },
      body: JSON.stringify({ schemaVersion: BUSINESS_SCHEMA_VERSION, type: "community:status.update", userId: "user-42", statusEmoji: null, statusText: "private" }),
    }))
    expect(ws.send).not.toHaveBeenCalled()
    expect(ws.close).toHaveBeenCalledWith(1008, "Session expired or revoked")
    expect(ws.deserializeAttachment()).toMatchObject({ authenticated: false })
  })

  it("retries transient D1 errors on session refresh and recovers without disconnecting", async () => {
    const { withD1Retry } = await vi.importActual<typeof import("@alook/shared/db")>("@alook/shared/db")
    mockWithD1Retry.mockImplementation(async <T>(fn: () => Promise<T>): Promise<T> =>
      withD1Retry(fn, { baseDelayMs: 0 }))
    const { durable, ctx } = createDO()
    const ws = createMockWebSocket()
    const expiresAt = new Date(Date.now() + 120_000).toISOString()
    ws.serializeAttachment({ communityContract: BUSINESS_SCHEMA_VERSION, type: "user", userId: "user-42", authenticated: true, sessionId: "live-session", sessionValidUntil: 0 })
    ;(ctx.getWebSockets as ReturnType<typeof vi.fn>).mockReturnValue([ws])
    mockGetValidSessionByIdForUser
      .mockRejectedValueOnce(makeD1Error("internal_error"))
      .mockResolvedValueOnce({ expiresAt })

    const res = await durable.fetch(new Request("http://internal/community-broadcast", {
      method: "POST", headers: { [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION), [INTERNAL_USER_TARGET_HEADER]: "user-42" },
      body: JSON.stringify({ schemaVersion: BUSINESS_SCHEMA_VERSION, type: "community:status.update", userId: "user-42", statusEmoji: null, statusText: "recovered" }),
    }))
    expect(res.status).toBe(200)
    expect(mockGetValidSessionByIdForUser).toHaveBeenCalledTimes(2)
    expect(ws.close).not.toHaveBeenCalled()
    expect(ws.send).toHaveBeenCalledOnce()
  })

  it("keeps the socket open on sustained D1 session refresh failure while refusing private delivery", async () => {
    const { durable, ctx } = createDO()
    const ws = createMockWebSocket()
    ws.serializeAttachment({ communityContract: BUSINESS_SCHEMA_VERSION, type: "user", userId: "user-42", authenticated: true, sessionId: "live-session", sessionValidUntil: 0 })
    ;(ctx.getWebSockets as ReturnType<typeof vi.fn>).mockReturnValue([ws])
    mockGetValidSessionByIdForUser.mockRejectedValue(new Error("D1 unavailable"))

    const res = await durable.fetch(new Request("http://internal/community-broadcast", {
      method: "POST", headers: { [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION), [INTERNAL_USER_TARGET_HEADER]: "user-42" },
      body: JSON.stringify({ schemaVersion: BUSINESS_SCHEMA_VERSION, type: "community:status.update", userId: "user-42", statusEmoji: null, statusText: "private" }),
    }))
    expect(res.status).toBe(503)
    expect(ws.send).not.toHaveBeenCalled()
    expect(ws.close).not.toHaveBeenCalled()
    expect(ws.deserializeAttachment()).toMatchObject({ authenticated: true, sessionValidUntil: 0 })

    await durable.webSocketMessage(ws as unknown as WebSocket, JSON.stringify({ type: "connection.ping", nonce: "stay-alive" }))
    expect(ws.close).not.toHaveBeenCalled()
    expect(ws.send).toHaveBeenCalledWith(JSON.stringify({ type: "connection.pong", nonce: "stay-alive" }))
  })

  it("refreshes a hibernated valid session and caps its lease at session expiry", async () => {
    const { durable } = createDO()
    const ws = createMockWebSocket()
    const expiresAt = new Date(Date.now() + 10_000).toISOString()
    ws.serializeAttachment({ communityContract: BUSINESS_SCHEMA_VERSION, type: "user", userId: "user-42", authenticated: true, sessionId: "session", sessionValidUntil: 0 })
    mockGetValidSessionByIdForUser.mockResolvedValue({ expiresAt })
    await durable.webSocketMessage(ws as unknown as WebSocket, JSON.stringify({ type: "connection.ping", nonce: "ping" }))
    expect(mockGetValidSessionByIdForUser).toHaveBeenCalledWith({}, "session", "user-42")
    expect(ws.deserializeAttachment()).toMatchObject({ sessionValidUntil: Date.parse(expiresAt) })
    expect(ws.close).not.toHaveBeenCalled()
  })
})

describe("current socket frame version admission", () => {
  beforeEach(() => resetHarness())
  afterEach(() => cleanupHarness())
  it.each([undefined, BUSINESS_SCHEMA_VERSION - 1, BUSINESS_SCHEMA_VERSION + 1])("closes a current authenticated socket for community frame version %s before side effects", async version => {
    const { durable } = createDO()
    const ws = createMockWebSocket()
    const state = { communityContract: BUSINESS_SCHEMA_VERSION, type: "user", userId: "user-42", authenticated: true, sessionId: "session", sessionValidUntil: Date.now() + 60_000 }
    ws.serializeAttachment(state)
    await durable.webSocketMessage(ws as unknown as WebSocket, JSON.stringify({ type: "community:status.update", schemaVersion: version, userId: "user-42", statusEmoji: null, statusText: "Must not publish" }))
    expect(ws.close).toHaveBeenCalledWith(1008, "Unsupported community contract")
    expect(mockUpdateProfile).not.toHaveBeenCalled()
    expect(ws.send).not.toHaveBeenCalled()
    expect(ws.deserializeAttachment()).toEqual(state)
  })

  it("sends one atomic BOT_RUNTIME_SNAPSHOT (bots + runningWorkThreads) on auth & bot.runtime_resync and replaces per-machine state atomically", async () => {
    const { durable, getWebSockets } = createDO()
    getWebSockets.mockReturnValue([])
    const postRuntime = (body: Record<string, unknown>) => durable.fetch(new Request("http://internal/owned-bot-runtime", {
      method: "POST",
      headers: { "Content-Type": "application/json", [INTERNAL_USER_TARGET_HEADER]: "u_owner" },
      body: JSON.stringify(body),
    }))
    const cloneA = { id: "c_0123456789abcdef", purpose: "Hydrate on refresh", status: "working" as const, createdAt: "2026-12-13T10:00:00.000Z", workingSince: "2026-12-13T10:01:00.000Z", model: "gpt-5.4" }
    const thread1 = { channelId: "wt_1", title: "Fix WS sync", projectId: "proj_1", projectName: "alook", updatedAt: "2026-12-18T01:00:00.000Z", lastMessageAt: "2026-12-18T01:00:00.000Z" }

    // Seed two bots on m_1, one on m_2; legacy omitted-clones upsert preserves bot_1 clones
    expect((await postRuntime({ op: "upsert_bot", botId: "bot_1", machineId: "m_1", online: true, state: "working", clones: [cloneA] })).status).toBe(200)
    expect((await postRuntime({ op: "upsert_bot", botId: "bot_ghost", machineId: "m_1", online: true, state: "working", clones: [cloneA] })).status).toBe(200)
    expect((await postRuntime({ op: "upsert_bot", botId: "bot_2", machineId: "m_2", online: true, state: "idle", clones: [] })).status).toBe(200)
    expect((await postRuntime({ op: "upsert_bot", botId: "bot_1", machineId: "m_1", online: true, state: "working" })).status).toBe(200)

    mockListRunningWorkThreadsForOwner.mockResolvedValue([thread1])
    mockGetValidSessionWithIdentity.mockResolvedValue({ userId: "u_owner", name: "gus", discriminator: "1813" })
    const ws1 = createMockWebSocket()
    ws1.serializeAttachment({ type: "user", userId: "", targetUserId: "u_owner", authenticated: false })
    getWebSockets.mockReturnValue([ws1])
    await durable.webSocketMessage(ws1 as unknown as WebSocket, JSON.stringify({ type: "auth", token: "valid-token", communityContract: BUSINESS_SCHEMA_VERSION }))
    await flushAsyncWork()

    const frames = () => (ws1.send as ReturnType<typeof vi.fn>).mock.calls.map(([raw]) => JSON.parse(String(raw)))
    const snapshots = frames().filter((f) => f.type === "community:bot.runtime_snapshot")
    expect(snapshots).toEqual([{
      type: "community:bot.runtime_snapshot",
      bots: [
        { botId: "bot_1", machineId: "m_1", online: true, state: "working", clones: [cloneA] },
        { botId: "bot_ghost", machineId: "m_1", online: true, state: "working", clones: [cloneA] },
        { botId: "bot_2", machineId: "m_2", online: true, state: "idle", clones: [] },
      ],
      runningWorkThreads: [thread1],
      snapshotAt: expect.any(String),
      schemaVersion: BUSINESS_SCHEMA_VERSION,
    }])

    // replace_machine clears bot_1 ghost clones & purges deleted bot_ghost without touching m_2
    ;(ws1.send as ReturnType<typeof vi.fn>).mockClear()
    expect((await postRuntime({ op: "replace_machine", machineId: "m_1", bots: [{ botId: "bot_1", online: true, state: "idle" }] })).status).toBe(200)
    expect(frames()).toEqual([{
      type: "community:bot.runtime_update",
      bots: [{ botId: "bot_1", machineId: "m_1", online: true, state: "idle", clones: [] }],
      removedBotIds: ["bot_ghost"],
      schemaVersion: BUSINESS_SCHEMA_VERSION,
    }])

    // offline_machine marks m_1 offline without touching m_2; bot.runtime_resync replies with atomic snapshot
    ;(ws1.send as ReturnType<typeof vi.fn>).mockClear()
    expect((await postRuntime({ op: "offline_machine", machineId: "m_1" })).status).toBe(200)
    expect(frames()).toEqual([{
      type: "community:bot.runtime_update",
      bots: [{ botId: "bot_1", machineId: "m_1", online: false, state: "offline", clones: [] }],
      schemaVersion: BUSINESS_SCHEMA_VERSION,
    }])
    ;(ws1.send as ReturnType<typeof vi.fn>).mockClear()
    mockListRunningWorkThreadsForOwner.mockResolvedValue([])
    await durable.webSocketMessage(ws1 as unknown as WebSocket, JSON.stringify({ type: "community:bot.runtime_resync", schemaVersion: BUSINESS_SCHEMA_VERSION }))
    await flushAsyncWork()
    expect(frames()).toEqual([{
      type: "community:bot.runtime_snapshot",
      bots: [
        { botId: "bot_2", machineId: "m_2", online: true, state: "idle", clones: [] },
        { botId: "bot_1", machineId: "m_1", online: false, state: "offline", clones: [] },
      ],
      runningWorkThreads: [],
      snapshotAt: expect.any(String),
      schemaVersion: BUSINESS_SCHEMA_VERSION,
    }])
  })

  it("skips duplicate owned-bot-runtime updates when unchanged and clears clones only on explicit clones: []", async () => {
    const { durable, getWebSockets } = createDO()
    const ws = createMockWebSocket()
    ws.serializeAttachment({ communityContract: BUSINESS_SCHEMA_VERSION, type: "user", userId: "u_owner", authenticated: true, sessionId: "test-session", sessionValidUntil: Date.now() + 60_000 })
    getWebSockets.mockReturnValue([ws])
    const postRuntime = (body: Record<string, unknown>) => durable.fetch(new Request("http://internal/owned-bot-runtime", {
      method: "POST",
      headers: { "Content-Type": "application/json", [INTERNAL_USER_TARGET_HEADER]: "u_owner" },
      body: JSON.stringify(body),
    })).then((r) => r.json())
    const snapshot = [{ id: "c_0123456789abcdef", purpose: "Dedupe test", status: "working" as const, createdAt: "2026-12-13T10:00:00.000Z", workingSince: "2026-12-13T10:01:00.000Z", model: "gpt-5.4" }]

    await expect(postRuntime({ op: "upsert_bot", botId: "bot_1", machineId: "m_1", online: true, state: "working", clones: snapshot })).resolves.toEqual({ sent: 1, changed: true })
    await expect(postRuntime({ op: "upsert_bot", botId: "bot_1", machineId: "m_1", online: true, state: "working", clones: snapshot })).resolves.toEqual({ sent: 0, changed: false })
    await expect(postRuntime({ op: "upsert_bot", botId: "bot_1", machineId: "m_1", online: true, state: "working" })).resolves.toEqual({ sent: 0, changed: false })
    await expect(postRuntime({ op: "upsert_bot", botId: "bot_1", machineId: "m_1", online: true, state: "idle", clones: [] })).resolves.toEqual({ sent: 1, changed: true })
    await expect(postRuntime({ op: "upsert_bot", botId: "bot_1", machineId: "m_1", online: true, state: "idle", clones: [] })).resolves.toEqual({ sent: 0, changed: false })
    expect(ws.send).toHaveBeenCalledTimes(2)
  })

  it("bounds ownedBotRuntime to MAX_OWNED_BOT_RUNTIME_ENTRIES by evicting oldest bots on overflow", async () => {
    const { durable, getWebSockets } = createDO()
    getWebSockets.mockReturnValue([])
    const overflow = 5, total = MAX_OWNED_BOT_RUNTIME_ENTRIES + overflow
    for (let i = 0; i < total; i += 1) {
      const res = await durable.fetch(new Request("http://internal/owned-bot-runtime", {
        method: "POST",
        headers: { "Content-Type": "application/json", [INTERNAL_USER_TARGET_HEADER]: "u_owner" },
        body: JSON.stringify({ op: "upsert_bot", botId: `bot_${i}`, machineId: "m_1", online: true, state: "working", clones: [{ id: `c_${String(i).padStart(16, "0")}`, purpose: `Task ${i}`, status: "working", createdAt: "2026-12-13T10:00:00.000Z" }] }),
      }))
      expect(res.status).toBe(200)
    }
    mockGetValidSessionWithIdentity.mockResolvedValue({ userId: "u_owner", name: "gus", discriminator: "1813" })
    const ws = createMockWebSocket()
    ws.serializeAttachment({ type: "user", userId: "", targetUserId: "u_owner", authenticated: false })
    getWebSockets.mockReturnValue([ws])
    await durable.webSocketMessage(ws as unknown as WebSocket, JSON.stringify({ type: "auth", token: "valid-token", communityContract: BUSINESS_SCHEMA_VERSION }))
    await flushAsyncWork()
    const snap = (ws.send as ReturnType<typeof vi.fn>).mock.calls.map(([raw]) => JSON.parse(String(raw)) as { type?: string; bots?: Array<{ botId: string }> }).find((f) => f.type === "community:bot.runtime_snapshot")
    const hydratedBotIds = (snap?.bots ?? []).map((b) => b.botId)
    expect(hydratedBotIds).toHaveLength(MAX_OWNED_BOT_RUNTIME_ENTRIES)
    for (let i = 0; i < overflow; i += 1) expect(hydratedBotIds).not.toContain(`bot_${i}`)
    expect(hydratedBotIds[0]).toBe(`bot_${overflow}`)
    expect(hydratedBotIds.at(-1)).toBe(`bot_${total - 1}`)
  })

  it("persists ownedBotRuntime across User DO hibernation, replays atomically on auth, and deletes storage when removed", async () => {
    const { durable, ctx, env, getWebSockets, storage, store } = createDO()
    getWebSockets.mockReturnValue([])
    expect((await durable.fetch(new Request("http://internal/owned-bot-runtime", {
      method: "POST",
      headers: { "Content-Type": "application/json", [INTERNAL_USER_TARGET_HEADER]: "u_owner" },
      body: JSON.stringify({ op: "upsert_bot", botId: "bot_hibernated", machineId: "m_1", online: true, state: "working", clones: [{ id: "c_fedcba9876543210", purpose: "Survive DO hibernation", status: "working", createdAt: "2026-12-15T01:00:00.000Z", workingSince: "2026-12-15T01:02:00.000Z", model: "gpt-5.4" }] }),
    }))).status).toBe(200)
    expect(store.has(OWNED_BOT_RUNTIME_KEY)).toBe(true)

    const wokenDurable = new WebSocketDurableObject(ctx, env)
    mockGetValidSessionWithIdentity.mockResolvedValue({ userId: "u_owner", name: "gus", discriminator: "1813" })
    const ws = createMockWebSocket()
    ws.serializeAttachment({ type: "user", userId: "", targetUserId: "u_owner", authenticated: false })
    getWebSockets.mockReturnValue([ws])
    await wokenDurable.webSocketMessage(ws as unknown as WebSocket, JSON.stringify({ type: "auth", token: "valid-token", communityContract: BUSINESS_SCHEMA_VERSION }))
    await flushAsyncWork()
    const sentFrames = (ws.send as ReturnType<typeof vi.fn>).mock.calls.map(([raw]) => JSON.parse(String(raw)))
    expect(sentFrames).toContainEqual(expect.objectContaining({ type: "community:bot.runtime_snapshot", bots: [expect.objectContaining({ botId: "bot_hibernated", state: "working" })] }))

    const removeRes = await wokenDurable.fetch(new Request("http://internal/community-broadcast", {
      method: "POST",
      headers: { [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION), [INTERNAL_USER_TARGET_HEADER]: "u_owner" },
      body: JSON.stringify({ type: "community:bot.runtime_update", bots: [], removedBotIds: ["bot_hibernated"], schemaVersion: BUSINESS_SCHEMA_VERSION }),
    }))
    expect(removeRes.status).toBe(200)
    expect(storage.delete).toHaveBeenCalledWith(OWNED_BOT_RUNTIME_KEY)
    expect(store.has(OWNED_BOT_RUNTIME_KEY)).toBe(false)
  })

  it("summarizes owned bot runtime from single store across hibernation for GET /bots", async () => {
    const { durable, ctx, env, getWebSockets } = createDO()
    getWebSockets.mockReturnValue([])
    const mutate = (target: WebSocketDurableObject, body: Record<string, unknown>) =>
      target.fetch(new Request("http://internal/owned-bot-runtime", {
        method: "POST",
        headers: { "Content-Type": "application/json", [INTERNAL_USER_TARGET_HEADER]: "u_owner" },
        body: JSON.stringify(body),
      }))
    const readSummary = (target: WebSocketDurableObject) =>
      target.fetch(new Request("http://internal/owned-bot-runtime", { method: "POST" })).then((r) => r.json())

    expect((await mutate(durable, {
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
    expect((await mutate(woken, { op: "upsert_bot", botId: "bot_live", machineId: "m_1", online: true, state: "working", clones: [] })).status).toBe(200)
    await expect(readSummary(woken)).resolves.toEqual({
      bots: { bot_live: { online: true, activityState: "running", workingClones: 0, totalClones: 0 } },
    })

    // Offline transition resets online/activityState/clones cleanly; remove_bot deletes entry
    expect((await mutate(woken, { op: "offline_machine", machineId: "m_1" })).status).toBe(200)
    await expect(readSummary(woken)).resolves.toEqual({
      bots: { bot_live: { online: false, activityState: "idle", workingClones: 0, totalClones: 0 } },
    })
    expect((await mutate(woken, { op: "remove_bot", botId: "bot_live" })).status).toBe(200)
    await expect(readSummary(woken)).resolves.toEqual({ bots: {} })
  })

  it("cleans legacy owned-bot-clones/activity keys on cold wake, isolates users, validates /owned-bot-runtime payloads, and throttles/orders resync snapshots", async () => {
    vi.useFakeTimers()
    try {
      // 1. Cold-DO legacy key cleanup (only when owned-bot-runtime is absent)
      const { durable, getWebSockets, storage, store } = createDO()
      store.set("owned-bot-clones", { bot_legacy: [{ id: "c_old", purpose: "Ghost", status: "working", createdAt: "2026-12-10T00:00:00.000Z" }] })
      store.set("owned-bot-activity", { bot_legacy: "running" })
      getWebSockets.mockReturnValue([])
      await expect((await durable.fetch(new Request("http://internal/owned-bot-runtime", { method: "POST" }))).json()).resolves.toEqual({ bots: {} })
      expect(store.has("owned-bot-clones")).toBe(false)
      expect(store.has("owned-bot-activity")).toBe(false)
      expect(storage.delete).toHaveBeenCalledWith("owned-bot-clones")
      expect(storage.delete).toHaveBeenCalledWith("owned-bot-activity")

      // 2. Validation (400 on missing/invalid target header, unknown op, or missing required fields)
      for (const req of [
        new Request("http://internal/owned-bot-runtime", { method: "POST", body: JSON.stringify({ op: "remove_bot", botId: "b1" }) }),
        new Request("http://internal/owned-bot-runtime", { method: "POST", headers: { [INTERNAL_USER_TARGET_HEADER]: "u_owner" }, body: JSON.stringify({ op: "unknown_op" }) }),
        new Request("http://internal/owned-bot-runtime", { method: "POST", headers: { [INTERNAL_USER_TARGET_HEADER]: "u_owner" }, body: JSON.stringify({ op: "upsert_bot", botId: "b1" }) }),
      ]) {
        expect((await durable.fetch(req)).status).toBe(400)
      }

      // 3. Cross-user isolation: u_stranger never receives u_owner's BOT_RUNTIME_UPDATE
      const ownerWs = createMockWebSocket()
      ownerWs.serializeAttachment({ communityContract: BUSINESS_SCHEMA_VERSION, type: "user", userId: "u_owner", authenticated: true, sessionId: "s1", sessionValidUntil: Date.now() + 60_000 })
      const strangerWs = createMockWebSocket()
      strangerWs.serializeAttachment({ communityContract: BUSINESS_SCHEMA_VERSION, type: "user", userId: "u_stranger", authenticated: true, sessionId: "s2", sessionValidUntil: Date.now() + 60_000 })
      getWebSockets.mockReturnValue([ownerWs, strangerWs])
      expect((await durable.fetch(new Request("http://internal/owned-bot-runtime", {
        method: "POST",
        headers: { "Content-Type": "application/json", [INTERNAL_USER_TARGET_HEADER]: "u_owner" },
        body: JSON.stringify({ op: "upsert_bot", botId: "bot_priv", machineId: "m_1", online: true, state: "working", clones: [] }),
      }))).status).toBe(200)
      expect(ownerWs.send).toHaveBeenCalledTimes(1)
      expect(strangerWs.send).not.toHaveBeenCalled()

      // 4. Per-socket resync throttle/coalescing + monotonic seq drop + auth.ok exempt from cooldown
      ;(ownerWs.send as ReturnType<typeof vi.fn>).mockClear()
      let resolveSlowResync!: (rows: unknown[]) => void
      mockListRunningWorkThreadsForOwner.mockReturnValueOnce(new Promise((r) => { resolveSlowResync = r }))
      const resyncFrame = JSON.stringify({ type: "community:bot.runtime_resync", schemaVersion: BUSINESS_SCHEMA_VERSION })
      await durable.webSocketMessage(ownerWs as unknown as WebSocket, resyncFrame)
      // Burst while in-flight is coalesced (still only 1 D1 query)
      await durable.webSocketMessage(ownerWs as unknown as WebSocket, resyncFrame)
      expect(mockListRunningWorkThreadsForOwner).toHaveBeenCalledTimes(1)

      // Newer auth.ok on same socket (e.g. re-auth handshake) is exempt from cooldown and supersedes slow resync via monotonic seq
      ownerWs.serializeAttachment({ type: "user", userId: "", targetUserId: "u_owner", authenticated: false })
      mockGetValidSessionWithIdentity.mockResolvedValue({ userId: "u_owner", name: "gus", discriminator: "1813" })
      mockListRunningWorkThreadsForOwner.mockResolvedValueOnce([])
      await durable.webSocketMessage(ownerWs as unknown as WebSocket, JSON.stringify({ type: "auth", token: "valid-token", communityContract: BUSINESS_SCHEMA_VERSION }))
      for (let i = 0; i < 6; i += 1) await Promise.resolve()
      const snapsAfterAuth = (ownerWs.send as ReturnType<typeof vi.fn>).mock.calls.map(([r]) => JSON.parse(String(r))).filter((f) => f.type === "community:bot.runtime_snapshot")
      expect(snapsAfterAuth).toHaveLength(1)
      expect(snapsAfterAuth[0].runningWorkThreads).toEqual([])

      // Slow older resync finishes AFTER auth -> dropped by monotonic seq guard (never overwrites!)
      resolveSlowResync([{ channelId: "wt_stale", title: "Stale", projectId: null, projectName: null, updatedAt: "2026-12-18T00:00:00.000Z", lastMessageAt: null }])
      for (let i = 0; i < 6; i += 1) await Promise.resolve()
      const snapsAfterLate = (ownerWs.send as ReturnType<typeof vi.fn>).mock.calls.map(([r]) => JSON.parse(String(r))).filter((f) => f.type === "community:bot.runtime_snapshot")
      expect(snapsAfterLate).toHaveLength(1)

      // Within cooldown, resync is throttled; after cooldown elapses, resync executes again
      await durable.webSocketMessage(ownerWs as unknown as WebSocket, resyncFrame)
      expect(mockListRunningWorkThreadsForOwner).toHaveBeenCalledTimes(2)
      vi.advanceTimersByTime(BOT_RUNTIME_RESYNC_COOLDOWN_MS + 1)
      mockListRunningWorkThreadsForOwner.mockResolvedValueOnce([])
      await durable.webSocketMessage(ownerWs as unknown as WebSocket, resyncFrame)
      expect(mockListRunningWorkThreadsForOwner).toHaveBeenCalledTimes(3)
    } finally {
      vi.useRealTimers()
    }
  })
})
