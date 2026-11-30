import { describe, it, expect, vi, beforeEach } from "vitest"
import { NextRequest } from "next/server"

vi.mock("@opennextjs/cloudflare", () => ({
  getCloudflareContext: vi.fn(async () => ({ env: { DB: {} } })),
}))

vi.mock("@/lib/db", () => ({
  getDb: vi.fn(() => ({})),
  getPrimaryDb: vi.fn(() => ({})),
}))

const mockBroadcastToUser = vi.fn()
vi.mock("@/lib/broadcast", () => ({
  broadcastToUser: (...a: unknown[]) => mockBroadcastToUser(...a),
}))

const mockBroadcastBotAuditEvent = vi.fn()
vi.mock("@/lib/community/bot-webhook.server", () => ({
  broadcastBotAuditEvent: (...a: unknown[]) => mockBroadcastBotAuditEvent(...a),
}))

const mockFindCred = vi.fn()
const mockGetBotOwnedBy = vi.fn()
const mockGetBotWebhookById = vi.fn()
const mockCreateBotWebhookDelivery = vi.fn()
const mockInsertBotAuditWakeTrigger = vi.fn()
const mockRecordPrivateEventInOwnerDm = vi.fn()

vi.mock("@alook/shared", async () => {
  const actual = await vi.importActual<typeof import("@alook/shared")>("@alook/shared")
  return {
    ...actual,
    recordPrivateEventInOwnerDm: (...a: unknown[]) => mockRecordPrivateEventInOwnerDm(...a),
    queries: {
      communityMachine: {
        findActiveCredentialByBearer: (...a: unknown[]) => mockFindCred(...a),
      },
      communityBot: {
        getBotOwnedBy: (...a: unknown[]) => mockGetBotOwnedBy(...a),
      },
      communityBotWebhook: {
        getBotWebhookById: (...a: unknown[]) => mockGetBotWebhookById(...a),
        createBotWebhookDelivery: (...a: unknown[]) => mockCreateBotWebhookDelivery(...a),
      },
      communityBotAuditLog: {
        insertBotAuditWakeTrigger: (...a: unknown[]) => mockInsertBotAuditWakeTrigger(...a),
      },
    },
  }
})

import { POST } from "./route"

function makeReq(body: Record<string, unknown>) {
  return new NextRequest("http://localhost/api/community/daemon/im-deliveries", {
    method: "POST",
    headers: {
      Authorization: "Bearer cmk_ok",
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  })
}

describe("POST /api/community/daemon/im-deliveries", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockFindCred.mockResolvedValue({
      credentialId: "cmk_ok",
      userId: "u_owner",
      machineId: "cm_1",
    })
    mockGetBotOwnedBy.mockResolvedValue({
      id: "u_bot",
      machineId: "cm_1",
    })
    mockGetBotWebhookById.mockResolvedValue({
      id: "wh_wechat",
      name: "WeChat Personal",
      provider: "wechat",
      transport: "daemon_poll",
    })
    mockInsertBotAuditWakeTrigger.mockResolvedValue({
      id: "audit_1",
      createdAt: "2026-07-03T00:00:00.000Z",
    })
    mockBroadcastBotAuditEvent.mockResolvedValue(undefined)
    mockBroadcastToUser.mockResolvedValue(undefined)
    mockRecordPrivateEventInOwnerDm.mockResolvedValue(undefined)
  })

  it("records a DM private event when an inbound daemon_poll IM delivery is newly dispatched with audit wake", async () => {
    mockCreateBotWebhookDelivery.mockResolvedValue({
      inserted: true,
      delivery: { id: "del_1" },
    })

    const res = await POST(makeReq({
      botId: "u_bot",
      triggerId: "wh_wechat",
      direction: "inbound",
      eventType: "message",
      summary: "New message from Alice",
      senderLabel: "Alice",
      chatLabel: "Family",
      status: "dispatched",
      recordAuditWake: true,
    }))

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true, deliveryId: "del_1", inserted: true })
    expect(mockRecordPrivateEventInOwnerDm).toHaveBeenCalledTimes(1)
    const [, broadcastFn, opts] = mockRecordPrivateEventInOwnerDm.mock.calls[0]!
    expect(opts).toEqual({
      botId: "u_bot",
      ownerUserId: "u_owner",
      launchId: "del_1",
      payload: {
        reason: "im",
        triggerId: "wh_wechat",
        triggerName: "WeChat Personal",
        platform: "wechat",
        senderLabel: "Alice",
        chatLabel: "Family",
        summary: "New message from Alice",
      },
    })
    await broadcastFn("u_owner", { type: "community:message.create" })
    expect(mockBroadcastToUser).toHaveBeenCalledWith("u_owner", { type: "community:message.create" })
  })

  it("skips DM private event recording for duplicate or non-dispatched deliveries", async () => {
    mockCreateBotWebhookDelivery.mockResolvedValue({
      inserted: false,
      delivery: { id: "del_dup" },
    })

    const res = await POST(makeReq({
      botId: "u_bot",
      triggerId: "wh_wechat",
      direction: "inbound",
      eventType: "message",
      summary: "Duplicate",
      status: "dispatched",
      recordAuditWake: true,
    }))

    expect(res.status).toBe(200)
    expect(mockRecordPrivateEventInOwnerDm).not.toHaveBeenCalled()
  })
})
