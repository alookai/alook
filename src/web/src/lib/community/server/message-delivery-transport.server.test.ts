import { messageResourceFixture } from "@/test/community-resource-fixtures"
import { BUSINESS_SCHEMA_VERSION } from "@alook/shared"
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest"
import {
  COMMUNITY_DELIVERY_OPERATION_ID_HEADER,
  MESSAGE_DELIVERY_BODY_MAX_BYTES,
  deriveCommunityDeliveryOperationId,
  type MessageDeliveryBatch,
} from "@alook/shared"

const {
  bindingFetch,
  logInfo,
  logError,
} = vi.hoisted(() => ({
  bindingFetch: vi.fn<(...args: unknown[]) => Promise<Response>>(),
  logInfo: vi.fn(),
  logError: vi.fn(),
}))

vi.mock("@opennextjs/cloudflare", () => ({
  getCloudflareContext: () => ({
    env: {
      COMMUNITY_EVENT_CONTRACT: String(BUSINESS_SCHEMA_VERSION),
      WS_DO_WORKER: { fetch: bindingFetch },
      DEV_WS_DO_URL: "http://dev-ws:8789",
    },
    ctx: { waitUntil: vi.fn() },
  }),
}))

vi.mock("@alook/shared", async () => {
  const actual = await vi.importActual<typeof import("@alook/shared")>("@alook/shared")
  return {
    ...actual,
    createLogger: () => ({
      info: (...args: unknown[]) => logInfo(...args),
      warn: vi.fn(),
      error: (...args: unknown[]) => logError(...args),
      debug: vi.fn(),
    }),
  }
})

import { sendMessageDeliveryBatch } from "./message-delivery-transport.server"

const originalFetch = globalThis.fetch
const globalFetch = vi.fn<(...args: unknown[]) => Promise<Response>>()

function batch(overrides: Partial<MessageDeliveryBatch> = {}): MessageDeliveryBatch {
  return { communityContract: BUSINESS_SCHEMA_VERSION,
    messageId: "message-1",
    messageEvent: {
      type: "community:message.create", profiles: [{ id: "u1", name: "Alice", discriminator: "0042", avatar: null, avatarVersion: 0 }],
      channelId: "thread-1",
      serverId: "server-1",
      parentChannelId: "forum-1",
      message: messageResourceFixture({ channelId: "thread-1",
        id: "message-1",
        seq: 4,
        authorId: "u1",
        authorName: "Alice",
        authorAvatarVersion: 0,
        content: "hello",
        type: "chat",
        createdAt: "2026-08-18T00:00:00.000Z",
      }),
    },
    contentUserIds: ["u1", "u2", "u3"],
    unreadPlainUserIds: ["u2"],
    unreadMentionUserIds: ["u3"],
    mentionUserIds: ["u3"],
    joinedParticipantUserIds: ["u1"], rosterRefreshUserId: "u1",
    parentProjection: {
      type: "community:channel.child_update",
      parentChannelId: "forum-1",
      channelId: "thread-1",
      changes: { messageCount: 4, lastMessageAt: "2026-08-18T00:00:00.000Z" },
    },
    parentProjectionUserIds: ["u1", "parent-only"],
    ...overrides,
  }
}

function requestBatch(callIndex: number): MessageDeliveryBatch {
  const init = bindingFetch.mock.calls[callIndex]?.[1] as RequestInit
  return JSON.parse(init.body as string) as MessageDeliveryBatch
}

function requestOperationId(callIndex: number): string | null {
  const init = bindingFetch.mock.calls[callIndex]?.[1] as RequestInit
  return new Headers(init.headers).get(COMMUNITY_DELIVERY_OPERATION_ID_HEADER)
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.stubEnv("NODE_ENV", "development")
  globalThis.fetch = globalFetch as unknown as typeof fetch
  bindingFetch.mockImplementation(async () => Response.json({ failedUserIds: [] }))
})

afterAll(() => {
  vi.unstubAllEnvs()
  globalThis.fetch = originalFetch
})

