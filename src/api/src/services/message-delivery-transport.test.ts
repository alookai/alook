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
  it.each([
    ["503 invalid-contract", () => Response.json({ error: "invalid message delivery", reason: "invalid-contract" }, { status: 503 })],
    ["400 invalid-contract", () => Response.json({ error: "invalid message delivery", reason: "invalid-contract" }, { status: 400 })],
  ])("retries %s with bounded delay and succeeds once WS-DO finishes rolling over", async (_label, skewedResponse) => {
    const operationId = await deriveCommunityDeliveryOperationId(sampleBatch.messageId)
    const callTimes: number[] = []
    let attempt = 0
    const wsFetch = vi.fn(async (_url: string, init?: RequestInit) => {
      attempt += 1
      callTimes.push(Date.now())
      const headers = init?.headers as Record<string, string>
      expect(headers[COMMUNITY_DELIVERY_OPERATION_ID_HEADER]).toBe(operationId)
      if (attempt === 1) return skewedResponse()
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
})
