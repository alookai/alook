import { describe, expect, it, vi } from "vitest"
import {
  BUSINESS_SCHEMA_VERSION,
  COMMUNITY_BROWSER_EVENT_MAX_BYTES,
  COMMUNITY_DELIVERY_OPERATION_ID_HEADER,
  MESSAGE_DELIVERY_MAX_EVENTS_PER_USER,
  WS_EVENTS,
  deriveCommunityDeliveryOperationId,
  finalizePreparedCommunityDeliveryEvents,
  parseMessageDeliveryBatch,
  prepareCommunityDeliveryEvent,
  prepareCommunityDeliveryEvents,
  prepareValidatedCommunityDeliveryEvent,
  type CommunityWsEvent,
  type MessageDeliveryBatch,
} from "@alook/shared"
import { INTERNAL_USER_TARGET_HEADER } from "../internal-user-broadcast"
import { createCommunityDeliveryReceipt } from "../community-delivery-receipt"
import { useRouterSuite } from "./test-harness"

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
  return Response.json({
    status: "complete",
    operationId: body.operationId,
    operationDigest: body.operationDigest,
    eventCount: body.events.length,
    matched: 0,
    enqueued: 0,
    failed: 0,
  })
}

const DELIVERY_URL = "http://localhost/broadcast/community/message-delivery"

const targetUserIdOf = (request: Request) =>
  decodeURIComponent(request.headers.get(INTERNAL_USER_TARGET_HEADER)!)

function makeEmptyBatch(overrides: Partial<MessageDeliveryBatch> = {}): MessageDeliveryBatch {
  return {
    ...batch,
    contentUserIds: [],
    unreadPlainUserIds: [],
    unreadMentionUserIds: [],
    mentionUserIds: [],
    parentProjection: undefined,
    parentProjectionUserIds: undefined,
    ...overrides,
  }
}

async function deliveryRequest(value: MessageDeliveryBatch = batch): Promise<Request> {
  return new Request(DELIVERY_URL, {
    method: "POST",
    headers: {
      [COMMUNITY_DELIVERY_OPERATION_ID_HEADER]: await deriveCommunityDeliveryOperationId(value.messageId),
    },
    body: JSON.stringify(value),
  })
}

function captureDeliveredBodies(stubFetch: ReturnType<typeof vi.fn>) {
  const delivered = new Map<string, InternalBundleBody>()
  stubFetch.mockImplementation(async (request: Request) => {
    delivered.set(targetUserIdOf(request), await request.clone().json() as InternalBundleBody)
    return successfulReceipt(request)
  })
  return delivered
}