describe("sendMessageDeliveryBatch", () => {
  it.each([1, 2, 3])("rejects old batch version %s even when there are no targets", async (version) => {
    const input = batch({ communityContract: version as MessageDeliveryBatch["communityContract"], contentUserIds: [], unreadPlainUserIds: [], unreadMentionUserIds: [], mentionUserIds: [], parentProjectionUserIds: [] })
    await expect(sendMessageDeliveryBatch(input)).rejects.toThrow("Community delivery protocol mismatch")
    expect(bindingFetch).not.toHaveBeenCalled()
    expect(globalFetch).not.toHaveBeenCalled()
  })

  it.each(["server-1", undefined])("delivers scope %s without mutating the committed input", async (serverId) => {
    const input = batch({ parentProjection: undefined, parentProjectionUserIds: undefined })
    input.messageEvent.serverId = serverId
    if (serverId === undefined) {
      delete input.messageEvent.serverId
      delete input.joinedParticipantUserIds
      delete input.rosterRefreshUserId
    }
    delete input.messageEvent.parentChannelId
    const before = structuredClone(input)
    await sendMessageDeliveryBatch(input)
    if (serverId) {
      expect(requestBatch(0)).toMatchObject({ messageEvent: { serverId }, joinedParticipantUserIds: ["u1"], rosterRefreshUserId: "u1" })
    } else {
      expect(requestBatch(0).messageEvent).not.toHaveProperty("serverId")
      expect(requestBatch(0)).not.toHaveProperty("joinedParticipantUserIds")
      expect(requestBatch(0)).not.toHaveProperty("rosterRefreshUserId")
    }
    expect(input).toEqual(before)
  })

  it("rejects a null server identity without sending or mutating the input", async () => {
    const input = batch({ parentProjection: undefined, parentProjectionUserIds: undefined })
    Object.assign(input.messageEvent, { serverId: null })
    const before = structuredClone(input)
    await expect(sendMessageDeliveryBatch(input)).rejects.toThrow("invalid message delivery batch")
    expect(bindingFetch).not.toHaveBeenCalled()
    expect(globalFetch).not.toHaveBeenCalled()
    expect(input).toEqual(before)
  })

  it("retains the original roster refresh identity after a partial retry subset", async () => {
    bindingFetch.mockResolvedValueOnce(Response.json({ failedUserIds: ["u2"] }, { status: 207 }))
      .mockResolvedValueOnce(Response.json({ failedUserIds: [] }))
    await sendMessageDeliveryBatch(batch({ joinedParticipantUserIds: ["u1", "u2"], rosterRefreshUserId: "u1",  }))
    expect(requestBatch(0)).toMatchObject({ joinedParticipantUserIds: ["u1", "u2"], rosterRefreshUserId: "u1" })
    expect(requestBatch(1)).toMatchObject({ joinedParticipantUserIds: ["u2"], rosterRefreshUserId: "u1" })
    expect(requestOperationId(1)).toBe(requestOperationId(0))
  })
  it("sends one valid batch when target and byte limits both fit", async () => {
    await sendMessageDeliveryBatch(batch())

    expect(bindingFetch).toHaveBeenCalledTimes(1)
    expect(String(bindingFetch.mock.calls[0]?.[0])).toBe(
      "http://internal/broadcast/community/message-delivery",
    )
    expect(requestBatch(0)).toEqual(batch())
    expect(requestOperationId(0)).toBe(await deriveCommunityDeliveryOperationId("message-1"))
  })

  it("rejects a caller-supplied operation ID that does not match the committed message", async () => {
    await expect(sendMessageDeliveryBatch(
      batch(),
      await deriveCommunityDeliveryOperationId("different-message"),
    )).rejects.toThrow("operation ID does not match message")
    expect(bindingFetch).not.toHaveBeenCalled()
  })

  it("chunks 1,000 targets into 50-user chunks with bounded concurrency (6) without dropping or duplicating a target", async () => {
    const ids = Array.from({ length: 1_000 }, (_, index) => `user-${index}`)
    let active = 0
    let maxActive = 0
    bindingFetch.mockImplementation(async () => {
      active += 1
      maxActive = Math.max(maxActive, active)
      await new Promise((resolve) => setTimeout(resolve, 5))
      active -= 1
      return Response.json({ failedUserIds: [] })
    })
    await sendMessageDeliveryBatch(batch({
      contentUserIds: ids,
      unreadPlainUserIds: [],
      unreadMentionUserIds: [],
      mentionUserIds: [],
      joinedParticipantUserIds: undefined, rosterRefreshUserId: undefined,
      parentProjection: undefined,
      parentProjectionUserIds: undefined,
    }))

    expect(bindingFetch).toHaveBeenCalledTimes(20)
    expect(maxActive).toBeLessThanOrEqual(6)
    expect(maxActive).toBe(6)
    const delivered = bindingFetch.mock.calls.flatMap((_, index) => requestBatch(index).contentUserIds)
    expect(delivered).toEqual(ids)
    expect(bindingFetch.mock.calls.map((_, index) => requestBatch(index).contentUserIds.length))
      .toEqual(Array.from({ length: 20 }, () => 50))
  })

  it("shards 300 targets into 6x50 concurrent chunks with identical operationId and isolated 207 retries", async () => {
    const ids = Array.from({ length: 300 }, (_, index) => `user-${index}`)
    let active = 0
    let maxActive = 0
    let retriedChunkOnce = false
    const gates = Array.from({ length: 6 }, () => {
      let release!: () => void
      const promise = new Promise<void>((resolve) => { release = resolve })
      return { promise, release }
    })
    let initialChunkIndex = 0

    bindingFetch.mockImplementation(async (_url: unknown, init: unknown) => {
      const parsed = JSON.parse((init as RequestInit).body as string) as MessageDeliveryBatch
      const isInitial = parsed.contentUserIds.length === 50
      active += 1
      maxActive = Math.max(maxActive, active)
      try {
        if (isInitial) {
          const gate = gates[initialChunkIndex++]
          if (initialChunkIndex === 6) {
            for (const g of gates) g.release()
          }
          if (gate) await gate.promise
          if (!retriedChunkOnce && parsed.contentUserIds.includes("user-75")) {
            retriedChunkOnce = true
            return Response.json({ failedUserIds: ["user-75"] }, { status: 207 })
          }
        }
        return Response.json({ failedUserIds: [] })
      } finally {
        active -= 1
      }
    })

    await sendMessageDeliveryBatch(batch({
      contentUserIds: ids,
      unreadPlainUserIds: ids.slice(1),
      unreadMentionUserIds: [],
      mentionUserIds: [],
      joinedParticipantUserIds: undefined,
      rosterRefreshUserId: undefined,
      parentProjection: undefined,
      parentProjectionUserIds: undefined,
    }))

    expect(maxActive).toBe(6)
    expect(bindingFetch).toHaveBeenCalledTimes(7)
    const initialCalls = bindingFetch.mock.calls
      .map((_, index) => requestBatch(index))
      .filter((item) => item.contentUserIds.length === 50)
    const retryCalls = bindingFetch.mock.calls
      .map((_, index) => requestBatch(index))
      .filter((item) => item.contentUserIds.length !== 50)
    expect(initialCalls).toHaveLength(6)
    expect(initialCalls.flatMap((item) => item.contentUserIds)).toEqual(ids)
    expect(retryCalls).toHaveLength(1)
    expect(retryCalls[0]?.contentUserIds).toEqual(["user-75"])
    expect(retryCalls[0]?.unreadPlainUserIds).toEqual(["user-75"])
    expect(new Set(bindingFetch.mock.calls.map((_, index) => requestOperationId(index))))
      .toEqual(new Set([await deriveCommunityDeliveryOperationId("message-1")]))
  })

  it("splits fewer than 50 targets when message + repeated escaped ids exceed the byte cap", async () => {
    const ids = Array.from(
      { length: 40 },
      (_, index) => `u${index}-${String.fromCharCode(1).repeat(120)}`,
    )
    const oversized = batch({
      messageEvent: {
        ...batch().messageEvent,
        message: {
          ...batch().messageEvent.message,
          content: "x".repeat(MESSAGE_DELIVERY_BODY_MAX_BYTES - 40_000),
        },
      },
      contentUserIds: ids,
      unreadPlainUserIds: [],
      unreadMentionUserIds: ids,
      mentionUserIds: ids,
      joinedParticipantUserIds: undefined, rosterRefreshUserId: undefined,
      parentProjectionUserIds: ids,
    })

    await sendMessageDeliveryBatch(oversized)

    expect(bindingFetch.mock.calls.length).toBeGreaterThan(1)
    const delivered = bindingFetch.mock.calls.flatMap((_, index) => requestBatch(index).contentUserIds)
    expect(delivered).toEqual(ids)
    for (const call of bindingFetch.mock.calls) {
      const init = call[1] as RequestInit
      expect(new TextEncoder().encode(init.body as string).byteLength)
        .toBeLessThanOrEqual(MESSAGE_DELIVERY_BODY_MAX_BYTES)
    }
    expect(new Set(bindingFetch.mock.calls.map((_, index) => requestOperationId(index))))
      .toEqual(new Set([await deriveCommunityDeliveryOperationId("message-1")]))
  })

  it("fails closed when even a single-target batch is oversized", async () => {
    const oversized = batch({
      messageEvent: {
        ...batch().messageEvent,
        message: {
          ...batch().messageEvent.message,
          content: "x".repeat(MESSAGE_DELIVERY_BODY_MAX_BYTES),
        },
      },
      contentUserIds: ["u1"],
      unreadPlainUserIds: [],
      unreadMentionUserIds: [],
      mentionUserIds: [],
      joinedParticipantUserIds: undefined, rosterRefreshUserId: undefined,
      parentProjection: undefined,
      parentProjectionUserIds: undefined,
    })

    await expect(sendMessageDeliveryBatch(oversized)).rejects.toThrow(/oversized/)
    expect(bindingFetch).not.toHaveBeenCalled()
  })

  it("accepts an exact 207 subset and retries only failed users", async () => {
    bindingFetch
      .mockResolvedValueOnce(Response.json({ failedUserIds: ["u2"] }, { status: 207 }))
      .mockResolvedValueOnce(Response.json({ failedUserIds: [] }))

    await sendMessageDeliveryBatch(batch())

    expect(bindingFetch).toHaveBeenCalledTimes(2)
    expect(requestBatch(1)).toMatchObject({
      contentUserIds: ["u2"],
      unreadPlainUserIds: ["u2"],
      unreadMentionUserIds: [],
      mentionUserIds: [],
    })
    expect(requestBatch(1).joinedParticipantUserIds).toEqual([])
    expect(requestBatch(1).parentProjection).toBeUndefined()
    expect(requestOperationId(1)).toBe(requestOperationId(0))
    expect(globalFetch).not.toHaveBeenCalled()
  })

  it("stops after the initial attempt plus two failed-only retries", async () => {
    bindingFetch.mockImplementation(
      async () => Response.json({ failedUserIds: ["u2"] }, { status: 207 }),
    )

    await expect(sendMessageDeliveryBatch(batch())).rejects.toThrow(/failed for 1 chunk/)
    expect(bindingFetch).toHaveBeenCalledTimes(3)
    expect(requestBatch(1).contentUserIds).toEqual(["u2"])
    expect(requestBatch(2).contentUserIds).toEqual(["u2"])
    expect(requestOperationId(1)).toBe(requestOperationId(0))
    expect(requestOperationId(2)).toBe(requestOperationId(0))
  })

  it.each([
    { name: "non-JSON", response: () => new Response("nope", { status: 207 }) },
    { name: "empty subset", response: () => Response.json({ failedUserIds: [] }, { status: 207 }) },
    { name: "duplicate", response: () => Response.json({ failedUserIds: ["u2", "u2"] }, { status: 207 }) },
    { name: "outside request", response: () => Response.json({ failedUserIds: ["outside"] }, { status: 207 }) },
    { name: "extra key", response: () => Response.json({ failedUserIds: ["u2"], extra: true }, { status: 207 }) },
  ])("fails closed on a malformed 207: $name", async ({ response }) => {
    bindingFetch.mockResolvedValue(response())

    await expect(sendMessageDeliveryBatch(batch())).rejects.toThrow(/failed for 1 chunk/)
    expect(bindingFetch).toHaveBeenCalledTimes(1)
    expect(globalFetch).not.toHaveBeenCalled()
  })

  it.each([404, 405])("fails closed when ws-do lacks the batch route (%i)", async (status) => {
    bindingFetch.mockResolvedValue(new Response("route unavailable", { status }))
    await expect(sendMessageDeliveryBatch(batch())).rejects.toThrow(/failed for 1 chunk/)
    expect(bindingFetch).toHaveBeenCalledTimes(1)
    expect(globalFetch).not.toHaveBeenCalled()
  })

  it("uses only the binding/dev fallback transport after a binding 5xx or throw", async () => {
    bindingFetch.mockResolvedValueOnce(new Response("unavailable", { status: 503 }))
    globalFetch.mockResolvedValueOnce(Response.json({ failedUserIds: [] }))
    await sendMessageDeliveryBatch(batch())

    bindingFetch.mockRejectedValueOnce(new Error("binding unavailable"))
    globalFetch.mockResolvedValueOnce(Response.json({ failedUserIds: [] }))
    await sendMessageDeliveryBatch(batch())

  })

  it("does not enter legacy mode for an invalid successful response", async () => {
    bindingFetch.mockResolvedValue(new Response("not json", { status: 200 }))

    await expect(sendMessageDeliveryBatch(batch())).rejects.toThrow(/failed for 1 chunk/)
  })
  it.each(["network", 503, 429])("retries transient production %s with the same operation and payload", async (failure) => {
    vi.stubEnv("NODE_ENV", "production")
    if (failure === "network") bindingFetch.mockRejectedValueOnce(new Error("network unavailable"))
    else bindingFetch.mockResolvedValueOnce(new Response("unavailable", { status: Number(failure) }))
    await sendMessageDeliveryBatch(batch())
    expect(bindingFetch).toHaveBeenCalledTimes(2)
    expect(requestOperationId(1)).toBe(requestOperationId(0))
    expect(requestBatch(1)).toEqual(requestBatch(0))
    expect(globalFetch).not.toHaveBeenCalled()
  })

  it("keeps only the failed subset across a subsequent network retry", async () => {
    vi.stubEnv("NODE_ENV", "production")
    bindingFetch.mockResolvedValueOnce(Response.json({ failedUserIds: ["u2"] }, { status: 207 }))
      .mockRejectedValueOnce(new Error("network unavailable"))
    await sendMessageDeliveryBatch(batch())
    expect(bindingFetch).toHaveBeenCalledTimes(3)
    expect(requestBatch(1).contentUserIds).toEqual(["u2"])
    expect(requestBatch(2)).toEqual(requestBatch(1))
    expect(requestOperationId(2)).toBe(requestOperationId(0))
  })

  it("bounds persistent transport failure at three production attempts", async () => {
    vi.stubEnv("NODE_ENV", "production")
    bindingFetch.mockRejectedValue(new Error("network unavailable"))
    await expect(sendMessageDeliveryBatch(batch())).rejects.toThrow("failed for 1 chunk")
    expect(bindingFetch).toHaveBeenCalledTimes(3)
    expect(globalFetch).not.toHaveBeenCalled()
  })

  it("serializes a fitting 50-recipient chunk once without binary-search probes", async () => {
    const recipients = Array.from({ length: 50 }, (_, i) => `user_${String(i).padStart(4, "0")}`)
    const stringifySpy = vi.spyOn(JSON, "stringify")
    try {
      await sendMessageDeliveryBatch(batch({
        contentUserIds: recipients,
        unreadPlainUserIds: recipients.slice(1, 25),
        unreadMentionUserIds: [],
        mentionUserIds: [],
        joinedParticipantUserIds: undefined,
        rosterRefreshUserId: undefined,
        parentProjection: undefined,
        parentProjectionUserIds: undefined,
      }))
      expect(bindingFetch).toHaveBeenCalledTimes(1)
      const batchStringifyCalls = stringifySpy.mock.calls.filter(
        ([arg]) => typeof arg === "object" && arg !== null && "messageId" in (arg as Record<string, unknown>),
      )
      expect(batchStringifyCalls.length).toBeLessThanOrEqual(2)
    } finally {
      stringifySpy.mockRestore()
    }
  })

})
