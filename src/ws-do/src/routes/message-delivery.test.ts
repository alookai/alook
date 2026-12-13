import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  BUSINESS_SCHEMA_VERSION,
  COMMUNITY_BROWSER_EVENT_MAX_BYTES,
  COMMUNITY_DELIVERY_OPERATION_ID_HEADER,
  MESSAGE_DELIVERY_MAX_EVENTS_PER_USER,
  WS_EVENTS,
  deriveCommunityDeliveryOperationId,
  prepareCommunityDeliveryEvents,
  type CommunityWsEvent,
  type MessageDeliveryBatch,
} from "@alook/shared"
import { createCommunityDeliveryReceipt } from "../community-delivery-receipt"
import { INTERNAL_USER_TARGET_HEADER } from "../internal-user-broadcast"
import {
  createRouterTestContext,
  loadRouter,
  type RouterHandler,
  type RouterTestContext,
} from "./test-harness"

const messageEvent = {
  type: "community:message.create" as const,
  profiles: [{ id: "author", name: "Alice", discriminator: "0001", avatar: null, avatarVersion: 0 }],
  channelId: "thread-1",
  serverId: "server-1",
  parentChannelId: "forum-1",
  message: {
    id: "message-1", channelId: "thread-1", replyToId: null, clientNonce: null, attachments: [],
    seq: 4,
    authorId: "author",
    authorName: "Alice",
    authorAvatarVersion: 0,
    content: "hello",
    type: "chat" as const,
    createdAt: "2026-08-18T00:00:00.000Z",
  },
}

const batch = {
  communityContract: BUSINESS_SCHEMA_VERSION,
  messageId: "message-1",
  messageEvent,
  contentUserIds: ["author", "overlap"],
  unreadPlainUserIds: [],
  unreadMentionUserIds: ["overlap"],
  mentionUserIds: ["overlap", "mention-only"],
  parentProjection: {
    type: "community:channel.child_update" as const,
    parentChannelId: "forum-1",
    channelId: "thread-1",
    changes: { messageCount: 4, lastMessageAt: "2026-08-18T00:00:00.000Z" },
  },
  parentProjectionUserIds: ["overlap", "parent-only"],
}

type InternalBundleBody = {
  operationId: string
  operationDigest: string
  events: Array<{ type: string; [key: string]: unknown }>
}

async function successfulReceipt(request: Request): Promise<Response> {
  const body = await request.clone().json() as InternalBundleBody
  return Response.json(createCommunityDeliveryReceipt({
    status: "complete",
    operationId: body.operationId,
    operationDigest: body.operationDigest,
    eventCount: body.events.length,
    results: [],
  }))
}

async function deliveryRequest(value: MessageDeliveryBatch = batch): Promise<Request> {
  return new Request("http://localhost/broadcast/community/message-delivery", {
    method: "POST",
    headers: {
      [COMMUNITY_DELIVERY_OPERATION_ID_HEADER]: await deriveCommunityDeliveryOperationId(value.messageId),
    },
    body: JSON.stringify(value),
  })
}