describe("message delivery route", () => {
  const suite = useRouterSuite()
  const sendBatch = async (value: MessageDeliveryBatch = batch) =>
    suite.handler.fetch(await deliveryRequest(value), suite.env as never)
  const sendRaw = (body: string, headers?: Record<string, string>) =>
    suite.handler.fetch(new Request(DELIVERY_URL, { method: "POST", headers, body }), suite.env as never)

  it("synthesizes rolling-upgrade-compatible delivery receipts with exact results.length === matched", () => {
    const receipt = createCommunityDeliveryReceipt({
      status: "incomplete",
      operationId: "op-1",
      operationDigest: "a".repeat(64),
      eventCount: 2,
      matched: 3,
      enqueued: 2,
      failed: 1,
    })
    expect(receipt.matched).toBe(3)
    expect(receipt.attempted).toBe(3)
    expect(receipt.enqueued).toBe(2)
    expect(receipt.failed).toBe(1)
    expect(receipt.results).toHaveLength(3)
    expect(receipt.results).toEqual([
      { socketIndex: 0, outcome: "enqueued", frameCount: 1, persistedNextFrameIndex: 1, ambiguousClosed: false },
      { socketIndex: 1, outcome: "enqueued", frameCount: 1, persistedNextFrameIndex: 1, ambiguousClosed: false },
      { socketIndex: 2, outcome: "failed", frameCount: 1, persistedNextFrameIndex: 0, ambiguousClosed: false },
    ])

    const explicit = createCommunityDeliveryReceipt({
      status: "complete",
      operationId: "op-2",
      operationDigest: "b".repeat(64),
      eventCount: 1,
      results: [
        { socketIndex: 0, outcome: "alreadyEnqueued", frameCount: 1, persistedNextFrameIndex: 1, ambiguousClosed: false },
      ],
    })
    expect(explicit.matched).toBe(1)
    expect(explicit.alreadyEnqueued).toBe(1)
    expect(explicit.attempted).toBe(0)
    expect(explicit.results).toHaveLength(1)
  })

  it("delivers every actual joined participant and one bounded roster refresh to each other reader", async () => {
    const inputs = captureDeliveredBodies(suite.doMock.stubFetch)
    const input: MessageDeliveryBatch = {
      ...batch,
      contentUserIds: ["author", "overlap", "joined-reply", "reader"],
      joinedParticipantUserIds: ["author", "overlap", "joined-reply"],
      rosterRefreshUserId: "author",
    }
    expect((await sendBatch(input)).status).toBe(200)
    for (const id of input.contentUserIds) {
      const changes = inputs.get(id)!.events.filter((event) => event.type === "community:channel.membership.change")
      expect(changes).toEqual([{
        schemaVersion: BUSINESS_SCHEMA_VERSION,
        type: "community:channel.membership.change",
        channelId: "thread-1",
        serverId: "server-1",
        userId: id === "reader" ? "author" : id,
        relation: "notify",
        present: true,
      }])
      expect(inputs.get(id)!.events.length).toBeLessThanOrEqual(MESSAGE_DELIVERY_MAX_EVENTS_PER_USER)
    }
  })

  it("settles mixed delivered and revoked targets while retaining temporary failures for retry", async () => {
    const inputs = new Map<string, InternalBundleBody[]>()
    let failTransient = true
    suite.doMock.stubFetch.mockImplementation(async (request: Request) => {
      const target = targetUserIdOf(request)
      const body = await request.clone().json() as InternalBundleBody
      inputs.set(target, [...(inputs.get(target) ?? []), body])
      if (target === "revoked") return Response.json({
        status: "cancelled",
        reason: "access-revoked",
        targetUserId: target,
        operationId: body.operationId,
        operationDigest: body.operationDigest,
        eventCount: body.events.length,
      })
      if (target === "transient" && failTransient) return Response.json({ error: "D1 unavailable" }, { status: 503 })
      return successfulReceipt(request)
    })
    const mixed = makeEmptyBatch({
      contentUserIds: ["success", "revoked", "transient"],
      unreadPlainUserIds: ["success", "revoked", "transient"],
    })
    const first = await sendBatch(mixed)
    expect(first.status).toBe(207)
    expect(await first.json()).toEqual({ failedUserIds: ["transient"] })
    failTransient = false
    const second = await sendBatch({ ...mixed, contentUserIds: ["transient"], unreadPlainUserIds: ["transient"] })
    expect(await second.json()).toEqual({ failedUserIds: [] })
    expect(inputs.get("success")).toHaveLength(1)
    expect(inputs.get("revoked")).toHaveLength(1)
    expect(inputs.get("transient")).toHaveLength(2)
    expect(inputs.get("transient")![0]).toEqual(inputs.get("transient")![1])
  })

  it("keeps message and unread events in one ordered bundle per desktop user", async () => {
    const byUser = captureDeliveredBodies(suite.doMock.stubFetch)

    const response = await sendBatch()

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({ failedUserIds: [] })
    expect(suite.doMock.stubFetch).toHaveBeenCalledTimes(4)
    const calls = [...byUser.entries()].map(([userId, body]) => ({ userId, body }))
    const opId = await deriveCommunityDeliveryOperationId("message-1")
    expect(calls).toContainEqual({
      userId: "overlap",
      body: expect.objectContaining({
        operationId: opId,
        operationDigest: expect.stringMatching(/^[0-9a-f]{64}$/),
        events: expect.arrayContaining([]),
      }),
    })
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
    expect(byUser.get("mention-only")?.events[1]).toEqual({
      schemaVersion: BUSINESS_SCHEMA_VERSION,
      type: "community:mention.create",
      userId: "mention-only",
      messageId: "message-1",
      channelId: "thread-1",
      authorName: "Alice",
    })
    expect(byUser.get("overlap")?.events.filter((event) => event.type === "community:unread.bump")).toHaveLength(1)
    expect(byUser.get("parent-only")?.events.map((event) => event.type)).toEqual(["community:channel.child_update"])
    expect(new Set(calls.map((call) => call.body.operationId))).toEqual(new Set([opId]))
    expect(calls.every((call) => call.body.events.length <= MESSAGE_DELIVERY_MAX_EVENTS_PER_USER)).toBe(true)
    expect(byUser.get("author")?.operationDigest).not.toBe(byUser.get("overlap")?.operationDigest)
  })

  it("delivers passive unread.bump events for muted/mention-only server threads and DMs", async () => {
    const inputs = captureDeliveredBodies(suite.doMock.stubFetch)

    const serverBatch = makeEmptyBatch({
      contentUserIds: ["passive-server"],
      unreadPassiveUserIds: ["passive-server"],
    })
    expect((await sendBatch(serverBatch)).status).toBe(200)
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

    const dmBatch = makeEmptyBatch({
      messageId: "message-dm-1",
      messageEvent: {
        ...messageEvent,
        channelId: "dm-1",
        serverId: undefined,
        parentChannelId: undefined,
        message: { ...messageEvent.message, id: "message-dm-1", channelId: "dm-1" },
      },
      contentUserIds: ["passive-dm"],
      unreadPassiveUserIds: ["passive-dm"],
    })
    expect((await sendBatch(dmBatch)).status).toBe(200)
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
    suite.doMock.stubFetch.mockImplementation(async (request: Request) => {
      if (targetUserIdOf(request) === "overlap") return new Response("bad", { status: 502 })
      return successfulReceipt(request)
    })

    const response = await sendBatch()

    expect(response.status).toBe(207)
    await expect(response.json()).resolves.toEqual({ failedUserIds: ["overlap"] })
    expect(suite.doMock.stubFetch).toHaveBeenCalledTimes(4)
  })

  it("keeps the operation ID and per-user digest stable after an accepted enqueue response is lost", async () => {
    const mentionOnlyBodies: InternalBundleBody[] = []
    let mentionOnlyAttempts = 0
    suite.doMock.stubFetch.mockImplementation(async (request: Request) => {
      if (targetUserIdOf(request) !== "mention-only") return successfulReceipt(request)
      mentionOnlyBodies.push(await request.clone().json() as InternalBundleBody)
      mentionOnlyAttempts += 1
      return mentionOnlyAttempts === 1 ? new Response("") : successfulReceipt(request)
    })

    const retryBatch = {
      ...batch,
      contentUserIds: [],
      unreadMentionUserIds: [],
      mentionUserIds: ["mention-only"],
      parentProjectionUserIds: ["mention-only"],
    }
    const first = await sendBatch(retryBatch)
    expect(first.status).toBe(207)
    await expect(first.json()).resolves.toEqual({ failedUserIds: ["mention-only"] })

    const retry = await sendBatch(retryBatch)
    expect(retry.status).toBe(200)
    expect(mentionOnlyBodies).toHaveLength(2)
    expect(mentionOnlyBodies[1]).toEqual(mentionOnlyBodies[0])
    expect(mentionOnlyBodies[0]?.events).toHaveLength(3)
  })

  it("keeps a mention-only DM scoped as a DM in the current batch", async () => {
    const delivered = captureDeliveredBodies(suite.doMock.stubFetch)
    const dmBatch = makeEmptyBatch({
      messageEvent: {
        ...batch.messageEvent,
        channelId: "dm-1",
        message: { ...batch.messageEvent.message, channelId: "dm-1" },
        serverId: undefined,
        parentChannelId: undefined,
      },
      mentionUserIds: ["mention-only"],
    })

    expect((await sendBatch(dmBatch)).status).toBe(200)
    expect(delivered.get("mention-only")?.events).toEqual([
      {
        schemaVersion: BUSINESS_SCHEMA_VERSION,
        type: "community:unread.bump",
        userId: "mention-only",
        channelId: "dm-1",
        isMention: true,
      },
      {
        schemaVersion: BUSINESS_SCHEMA_VERSION,
        type: "community:mention.create",
        userId: "mention-only",
        messageId: "message-1",
        channelId: "dm-1",
        authorName: "Alice",
      },
    ])
  })

  it("accepts only the operation ID derived from the committed message", async () => {
    suite.doMock.stubFetch.mockImplementation(successfulReceipt)
    const expected = await deriveCommunityDeliveryOperationId(batch.messageId)
    const okRes = await sendRaw(JSON.stringify(batch), {
      [COMMUNITY_DELIVERY_OPERATION_ID_HEADER]: expected,
    })
    expect(okRes.status).toBe(200)

    suite.doMock.stubFetch.mockClear()
    const wrongId = await deriveCommunityDeliveryOperationId("other-message")
    const mismatch = await sendRaw(JSON.stringify(batch), { [COMMUNITY_DELIVERY_OPERATION_ID_HEADER]: wrongId })
    expect(mismatch.status).toBe(400)
    expect(suite.doMock.stubFetch).not.toHaveBeenCalled()

    const missing = await sendRaw(JSON.stringify(batch))
    expect(missing.status).toBe(400)
    await expect(missing.json()).resolves.toMatchObject({ reason: "operation-id-mismatch" })
  })

  it("rejects a committed message ID that cannot produce an operation ID", async () => {
    const invalidMessageId = "\ud800"
    const response = await sendRaw(JSON.stringify({
      ...batch,
      messageId: invalidMessageId,
      messageEvent: {
        ...batch.messageEvent,
        message: { ...batch.messageEvent.message, id: invalidMessageId },
      },
    }))

    expect(response.status).toBe(400)
    await expect(response.json()).resolves.toMatchObject({ reason: "invalid-message-id" })
    expect(suite.doMock.stubFetch).not.toHaveBeenCalled()
  })

  it.each([
    ["throws", () => Promise.reject(new Error("DO unavailable"))],
    ["returns invalid JSON", () => Promise.resolve(new Response("not-json"))],
    ["returns an invalid receipt", () => Promise.resolve(Response.json({ accepted: -1 }))],
  ])("returns only the failed target when one user DO %s", async (_label, failedResponse) => {
    suite.doMock.stubFetch.mockImplementation(async (request: Request) => {
      if (targetUserIdOf(request) === "overlap") return failedResponse()
      return successfulReceipt(request)
    })

    const response = await sendBatch()

    expect(response.status).toBe(207)
    await expect(response.json()).resolves.toEqual({ failedUserIds: ["overlap"] })
    expect(suite.doMock.stubFetch).toHaveBeenCalledTimes(4)
  })

  it("classifies a delivery response with failed > 0 as invalid and returns the target in 207", async () => {
    suite.doMock.stubFetch.mockImplementation(async (request: Request) => {
      if (targetUserIdOf(request) !== "overlap") return successfulReceipt(request)
      const body = await request.clone().json() as InternalBundleBody
      return Response.json({
        status: "complete",
        operationId: body.operationId,
        operationDigest: body.operationDigest,
        eventCount: body.events.length,
        matched: 1,
        enqueued: 0,
        failed: 1,
      })
    })

    const response = await sendBatch()
    expect(response.status).toBe(207)
    await expect(response.json()).resolves.toEqual({ failedUserIds: ["overlap"] })
  })

  it("delivers the maximum 400 distinct targets exactly once and rejects 401 targets", async () => {
    const userIds = Array.from({ length: 400 }, (_, index) => `user-${index}`)
    suite.doMock.stubFetch.mockImplementation(successfulReceipt)
    const response = await sendBatch(makeEmptyBatch({ contentUserIds: userIds }))

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({ failedUserIds: [] })
    expect(suite.doMock.stubFetch).toHaveBeenCalledTimes(400)

    suite.doMock.stubFetch.mockClear()
    const oversizedResponse = await sendBatch(makeEmptyBatch({ contentUserIds: userIds, mentionUserIds: ["user-400"] }))
    expect(oversizedResponse.status).toBe(400)
    await expect(oversizedResponse.json()).resolves.toMatchObject({ reason: "too-many-targets" })
    expect(suite.doMock.stubFetch).not.toHaveBeenCalled()
  })

  it("emits CHANNEL_MEMBERSHIP_CHANGE with serverId null for group_dm side threads enrolling participants", async () => {
    const delivered = captureDeliveredBodies(suite.doMock.stubFetch)
    const { serverId: _omitted, ...groupThreadEvent } = batch.messageEvent
    const response = await sendBatch(makeEmptyBatch({
      messageEvent: {
        ...groupThreadEvent,
        channelId: "gdm-thread-1",
        parentChannelId: "gdm-1",
        message: { ...groupThreadEvent.message, channelId: "gdm-thread-1" },
      },
      contentUserIds: ["author", "peer-1"],
      unreadPlainUserIds: ["peer-1"],
      joinedParticipantUserIds: ["peer-1"],
      rosterRefreshUserId: "peer-1",
    }))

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

  it("returns 503 with reason invalid-contract during API/WS-DO rolling contract skew before DO access", async () => {
    const opId = await deriveCommunityDeliveryOperationId(batch.messageId)
    for (const skewedVersion of [BUSINESS_SCHEMA_VERSION + 1, BUSINESS_SCHEMA_VERSION - 1]) {
      const response = await sendRaw(
        JSON.stringify({ ...batch, communityContract: skewedVersion }),
        { [COMMUNITY_DELIVERY_OPERATION_ID_HEADER]: opId },
      )
      expect(response.status).toBe(503)
      await expect(response.json()).resolves.toMatchObject({ reason: "invalid-contract" })
      expect(suite.doMock.stubFetch).not.toHaveBeenCalled()
    }
  })

  it.each([
    ["invalid JSON", "{"],
    ["extra key", JSON.stringify({ ...batch, extra: true })],
    [
      "obsolete memberAdded field",
      JSON.stringify({ ...batch, memberAdded: { userId: "author", serverId: "server-1", channelId: "thread-1" } }),
    ],
  ])("rejects %s before DO access", async (_label, body) => {
    const response = await sendRaw(body)
    expect(response.status).toBe(400)
    expect(suite.doMock.stubFetch).not.toHaveBeenCalled()
  })

  it("matches direct prepareCommunityDeliveryEvents bytes and digests across hoisted shared events", async () => {
    const rawBodies = new Map<string, string>()
    suite.doMock.stubFetch.mockImplementation(async (request: Request) => {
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

    const response = await suite.handler.fetch(await deliveryRequest(fullBatch), suite.env as never)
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

    suite.doMock.stubFetch.mockImplementation(async (request: Request) => {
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

    const responsePromise = suite.handler.fetch(await deliveryRequest({
      ...batch,
      contentUserIds: userIds,
      unreadPlainUserIds: [],
      unreadMentionUserIds: [],
      mentionUserIds: [],
      parentProjection: undefined,
      parentProjectionUserIds: undefined,
    }), suite.env as never)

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
    suite.doMock.stubFetch.mockImplementation(successfulReceipt)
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

    const response = await suite.handler.fetch(await deliveryRequest(oversizedBatch), suite.env as never)
    expect(response.status).toBe(207)
    await expect(response.json()).resolves.toEqual({ failedUserIds: ["author", "reader"] })
    expect(suite.doMock.stubFetch).toHaveBeenCalledTimes(2)
  })

  it("emits passive unread.bump events for unreadPassiveUserIds", async () => {
    const delivered = captureDeliveredBodies(suite.doMock.stubFetch)
    const passiveBatch = makeEmptyBatch({
      contentUserIds: ["author", "muted-reader"],
      unreadPassiveUserIds: ["muted-reader"],
    })
    const response = await sendBatch(passiveBatch)
    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({ failedUserIds: [] })
    expect(delivered.get("muted-reader")?.events).toEqual([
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

  it("delivers clientNonce only to authorId and strips it for all other contentUserIds", async () => {
    const delivered = captureDeliveredBodies(suite.doMock.stubFetch)
    const nonceBatch = makeEmptyBatch({
      messageEvent: {
        ...messageEvent,
        profiles: [
          ...messageEvent.profiles,
          { id: "peer-1", name: "Bob", discriminator: "0002", avatar: null, avatarVersion: 0 },
        ],
        message: { ...messageEvent.message, replyToId: "message-0", clientNonce: "author-secret-nonce-123" },
        relatedMessages: [
          {
            ...messageEvent.message,
            id: "message-0",
            authorId: "peer-1",
            authorName: "Bob",
            seq: 3,
            clientNonce: "peer-related-nonce-456",
          },
        ],
      },
      contentUserIds: ["author", "peer-1", "peer-2"],
    })

    const response = await sendBatch(nonceBatch)
    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({ failedUserIds: [] })

    type MsgEvt = {
      message: { clientNonce: string | null }
      relatedMessages?: Array<{ clientNonce: string | null }>
    }
    const msgOf = (userId: string) => delivered.get(userId)?.events[0] as unknown as MsgEvt
    expect(msgOf("author").message.clientNonce).toBe("author-secret-nonce-123")
    expect(msgOf("author").relatedMessages?.[0]?.clientNonce).toBeNull()
    expect(msgOf("peer-1").message.clientNonce).toBeNull()
    expect(msgOf("peer-1").relatedMessages?.[0]?.clientNonce).toBeNull()
    expect(msgOf("peer-2").message.clientNonce).toBeNull()
    expect(msgOf("peer-2").relatedMessages?.[0]?.clientNonce).toBeNull()
    expect(delivered.get("peer-1")?.operationDigest).toBe(delivered.get("peer-2")?.operationDigest)
    expect(delivered.get("author")?.operationDigest).not.toBe(delivered.get("peer-1")?.operationDigest)

    // When authorId is not in contentUserIds (e.g. bot author), every recipient receives clientNonce: null
    delivered.clear()
    expect((await sendBatch({ ...nonceBatch, contentUserIds: ["peer-1", "peer-2"] })).status).toBe(200)
    expect(msgOf("peer-1").message.clientNonce).toBeNull()
    expect(msgOf("peer-2").message.clientNonce).toBeNull()

    // Even when message.clientNonce is null, relatedMessages[*].clientNonce is scrubbed for all recipients
    delivered.clear()
    const relatedOnlyNonceBatch: MessageDeliveryBatch = {
      ...nonceBatch,
      messageEvent: {
        ...nonceBatch.messageEvent,
        message: { ...nonceBatch.messageEvent.message, clientNonce: null },
      },
    }
    expect((await sendBatch(relatedOnlyNonceBatch)).status).toBe(200)
    expect(msgOf("author").relatedMessages?.[0]?.clientNonce).toBeNull()
    expect(msgOf("peer-1").relatedMessages?.[0]?.clientNonce).toBeNull()
  })

  it("locks byte-for-byte digest and body parity across all 5 delivery event types", async () => {
    const parsedBatch = parseMessageDeliveryBatch(batch)
    expect(parsedBatch.ok).toBe(true)
    if (!parsedBatch.ok) throw new Error("expected batch parse to succeed")
    const canonicalMessage = parsedBatch.batch.messageEvent
    const redactedMessage: CommunityWsEvent = {
      ...canonicalMessage,
      message: { ...canonicalMessage.message, clientNonce: null },
    }
    const events: CommunityWsEvent[] = [
      canonicalMessage,
      {
        type: WS_EVENTS.UNREAD_BUMP,
        userId: "overlap",
        channelId: "thread-1",
        serverId: "server-1",
        railChannelId: "forum-1",
        isMention: true,
        passive: true,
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
      parsedBatch.batch.parentProjection!,
    ]
    const assertParity = async (batchEvents: readonly CommunityWsEvent[]) => {
      const validatedItems = batchEvents.map((event) => {
        const prepared = prepareValidatedCommunityDeliveryEvent(event, BUSINESS_SCHEMA_VERSION)
        expect(prepared.ok).toBe(true)
        if (!prepared.ok) throw new Error("expected validated prepare to succeed")
        return prepared.prepared
      })
      const parsedItems = batchEvents.map((event) => {
        const prepared = prepareCommunityDeliveryEvent(event, BUSINESS_SCHEMA_VERSION)
        expect(prepared.ok).toBe(true)
        if (!prepared.ok) throw new Error("expected parsed prepare to succeed")
        return prepared.prepared
      })
      for (let i = 0; i < batchEvents.length; i += 1) {
        expect(validatedItems[i]!.body).toBe(parsedItems[i]!.body)
      }
      const validatedFinal = await finalizePreparedCommunityDeliveryEvents(
        validatedItems,
        BUSINESS_SCHEMA_VERSION,
      )
      const parsedFinal = await finalizePreparedCommunityDeliveryEvents(
        parsedItems,
        BUSINESS_SCHEMA_VERSION,
      )
      expect(validatedFinal.ok).toBe(true)
      expect(parsedFinal.ok).toBe(true)
      if (validatedFinal.ok && parsedFinal.ok) {
        expect(validatedFinal.prepared.digest).toBe(parsedFinal.prepared.digest)
        expect(validatedFinal.prepared.bodies).toEqual(parsedFinal.prepared.bodies)
      }
    }
    await assertParity(events)
    await assertParity([redactedMessage])
  })

  it(
    "signs internal bundle trust headers when ALOOK_INTERNAL_TOKEN is set and computes midstate digests",
    async () => {
    const internalSecret = "router-internal-secret-for-test"
    ;(suite.env as { ALOOK_INTERNAL_TOKEN?: string }).ALOOK_INTERNAL_TOKEN = internalSecret
    const seenTrustHeaders = new Map<string, string | null>()
    suite.doMock.stubFetch.mockImplementation(async (request: Request) => {
      const uid = targetUserIdOf(request)
      seenTrustHeaders.set(uid, request.headers.get("x-alook-internal-bundle-trust"))
      return successfulReceipt(request)
    })
    const req = await deliveryRequest({
      ...batch,
      contentUserIds: ["author", "overlap", "user-3"],
      unreadPlainUserIds: ["user-3"],
      unreadMentionUserIds: ["overlap"],
      mentionUserIds: ["overlap"],
      parentProjectionUserIds: ["overlap"],
    })
    req.headers.set("Authorization", `Bearer ${internalSecret}`)
    const res = await suite.handler.fetch(req, suite.env as never)
    expect(res.status).toBe(200)
    expect(seenTrustHeaders.size).toBe(3)
    for (const [, hdr] of seenTrustHeaders) {
      expect(hdr).toBeTruthy()
      expect(hdr!.split(".")).toHaveLength(5)
    }
    delete (suite.env as { ALOOK_INTERNAL_TOKEN?: string }).ALOOK_INTERNAL_TOKEN
  })

})
