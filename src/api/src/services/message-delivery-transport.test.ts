import {
  BUSINESS_SCHEMA_VERSION,
  COMMUNITY_DELIVERY_OPERATION_ID_HEADER,
  deriveCommunityDeliveryOperationId,
  WS_EVENTS,
  type MessageDeliveryBatch,
} from "@alook/shared"
import { describe, expect, it, vi } from "vitest"
import { sendMessageDeliveryBatch } from "./message-delivery-transport"

const sampleBatch: MessageDeliveryBatch = {
  communityContract: BUSINESS_SCHEMA_VERSION,
  messageId: "msg_skew_1",
  messageEvent: {
    type: WS_EVENTS.MESSAGE_CREATE,
    channelId: "ch_1",
    profiles: [
      {
        id: "u_1",
        name: "Alice",
        discriminator: "0001",
        avatar: null,
        avatarVersion: 0,
        statusEmoji: null,
        statusText: null,
      },
    ],
    message: {
      id: "msg_skew_1",
      channelId: "ch_1",
      type: "chat",
      authorId: "u_1",
      authorName: "Alice",
      authorAvatar: null,
      authorAvatarVersion: 0,
      content: "hello across deploy",
      seq: 1,
      createdAt: "2026-01-01T00:00:00.000Z",
      mentionType: null,
      replyToId: null,
      clientNonce: null,
      attachments: [],
    },
  },
  contentUserIds: ["u_1", "u_2"],
  unreadPlainUserIds: ["u_2"],
  unreadMentionUserIds: [],
  mentionUserIds: [],
}

describe("sendMessageDeliveryBatch rolling-deploy contract skew (P0-7)", () => {
  it("retries 503 invalid-contract with bounded delay and succeeds once WS-DO finishes rolling over", async () => {
    const operationId = await deriveCommunityDeliveryOperationId(sampleBatch.messageId)
    const callTimes: number[] = []
    let attempt = 0
    const wsFetch = vi.fn(async (_url: string, init?: RequestInit) => {
      attempt += 1
      callTimes.push(Date.now())
      const headers = init?.headers as Record<string, string>
      expect(headers[COMMUNITY_DELIVERY_OPERATION_ID_HEADER]).toBe(operationId)
      if (attempt === 1) {
        return Response.json({ error: "invalid message delivery", reason: "invalid-contract" }, { status: 503 })
      }
      return Response.json({ failedUserIds: [] }, { status: 200 })
    })

    await sendMessageDeliveryBatch({ WS_DO_WORKER: { fetch: wsFetch } }, sampleBatch, operationId)

    expect(wsFetch).toHaveBeenCalledTimes(2)
    expect(callTimes[1]! - callTimes[0]!).toBeGreaterThanOrEqual(180)
  })

  it("does not retry permanent 400 invalid-payload errors", async () => {
    const operationId = await deriveCommunityDeliveryOperationId(sampleBatch.messageId)
    const wsFetch = vi.fn(async () =>
      Response.json({ error: "invalid message delivery", reason: "invalid-payload" }, { status: 400 }),
    )

    await expect(
      sendMessageDeliveryBatch({ WS_DO_WORKER: { fetch: wsFetch } }, sampleBatch, operationId),
    ).rejects.toThrow("message delivery failed for 1 chunk(s)")

    expect(wsFetch).toHaveBeenCalledTimes(1)
  })

  it("waits 200ms then 500ms on 207 partial retries with the same operationId and strict failed subset", async () => {
    const operationId = await deriveCommunityDeliveryOperationId(sampleBatch.messageId)
    vi.useFakeTimers()
    try {
      const attempts: Array<{ time: number; operationId: string | undefined; contentUserIds: string[] }> = []
      const attemptSignals: Array<() => void> = []
      const waitForAttempt = (count: number) => new Promise<void>((resolve) => {
        if (attempts.length >= count) resolve()
        else attemptSignals[count] = resolve
      })
      const wsFetch = vi.fn(async (_url: string, init?: RequestInit) => {
        const headers = init?.headers as Record<string, string>
        const parsed = JSON.parse(String(init?.body)) as MessageDeliveryBatch
        attempts.push({
          time: Date.now(),
          operationId: headers[COMMUNITY_DELIVERY_OPERATION_ID_HEADER],
          contentUserIds: parsed.contentUserIds,
        })
        attemptSignals[attempts.length]?.()
        if (attempts.length === 1) {
          return Response.json({ failedUserIds: ["u_2"] }, { status: 207 })
        }
        if (attempts.length === 2) {
          return Response.json({ failedUserIds: ["u_2"] }, { status: 207 })
        }
        return Response.json({ failedUserIds: [] }, { status: 200 })
      })

      const deliveryPromise = sendMessageDeliveryBatch({ WS_DO_WORKER: { fetch: wsFetch } }, sampleBatch, operationId)

      await waitForAttempt(1)
      await vi.advanceTimersByTimeAsync(199)
      expect(attempts).toHaveLength(1)
      await vi.advanceTimersByTimeAsync(1)
      await waitForAttempt(2)
      expect(attempts).toHaveLength(2)

      await vi.advanceTimersByTimeAsync(499)
      expect(attempts).toHaveLength(2)
      await vi.advanceTimersByTimeAsync(1)
      await deliveryPromise

      expect(attempts).toHaveLength(3)
      expect(attempts.map((a) => a.operationId)).toEqual([operationId, operationId, operationId])
      expect(attempts.map((a) => a.contentUserIds)).toEqual([["u_1", "u_2"], ["u_2"], ["u_2"]])
      expect(attempts[1]!.time - attempts[0]!.time).toBe(200)
      expect(attempts[2]!.time - attempts[1]!.time).toBe(500)
    } finally {
      vi.useRealTimers()
    }
  })

  it("exhausts after 3 attempts on persistent 207 partial failures after 200ms and 500ms delays", async () => {
    const operationId = await deriveCommunityDeliveryOperationId(sampleBatch.messageId)
    vi.useFakeTimers()
    try {
      const wsFetch = vi.fn(async () => Response.json({ failedUserIds: ["u_2"] }, { status: 207 }))
      const deliveryPromise = sendMessageDeliveryBatch({ WS_DO_WORKER: { fetch: wsFetch } }, sampleBatch, operationId)
      const settled = deliveryPromise.catch((error: unknown) => error)

      await vi.waitFor(() => expect(wsFetch).toHaveBeenCalledTimes(1), { interval: 1 })
      await vi.advanceTimersByTimeAsync(200)
      await vi.waitFor(() => expect(wsFetch).toHaveBeenCalledTimes(2), { interval: 1 })
      await vi.advanceTimersByTimeAsync(500)
      const error = await settled
      expect(error).toBeInstanceOf(Error)
      expect((error as Error).message).toBe("message delivery failed for 1 chunk(s)")
      expect(wsFetch).toHaveBeenCalledTimes(3)
    } finally {
      vi.useRealTimers()
    }
  })
})