describe("message delivery route", () => {
  let handler: RouterHandler
  let doMock: RouterTestContext["doMock"]
  let env: RouterTestContext["env"]

  beforeEach(async () => {
    vi.resetModules()
    vi.clearAllMocks()
    const context = createRouterTestContext()
    doMock = context.doMock
    env = context.env
    handler = await loadRouter()
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.resetModules()
  })

  it("delivers every actual joined participant and one bounded roster refresh to each other reader", async () => {
    const inputs = new Map<string, InternalBundleBody>()
    doMock.stubFetch.mockImplementation(async (request: Request) => {
      const target = decodeURIComponent(request.headers.get(INTERNAL_USER_TARGET_HEADER)!)
      inputs.set(target, await request.clone().json() as InternalBundleBody)
      return successfulReceipt(request)
    })
    const input: MessageDeliveryBatch = { ...batch,
      contentUserIds: ["author", "overlap", "joined-reply", "reader"], joinedParticipantUserIds: ["author", "overlap", "joined-reply"], rosterRefreshUserId: "author" }
    expect((await handler.fetch(await deliveryRequest(input), env as never)).status).toBe(200)
    for (const id of input.contentUserIds) {
      const changes = inputs.get(id)!.events.filter((event) => event.type === "community:channel.membership.change")
      expect(changes).toEqual([{ schemaVersion: BUSINESS_SCHEMA_VERSION, type: "community:channel.membership.change", channelId: "thread-1", serverId: "server-1",
        userId: id === "reader" ? "author" : id, relation: "notify", present: true }])
      expect(inputs.get(id)!.events.length).toBeLessThanOrEqual(MESSAGE_DELIVERY_MAX_EVENTS_PER_USER)
    }
  })

  it("settles mixed delivered and revoked targets while retaining temporary failures for retry", async () => {
    const inputs = new Map<string, InternalBundleBody[]>()
    let failTransient = true
    doMock.stubFetch.mockImplementation(async (request: Request) => {
      const target = decodeURIComponent(request.headers.get(INTERNAL_USER_TARGET_HEADER)!)
      const body = await request.clone().json() as InternalBundleBody
      inputs.set(target, [...(inputs.get(target) ?? []), body])
      if (target === "revoked") return Response.json({
        status: "cancelled", reason: "access-revoked", targetUserId: target,
        operationId: body.operationId, operationDigest: body.operationDigest, eventCount: body.events.length,
      })
      if (target === "transient" && failTransient) return Response.json({ error: "D1 unavailable" }, { status: 503 })
      return successfulReceipt(request)
    })
    const mixed = { communityContract: BUSINESS_SCHEMA_VERSION, messageId: batch.messageId, messageEvent, contentUserIds: ["success", "revoked", "transient"], unreadPlainUserIds: ["success", "revoked", "transient"], unreadMentionUserIds: [], mentionUserIds: [] }
    const first = await handler.fetch(await deliveryRequest(mixed), env as never)
    expect(first.status).toBe(207)
    expect(await first.json()).toEqual({ failedUserIds: ["transient"] })
    failTransient = false
    const retry = { ...mixed, contentUserIds: ["transient"], unreadPlainUserIds: ["transient"] }
    const second = await handler.fetch(await deliveryRequest(retry), env as never)
    expect(await second.json()).toEqual({ failedUserIds: [] })
    expect(inputs.get("success")).toHaveLength(1)
    expect(inputs.get("revoked")).toHaveLength(1)
    expect(inputs.get("transient")).toHaveLength(2)
    expect(inputs.get("transient")![0]).toEqual(inputs.get("transient")![1])
  })

  it("keeps message and unread events in one ordered bundle per desktop user", async () => {
    doMock.stubFetch.mockImplementation(successfulReceipt)

    const response = await handler.fetch(await deliveryRequest(), env as never)

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({ failedUserIds: [] })
    expect(doMock.stubFetch).toHaveBeenCalledTimes(4)
    const calls = await Promise.all(doMock.stubFetch.mock.calls.map(async ([request]) => {
      const req = request as Request
      return {
        userId: decodeURIComponent(req.headers.get(INTERNAL_USER_TARGET_HEADER)!),
        body: await req.clone().json() as InternalBundleBody,
      }
    }))
    expect(calls).toContainEqual({
      userId: "overlap",
      body: expect.objectContaining({
        operationId: await deriveCommunityDeliveryOperationId("message-1"),
        operationDigest: expect.stringMatching(/^[0-9a-f]{64}$/),
        events: expect.arrayContaining([]),
      }),
    })
    const byUser = new Map(calls.map((call) => [call.userId, call.body]))
    expect(byUser.get("overlap")?.events.map((event) => event.type)).toEqual([
      "community:message.create",
      "community:unread.bump",
      "community:mention.create",
      "community:channel.child_update",
    ])
    expect(byUser.get("mention-only")?.events.map((event) => event.type)).toEqual([
      "community:unread.bump",
      "community:mention.create",
    ])
    expect(byUser.get("mention-only")?.events[0]).toMatchObject({
      channelId: "thread-1",
      serverId: "server-1",
      railChannelId: "forum-1",
      isMention: true,
    })
    expect(byUser.get("mention-only")?.events[1]).toEqual({ schemaVersion: BUSINESS_SCHEMA_VERSION,
      type: "community:mention.create",
      userId: "mention-only",
      messageId: "message-1",
      channelId: "thread-1",
      authorName: "Alice",
    })
    expect(byUser.get("overlap")?.events.filter((event) => (
      event.type === "community:unread.bump"
    ))).toHaveLength(1)
    expect(byUser.get("parent-only")?.events.map((event) => event.type)).toEqual(["community:channel.child_update"])
    expect(new Set(calls.map((call) => call.body.operationId))).toEqual(new Set([
      await deriveCommunityDeliveryOperationId("message-1"),
    ]))
    expect(calls.every((call) => (
      call.body.events.length <= MESSAGE_DELIVERY_MAX_EVENTS_PER_USER
    ))).toBe(true)
    expect(byUser.get("author")?.operationDigest).not.toBe(byUser.get("overlap")?.operationDigest)
  })

  it("delivers passive unread.bump events for muted/mention-only server threads and DMs", async () => {
    const inputs = new Map<string, InternalBundleBody>()
    doMock.stubFetch.mockImplementation(async (request: Request) => {
      const target = decodeURIComponent(request.headers.get(INTERNAL_USER_TARGET_HEADER)!)
      inputs.set(target, await request.clone().json() as InternalBundleBody)
      return successfulReceipt(request)
    })

    const serverBatch: MessageDeliveryBatch = {
      ...batch,
      contentUserIds: ["passive-server"],
      unreadPlainUserIds: [],
      unreadMentionUserIds: [],
      unreadPassiveUserIds: ["passive-server"],
      mentionUserIds: [],
      parentProjection: undefined,
      parentProjectionUserIds: undefined,
    }
    expect((await handler.fetch(await deliveryRequest(serverBatch), env as never)).status).toBe(200)
    expect(inputs.get("passive-server")?.events.find((e) => e.type === WS_EVENTS.UNREAD_BUMP)).toEqual({
      schemaVersion: BUSINESS_SCHEMA_VERSION,
      type: WS_EVENTS.UNREAD_BUMP,
      userId: "passive-server",
      channelId: "thread-1",
      serverId: "server-1",
      railChannelId: "forum-1",
      isMention: false,
      passive: true,
    })

    const dmMessageEvent = {
      ...messageEvent,
      channelId: "dm-1",
      serverId: undefined,
      parentChannelId: undefined,
      message: { ...messageEvent.message, id: "message-dm-1", channelId: "dm-1" },
    }
    const dmBatch: MessageDeliveryBatch = {
      communityContract: BUSINESS_SCHEMA_VERSION,
      messageId: "message-dm-1",
      messageEvent: dmMessageEvent,
      contentUserIds: ["passive-dm"],
      unreadPlainUserIds: [],
      unreadMentionUserIds: [],
      unreadPassiveUserIds: ["passive-dm"],
      mentionUserIds: [],
    }
    expect((await handler.fetch(await deliveryRequest(dmBatch), env as never)).status).toBe(200)
    expect(inputs.get("passive-dm")?.events.find((e) => e.type === WS_EVENTS.UNREAD_BUMP)).toEqual({
      schemaVersion: BUSINESS_SCHEMA_VERSION,
      type: WS_EVENTS.UNREAD_BUMP,
      userId: "passive-dm",
      channelId: "dm-1",
      isMention: false,
      passive: true,
    })
  })

  it("returns an exact failed subset while healthy siblings complete", async () => {
    doMock.stubFetch.mockImplementation(async (request: Request) => {
      const userId = decodeURIComponent(request.headers.get(INTERNAL_USER_TARGET_HEADER)!)
      if (userId === "overlap") return new Response("bad", { status: 502 })
      return successfulReceipt(request)
    })

    const response = await handler.fetch(await deliveryRequest(), env as never)

    expect(response.status).toBe(207)
    await expect(response.json()).resolves.toEqual({ failedUserIds: ["overlap"] })
    expect(doMock.stubFetch).toHaveBeenCalledTimes(4)
  })

  it("keeps the operation ID and per-user digest stable after an accepted enqueue response is lost", async () => {
    const mentionOnlyBodies: InternalBundleBody[] = []
    let mentionOnlyAttempts = 0
    doMock.stubFetch.mockImplementation(async (request: Request) => {
      const userId = decodeURIComponent(request.headers.get(INTERNAL_USER_TARGET_HEADER)!)
      if (userId !== "mention-only") return successfulReceipt(request)
      const body = await request.clone().json() as InternalBundleBody
      mentionOnlyBodies.push(body)
      mentionOnlyAttempts += 1
      if (mentionOnlyAttempts === 1) return new Response("")
      return successfulReceipt(request)
    })

    const retryBatch = {
      ...batch,
      contentUserIds: [],
      unreadMentionUserIds: [],
      mentionUserIds: ["mention-only"],
      parentProjectionUserIds: ["mention-only"],
    }
    const first = await handler.fetch(await deliveryRequest(retryBatch), env as never)
    expect(first.status).toBe(207)
    await expect(first.json()).resolves.toEqual({ failedUserIds: ["mention-only"] })

    const retry = await handler.fetch(await deliveryRequest(retryBatch), env as never)
    expect(retry.status).toBe(200)
    expect(mentionOnlyBodies).toHaveLength(2)
    expect(mentionOnlyBodies[1]).toEqual(mentionOnlyBodies[0])
    expect(mentionOnlyBodies[0]?.events).toHaveLength(3)
  })

  it("keeps a mention-only DM scoped as a DM in the current batch", async () => {
    doMock.stubFetch.mockImplementation(successfulReceipt)
    const dmBatch = {
      ...batch,
      messageEvent: {
        ...batch.messageEvent,
        channelId: "dm-1", message: { ...batch.messageEvent.message, channelId: "dm-1" },
        serverId: undefined,
        parentChannelId: undefined,
      },
      contentUserIds: [],
      unreadMentionUserIds: [],
      mentionUserIds: ["mention-only"],
      parentProjection: undefined,
      parentProjectionUserIds: undefined,
    }

    const response = await handler.fetch(await deliveryRequest(dmBatch), env as never)
    expect(response.status).toBe(200)
    const request = doMock.stubFetch.mock.calls[0]?.[0] as Request
    const body = await request.clone().json() as InternalBundleBody
    expect(body.events).toEqual([
      { schemaVersion: BUSINESS_SCHEMA_VERSION,
        type: "community:unread.bump",
        userId: "mention-only",
        channelId: "dm-1",
        isMention: true,
      },
      { schemaVersion: BUSINESS_SCHEMA_VERSION,
        type: "community:mention.create",
        userId: "mention-only",
        messageId: "message-1",
        channelId: "dm-1",
        authorName: "Alice",
      },
    ])
  })

  it("accepts only the operation ID derived from the committed message", async () => {
    doMock.stubFetch.mockImplementation(successfulReceipt)
    const expected = await deriveCommunityDeliveryOperationId(batch.messageId)
    const accepted = await handler.fetch(new Request(
      "http://localhost/broadcast/community/message-delivery",
      {
        method: "POST",
        headers: { [COMMUNITY_DELIVERY_OPERATION_ID_HEADER]: expected },
        body: JSON.stringify(batch),
      },
    ), env as never)
    expect(accepted.status).toBe(200)

    doMock.stubFetch.mockClear()
    const mismatch = await handler.fetch(new Request(
      "http://localhost/broadcast/community/message-delivery",
      {
        method: "POST",
        headers: {
          [COMMUNITY_DELIVERY_OPERATION_ID_HEADER]: await deriveCommunityDeliveryOperationId("other-message"),
        },
        body: JSON.stringify(batch),
      },
    ), env as never)
    expect(mismatch.status).toBe(400)
    expect(doMock.stubFetch).not.toHaveBeenCalled()

    const missing = await handler.fetch(new Request(
      "http://localhost/broadcast/community/message-delivery",
      { method: "POST", body: JSON.stringify(batch) },
    ), env as never)
    expect(missing.status).toBe(400)
    await expect(missing.json()).resolves.toMatchObject({ reason: "operation-id-mismatch" })
  })

  it("rejects a committed message ID that cannot produce an operation ID", async () => {
    const invalidMessageId = "\ud800"
    const response = await handler.fetch(new Request(
      "http://localhost/broadcast/community/message-delivery",
      {
        method: "POST",
        body: JSON.stringify({
          ...batch,
          messageId: invalidMessageId,
          messageEvent: {
            ...batch.messageEvent,
            message: { ...batch.messageEvent.message, id: invalidMessageId },
          },
        }),
      },
    ), env as never)

    expect(response.status).toBe(400)
    await expect(response.json()).resolves.toMatchObject({ reason: "invalid-message-id" })
    expect(doMock.stubFetch).not.toHaveBeenCalled()
  })

  it.each([
    ["throws", () => Promise.reject(new Error("DO unavailable"))],
    ["returns invalid JSON", () => Promise.resolve(new Response("not-json"))],
    ["returns an invalid receipt", () => Promise.resolve(Response.json({ accepted: -1 }))],
  ])("returns only the failed target when one user DO %s", async (_label, failedResponse) => {
    doMock.stubFetch.mockImplementation(async (request: Request) => {
      const userId = decodeURIComponent(request.headers.get(INTERNAL_USER_TARGET_HEADER)!)
      if (userId === "overlap") return failedResponse()
      return successfulReceipt(request)
    })

    const response = await handler.fetch(await deliveryRequest(), env as never)

    expect(response.status).toBe(207)
    await expect(response.json()).resolves.toEqual({ failedUserIds: ["overlap"] })
    expect(doMock.stubFetch).toHaveBeenCalledTimes(4)
  })

  it("classifies a complete receipt with frameCount=2 as invalid and returns the target in 207", async () => {
    const frameCount = 2
    doMock.stubFetch.mockImplementation(async (request: Request) => {
      const userId = decodeURIComponent(request.headers.get(INTERNAL_USER_TARGET_HEADER)!)
      if (userId !== "overlap") return successfulReceipt(request)
      const body = await request.clone().json() as InternalBundleBody
      return Response.json(createCommunityDeliveryReceipt({
        status: "complete",
        operationId: body.operationId,
        operationDigest: body.operationDigest,
        eventCount: body.events.length,
        results: [{
          socketIndex: 0,
          outcome: "enqueued",
          frameCount,
          persistedNextFrameIndex: frameCount,
          ambiguousClosed: false,
        }],
      }))
    })

    const response = await handler.fetch(await deliveryRequest(), env as never)
    expect(response.status).toBe(207)
    await expect(response.json()).resolves.toEqual({ failedUserIds: ["overlap"] })
  })

  it("delivers the maximum 400 distinct targets exactly once and rejects 401 targets", async () => {
    const userIds = Array.from({ length: 400 }, (_, index) => `user-${index}`)
    doMock.stubFetch.mockImplementation(successfulReceipt)
    const response = await handler.fetch(await deliveryRequest({
      ...batch,
      contentUserIds: userIds,
      unreadPlainUserIds: [],
      unreadMentionUserIds: [],
      mentionUserIds: [],
      parentProjection: undefined,
      parentProjectionUserIds: undefined,
    }), env as never)

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({ failedUserIds: [] })
    expect(doMock.stubFetch).toHaveBeenCalledTimes(400)

    doMock.stubFetch.mockClear()
    const oversizedResponse = await handler.fetch(await deliveryRequest({
      ...batch,
      contentUserIds: userIds,
      unreadPlainUserIds: [],
      unreadMentionUserIds: [],
      mentionUserIds: ["user-400"],
      parentProjection: undefined,
      parentProjectionUserIds: undefined,
    }), env as never)
    expect(oversizedResponse.status).toBe(400)
    await expect(oversizedResponse.json()).resolves.toMatchObject({ reason: "too-many-targets" })
    expect(doMock.stubFetch).not.toHaveBeenCalled()
  })

  it("emits CHANNEL_MEMBERSHIP_CHANGE with serverId null for group_dm side threads enrolling participants", async () => {
    const delivered = new Map<string, InternalBundleBody>()
    doMock.stubFetch.mockImplementation(async (request: Request) => {
      const userId = decodeURIComponent(request.headers.get(INTERNAL_USER_TARGET_HEADER)!)
      delivered.set(userId, await request.clone().json() as InternalBundleBody)
      return successfulReceipt(request)
    })

    const { serverId: _omitted, ...groupThreadEvent } = batch.messageEvent
    const response = await handler.fetch(await deliveryRequest({
      ...batch,
      messageEvent: {
        ...groupThreadEvent,
        channelId: "gdm-thread-1",
        parentChannelId: "gdm-1",
        message: {
          ...groupThreadEvent.message,
          channelId: "gdm-thread-1",
        },
      },
      contentUserIds: ["author", "peer-1"],
      unreadPlainUserIds: ["peer-1"],
      unreadMentionUserIds: [],
      mentionUserIds: [],
      joinedParticipantUserIds: ["peer-1"],
      rosterRefreshUserId: "peer-1",
      parentProjection: undefined,
      parentProjectionUserIds: undefined,
    }), env as never)

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({ failedUserIds: [] })
    const peerEvents = delivered.get("peer-1")?.events ?? []
    expect(peerEvents).toContainEqual(expect.objectContaining({
      type: WS_EVENTS.CHANNEL_MEMBERSHIP_CHANGE,
      channelId: "gdm-thread-1",
      serverId: null,
      userId: "peer-1",
      relation: "notify",
      present: true,
    }))
  })

  it.each([
    ["invalid JSON", "{"],
    ["extra key", JSON.stringify({ ...batch, extra: true })],
    ["obsolete memberAdded field", JSON.stringify({ ...batch, memberAdded: { userId: "author", serverId: "server-1", channelId: "thread-1" } })],
  ])("rejects %s before DO access", async (_label, body) => {
    const response = await handler.fetch(new Request(
      "http://localhost/broadcast/community/message-delivery",
      { method: "POST", body },
    ), env as never)
    expect(response.status).toBe(400)
    expect(doMock.stubFetch).not.toHaveBeenCalled()
  })

  it("matches direct prepareCommunityDeliveryEvents bytes and digests across hoisted shared events", async () => {
    const rawBodies = new Map<string, string>()
    doMock.stubFetch.mockImplementation(async (request: Request) => {
      const target = decodeURIComponent(request.headers.get(INTERNAL_USER_TARGET_HEADER)!)
      rawBodies.set(target, await request.clone().text())
      return successfulReceipt(request)
    })

    const fullBatch: MessageDeliveryBatch = {
      ...batch,
      contentUserIds: ["author", "overlap", "plain-reader"],
      unreadPlainUserIds: ["plain-reader"],
      unreadMentionUserIds: ["overlap"],
      mentionUserIds: ["overlap", "mention-only"],
      joinedParticipantUserIds: ["author", "overlap"],
      rosterRefreshUserId: "author",
      parentProjectionUserIds: ["overlap", "parent-only"],
    }

    const response = await handler.fetch(await deliveryRequest(fullBatch), env as never)
    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({ failedUserIds: [] })

    const operationId = await deriveCommunityDeliveryOperationId(fullBatch.messageId)
    const expectedByUser: Record<string, CommunityWsEvent[]> = {
      author: [
        fullBatch.messageEvent,
        {
          type: WS_EVENTS.CHANNEL_MEMBERSHIP_CHANGE,
          channelId: "thread-1",
          serverId: "server-1",
          userId: "author",
          relation: "notify",
          present: true,
        },
      ],
      overlap: [
        fullBatch.messageEvent,
        {
          type: WS_EVENTS.UNREAD_BUMP,
          userId: "overlap",
          channelId: "thread-1",
          serverId: "server-1",
          railChannelId: "forum-1",
          isMention: true,
        },
        {
          type: WS_EVENTS.MENTION_CREATE,
          userId: "overlap",
          messageId: "message-1",
          channelId: "thread-1",
          authorName: "Alice",
        },
        {
          type: WS_EVENTS.CHANNEL_MEMBERSHIP_CHANGE,
          channelId: "thread-1",
          serverId: "server-1",
          userId: "overlap",
          relation: "notify",
          present: true,
        },
        fullBatch.parentProjection!,
      ],
      "plain-reader": [
        fullBatch.messageEvent,
        {
          type: WS_EVENTS.UNREAD_BUMP,
          userId: "plain-reader",
          channelId: "thread-1",
          serverId: "server-1",
          railChannelId: "forum-1",
          isMention: false,
        },
        {
          type: WS_EVENTS.CHANNEL_MEMBERSHIP_CHANGE,
          channelId: "thread-1",
          serverId: "server-1",
          userId: "author",
          relation: "notify",
          present: true,
        },
      ],
      "mention-only": [
        {
          type: WS_EVENTS.UNREAD_BUMP,
          userId: "mention-only",
          channelId: "thread-1",
          serverId: "server-1",
          railChannelId: "forum-1",
          isMention: true,
        },
        {
          type: WS_EVENTS.MENTION_CREATE,
          userId: "mention-only",
          messageId: "message-1",
          channelId: "thread-1",
          authorName: "Alice",
        },
      ],
      "parent-only": [fullBatch.parentProjection!],
    }

    for (const [userId, expectedEvents] of Object.entries(expectedByUser)) {
      const prepared = await prepareCommunityDeliveryEvents(expectedEvents, BUSINESS_SCHEMA_VERSION)
      if (!prepared.ok) throw new Error(`expected valid fixture for ${userId}`)
      const expectedJson = JSON.stringify({
        operationId,
        operationDigest: prepared.prepared.digest,
        events: prepared.prepared.envelopes,
        communityContract: BUSINESS_SCHEMA_VERSION,
      })
      expect(rawBodies.get(userId)).toBe(expectedJson)
    }
  })

  it("fans out via a sliding worker pool up to 80 concurrent targets without waiting on a slow straggler", async () => {
    const userIds = Array.from({ length: 120 }, (_, index) => `user-${index}`)
    let active = 0
    let maxActive = 0
    const started = new Set<string>()
    let releaseSlow!: () => void
    const slowGate = new Promise<void>((resolve) => {
      releaseSlow = resolve
    })
    let releaseInitial!: () => void
    const initialGate = new Promise<void>((resolve) => {
      releaseInitial = resolve
    })

    doMock.stubFetch.mockImplementation(async (request: Request) => {
      const target = decodeURIComponent(request.headers.get(INTERNAL_USER_TARGET_HEADER)!)
      const index = Number(target.slice("user-".length))
      started.add(target)
      active += 1
      maxActive = Math.max(maxActive, active)
      try {
        if (index === 0) {
          await slowGate
        } else if (index < 80) {
          await initialGate
        }
        return await successfulReceipt(request)
      } finally {
        active -= 1
      }
    })

    const responsePromise = handler.fetch(await deliveryRequest({
      ...batch,
      contentUserIds: userIds,
      unreadPlainUserIds: [],
      unreadMentionUserIds: [],
      mentionUserIds: [],
      parentProjection: undefined,
      parentProjectionUserIds: undefined,
    }), env as never)

    await vi.waitFor(() => expect(started.size).toBe(80))
    expect(maxActive).toBe(80)

    releaseInitial()
    await vi.waitFor(() => expect(started.size).toBe(120))
    expect(maxActive).toBe(80)

    releaseSlow()
    const response = await responsePromise
    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({ failedUserIds: [] })
  })

  it("isolates oversized hoisted messageEvent failures to content targets while mention-only and parent-only succeed", async () => {
    doMock.stubFetch.mockImplementation(successfulReceipt)
    const oversizedBatch: MessageDeliveryBatch = {
      ...batch,
      messageEvent: {
        ...batch.messageEvent,
        message: {
          ...batch.messageEvent.message,
          content: "x".repeat(COMMUNITY_BROWSER_EVENT_MAX_BYTES),
        },
      },
      contentUserIds: ["author", "reader"],
      unreadPlainUserIds: ["reader"],
      unreadMentionUserIds: [],
      mentionUserIds: ["mention-only"],
      parentProjectionUserIds: ["parent-only"],
    }

    const response = await handler.fetch(await deliveryRequest(oversizedBatch), env as never)
    expect(response.status).toBe(207)
    await expect(response.json()).resolves.toEqual({ failedUserIds: ["author", "reader"] })
    expect(doMock.stubFetch).toHaveBeenCalledTimes(2)
  })

  it("emits passive unread.bump events for unreadPassiveUserIds", async () => {
    doMock.stubFetch.mockImplementation(successfulReceipt)
    const passiveBatch: MessageDeliveryBatch = {
      ...batch,
      contentUserIds: ["author", "muted-reader"],
      unreadPlainUserIds: [],
      unreadMentionUserIds: [],
      unreadPassiveUserIds: ["muted-reader"],
      mentionUserIds: [],
      parentProjection: undefined,
      parentProjectionUserIds: undefined,
    }
    const response = await handler.fetch(await deliveryRequest(passiveBatch), env as never)
    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({ failedUserIds: [] })
    const calls = await Promise.all(doMock.stubFetch.mock.calls.map(async ([request]) => {
      const req = request as Request
      return {
        userId: decodeURIComponent(req.headers.get(INTERNAL_USER_TARGET_HEADER)!),
        body: await req.clone().json() as InternalBundleBody,
      }
    }))
    const muted = calls.find((call) => call.userId === "muted-reader")
    expect(muted?.body.events).toEqual([
      expect.objectContaining({ type: "community:message.create" }),
      expect.objectContaining({
        type: "community:unread.bump",
        userId: "muted-reader",
        channelId: batch.messageEvent.channelId,
        isMention: false,
        passive: true,
      }),
    ])
  })

  it("delivers pii_redactions filterId/filterName ONLY to the bot owner and strips them for all non-owners over WS", async () => {
    const delivered = new Map<string, InternalBundleBody>()
    doMock.stubFetch.mockImplementation(async (request: Request) => {
      const target = decodeURIComponent(request.headers.get(INTERNAL_USER_TARGET_HEADER)!)
      delivered.set(target, await request.clone().json() as InternalBundleBody)
      return successfulReceipt(request)
    })

    const piiEmbed = {
      kind: "pii_redactions",
      spans: [
        { start: 6, end: 9, filterId: "custom.proj-x", filterName: "Project X Secret" },
      ],
    }
    const relatedPiiEmbed = {
      kind: "pii_redactions",
      spans: [
        { start: 0, end: 3, filterId: "custom.other-bot", filterName: "Other Owner Secret" },
      ],
    }
    const piiBatch: MessageDeliveryBatch = {
      communityContract: BUSINESS_SCHEMA_VERSION,
      messageId: "m-pii-ws",
      messageEvent: {
        type: "community:message.create",
        channelId: "ch-1",
        serverId: "srv-1",
        profiles: [
          { id: "bot-a", name: "BotA", discriminator: "0001", avatar: null, avatarVersion: 0, kind: "bot", ownerUserId: "owner-a" },
          { id: "bot-b", name: "BotB", discriminator: "0002", avatar: null, avatarVersion: 0, kind: "bot", ownerUserId: "owner-b" },
        ],
        message: {
          id: "m-pii-ws",
          channelId: "ch-1",
          seq: 10,
          authorId: "bot-a",
          authorName: "BotA",
          authorAvatarVersion: 0,
          content: "Value *** redacted",
          type: "chat",
          createdAt: "2026-12-13T04:00:00.000Z",
          replyToId: "m-prev",
          clientNonce: null,
          attachments: [],
          embeds: [piiEmbed],
        },
        relatedMessages: [
          {
            id: "m-prev",
            channelId: "ch-1",
            seq: 9,
            authorId: "bot-b",
            authorName: "BotB",
            authorAvatarVersion: 0,
            content: "*** prev",
            type: "chat",
            createdAt: "2026-12-13T03:59:00.000Z",
            replyToId: null,
            clientNonce: null,
            attachments: [],
            embeds: [relatedPiiEmbed],
          },
        ],
      },
      contentUserIds: ["owner-a", "owner-b", "stranger-1", "stranger-2"],
      unreadPlainUserIds: [],
      unreadMentionUserIds: [],
      mentionUserIds: [],
    }

    const res = await handler.fetch(await deliveryRequest(piiBatch), env as never)
    expect(res.status).toBe(200)

    const getMsgEvent = (uid: string) =>
      delivered.get(uid)!.events.find((e) => e.type === "community:message.create") as {
        message: { embeds?: unknown[] }
        relatedMessages?: Array<{ embeds?: unknown[] }>
      }

    // owner-a sees BotA's filterName/filterId, but NOT BotB's filterName/filterId on relatedMessages.
    expect(getMsgEvent("owner-a").message.embeds).toEqual([piiEmbed])
    expect(getMsgEvent("owner-a").relatedMessages?.[0]?.embeds).toEqual([
      { kind: "pii_redactions", spans: [{ start: 0, end: 3 }] },
    ])
    expect(JSON.stringify(getMsgEvent("owner-a"))).not.toContain("Other Owner Secret")

    // owner-b sees BotB's relatedMessage metadata, but NOT BotA's main message metadata.
    expect(getMsgEvent("owner-b").message.embeds).toEqual([
      { kind: "pii_redactions", spans: [{ start: 6, end: 9 }] },
    ])
    expect(getMsgEvent("owner-b").relatedMessages?.[0]?.embeds).toEqual([relatedPiiEmbed])
    expect(JSON.stringify(getMsgEvent("owner-b"))).not.toContain("Project X Secret")

    // Non-owners never receive ANY filterId/filterName.
    for (const stranger of ["stranger-1", "stranger-2"]) {
      const ev = getMsgEvent(stranger)
      expect(ev.message.embeds).toEqual([{ kind: "pii_redactions", spans: [{ start: 6, end: 9 }] }])
      expect(ev.relatedMessages?.[0]?.embeds).toEqual([{ kind: "pii_redactions", spans: [{ start: 0, end: 3 }] }])
      const serialized = JSON.stringify(ev)
      expect(serialized).not.toContain("Project X Secret")
      expect(serialized).not.toContain("Other Owner Secret")
      expect(serialized).not.toContain("custom.proj-x")
    }

    // Fail-closed: when ownerUserId is missing on profile, NOBODY gets filter metadata.
    delivered.clear()
    const missingOwnerBatch: MessageDeliveryBatch = {
      ...piiBatch,
      messageId: "m-pii-ws-no-owner",
      messageEvent: {
        ...piiBatch.messageEvent,
        profiles: [
          { id: "bot-a", name: "BotA", discriminator: "0001", avatar: null, avatarVersion: 0, kind: "bot", ownerUserId: null },
          { id: "bot-b", name: "BotB", discriminator: "0002", avatar: null, avatarVersion: 0 },
        ],
        message: { ...piiBatch.messageEvent.message, id: "m-pii-ws-no-owner" },
      },
      contentUserIds: ["owner-a", "stranger-1"],
    }
    const failClosedRes = await handler.fetch(await deliveryRequest(missingOwnerBatch), env as never)
    expect(failClosedRes.status).toBe(200)
    for (const uid of ["owner-a", "stranger-1"]) {
      const serialized = JSON.stringify(getMsgEvent(uid))
      expect(serialized).not.toContain("Project X Secret")
      expect(serialized).not.toContain("Other Owner Secret")
    }
  })

  it("delivers attachment piiFilters/piiBotId ONLY to the original uploader owner over WS, including forwarded messages", async () => {
    const delivered = new Map<string, InternalBundleBody>()
    doMock.stubFetch.mockImplementation(async (request: Request) => {
      const target = decodeURIComponent(request.headers.get(INTERNAL_USER_TARGET_HEADER)!)
      delivered.set(target, await request.clone().json() as InternalBundleBody)
      return successfulReceipt(request)
    })

    const filteredAttachment = {
      id: "att-secret-1",
      name: "report.md",
      url: "/api/community/channels/ch-1/attachments/att-secret-1",
      thumbnailUrl: null,
      contentType: "text/markdown",
      sizeBytes: 256,
      width: null,
      height: null,
      piiFiltered: true as const,
      piiFilters: [{ filterId: "custom.proj-x", filterName: "Project X Secret" }],
      piiBotId: "bot-hidden-origin",
    }

    // Forwarded message authored by human "forwarder-1" whose profiles list does NOT include bot-hidden-origin!
    const forwardedAttachmentBatch: MessageDeliveryBatch = {
      communityContract: BUSINESS_SCHEMA_VERSION,
      messageId: "m-fwd-att-pii",
      messageEvent: {
        type: "community:message.create",
        channelId: "ch-1",
        serverId: "srv-1",
        profiles: [
          { id: "forwarder-1", name: "Forwarder", discriminator: "0001", avatar: null, avatarVersion: 0 },
        ],
        message: {
          id: "m-fwd-att-pii",
          channelId: "ch-1",
          seq: 11,
          authorId: "forwarder-1",
          authorName: "Forwarder",
          authorAvatarVersion: 0,
          content: "",
          type: "chat",
          createdAt: "2026-12-13T04:01:00.000Z",
          replyToId: null,
          clientNonce: null,
          attachments: [filteredAttachment],
        },
      },
      contentUserIds: ["owner-a", "forwarder-1", "stranger-1"],
      unreadPlainUserIds: [],
      unreadMentionUserIds: [],
      mentionUserIds: [],
      attachmentPiiOwnerById: { "att-secret-1": "owner-a" },
    }

    const res = await handler.fetch(await deliveryRequest(forwardedAttachmentBatch), env as never)
    expect(res.status).toBe(200)

    const getMsg = (uid: string) =>
      delivered.get(uid)!.events.find((e) => e.type === "community:message.create") as unknown as {
        message: { attachments: Array<Record<string, unknown>> }
      }

    // Original bot owner receives full filter metadata + piiBotId even on a forwarded message!
    expect(getMsg("owner-a").message.attachments).toEqual([filteredAttachment])

    // Forwarder and stranger keep piiFiltered: true for the generic muted badge, with zero filter names / IDs / botId!
    for (const nonOwner of ["forwarder-1", "stranger-1"]) {
      const ev = getMsg(nonOwner)
      expect(ev.message.attachments).toEqual([
        {
          id: "att-secret-1",
          name: "report.md",
          url: "/api/community/channels/ch-1/attachments/att-secret-1",
          thumbnailUrl: null,
          contentType: "text/markdown",
          sizeBytes: 256,
          width: null,
          height: null,
          piiFiltered: true,
        },
      ])
      const raw = JSON.stringify(ev)
      expect(raw).not.toContain("Project X Secret")
      expect(raw).not.toContain("custom.proj-x")
      expect(raw).not.toContain("bot-hidden-origin")
    }

    // Bot B (owned by owner-b) reuses Bot A (owned by owner-a)'s filtered attachment:
    // owner-b MUST NOT see owner-a's filter names even though owner-b owns the message author!
    delivered.clear()
    const crossBotReuseBatch: MessageDeliveryBatch = {
      communityContract: BUSINESS_SCHEMA_VERSION,
      messageId: "m-cross-bot-att-pii",
      messageEvent: {
        type: "community:message.create",
        channelId: "ch-1",
        serverId: "srv-1",
        profiles: [
          { id: "bot-b", name: "BotB", discriminator: "0002", avatar: null, avatarVersion: 0, kind: "bot", ownerUserId: "owner-b" },
        ],
        message: {
          id: "m-cross-bot-att-pii",
          channelId: "ch-1",
          seq: 12,
          authorId: "bot-b",
          authorName: "BotB",
          authorAvatarVersion: 0,
          content: "Forwarding report",
          type: "chat",
          createdAt: "2026-12-13T04:02:00.000Z",
          replyToId: null,
          clientNonce: null,
          attachments: [filteredAttachment],
        },
      },
      contentUserIds: ["owner-a", "owner-b", "stranger-1"],
      unreadPlainUserIds: [],
      unreadMentionUserIds: [],
      mentionUserIds: [],
      attachmentPiiOwnerById: { "att-secret-1": "owner-a" },
    }
    const crossBotRes = await handler.fetch(await deliveryRequest(crossBotReuseBatch), env as never)
    expect(crossBotRes.status).toBe(200)
    expect(getMsg("owner-a").message.attachments).toEqual([filteredAttachment])
    for (const nonOwner of ["owner-b", "stranger-1"]) {
      expect(getMsg(nonOwner).message.attachments[0]?.piiFiltered).toBe(true)
      expect(JSON.stringify(getMsg(nonOwner))).not.toContain("Project X Secret")
      expect(JSON.stringify(getMsg(nonOwner))).not.toContain("custom.proj-x")
      expect(JSON.stringify(getMsg(nonOwner))).not.toContain("bot-hidden-origin")
    }

    // Fail-closed: if attachmentPiiOwnerById is omitted and bot is not in profiles, NOBODY receives filter metadata.
    delivered.clear()
    const { attachmentPiiOwnerById: _omit, ...missingOwnerBatch } = forwardedAttachmentBatch
    const resFailClosed = await handler.fetch(await deliveryRequest({
      ...missingOwnerBatch,
      messageId: "m-fwd-att-failclosed",
      messageEvent: {
        ...forwardedAttachmentBatch.messageEvent,
        message: { ...forwardedAttachmentBatch.messageEvent.message, id: "m-fwd-att-failclosed" },
      },
      contentUserIds: ["owner-a", "stranger-1"],
    }), env as never)
    expect(resFailClosed.status).toBe(200)
    for (const uid of ["owner-a", "stranger-1"]) {
      expect(JSON.stringify(getMsg(uid))).not.toContain("Project X Secret")
      expect(getMsg(uid).message.attachments[0]?.piiFiltered).toBe(true)
    }
  })
})
