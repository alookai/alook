import { beforeEach, describe, expect, it, vi } from "vitest"
import { NextRequest } from "next/server"

const mocks = vi.hoisted(() => ({
  actor: { kind: "bot", userId: "bot-1", ownerUserId: "owner", machineId: "m-1", isActive: true } as Record<string, unknown>,
  submit: vi.fn(),
  get: vi.fn(),
  decline: vi.fn(),
  claim: vi.fn(),
  release: vi.fn(),
  finalize: vi.fn(),
  getBotOwnedBy: vi.fn(),
  dispatch: vi.fn(),
  broadcast: vi.fn(),
  notify: vi.fn(),
  execCreate: vi.fn(),
  execUpdate: vi.fn(),
  execDelete: vi.fn(),
  execAllow: vi.fn(),
}))

vi.mock("@/lib/db", () => ({ getPrimaryDb: () => ({}) }))
vi.mock("@/lib/middleware/community-actor", async () => {
  const actual = await vi.importActual<typeof import("@/lib/middleware/community-actor")>("@/lib/middleware/community-actor")
  return { ...actual, communityActorPolicy: () => ({ resolve: async () => ({ context: { env: { DB: {} }, actor: mocks.actor } }) }) }
})
vi.mock("@alook/shared/db", async () => (await import("@/test/api-route-harness")).mockSharedQueries({
  user: { getUserPublic: async () => ({ name: "Owner", discriminator: "0001" }) },
  communityBot: { getBotOwnedBy: (...args: unknown[]) => mocks.getBotOwnedBy(...args) },
  communityBotTriggerRequest: {
    submitBotTriggerRequest: (...args: unknown[]) => mocks.submit(...args),
    getBotTriggerRequest: (...args: unknown[]) => mocks.get(...args),
    declineBotTriggerRequest: (...args: unknown[]) => mocks.decline(...args),
    claimBotTriggerRequestForApproval: (...args: unknown[]) => mocks.claim(...args),
    releaseBotTriggerRequestClaim: (...args: unknown[]) => mocks.release(...args),
    finalizeBotTriggerRequestApproval: (...args: unknown[]) => mocks.finalize(...args),
  },
}))
vi.mock("@/lib/community/server/message-dispatcher.server", () => ({
  dispatchCommittedMessage: (...args: unknown[]) => mocks.dispatch(...args),
}))
vi.mock("@/lib/community/server/fanout.server", () => ({
  broadcastToUserSafe: (...args: unknown[]) => mocks.broadcast(...args),
}))
vi.mock("@/lib/community/server/bot-trigger-request.server", async () => ({
  ...(await vi.importActual<typeof import("@/lib/community/server/bot-trigger-request.server")>("@/lib/community/server/bot-trigger-request.server")),
  notifyBotTriggerDecision: (...args: unknown[]) => mocks.notify(...args),
}))
vi.mock("@/lib/community/server/bot-webhook-mutations.server", () => ({
  executeCreateBotWebhook: (...args: unknown[]) => mocks.execCreate(...args),
  executeUpdateBotWebhook: (...args: unknown[]) => mocks.execUpdate(...args),
  executeDeleteBotWebhook: (...args: unknown[]) => mocks.execDelete(...args),
  executeAllowBotImSender: (...args: unknown[]) => mocks.execAllow(...args),
}))

import { POST } from "./route"
import { PATCH } from "./[id]/route"

const baseRow = {
  id: "req-1",
  requesterId: "bot-1",
  ownerId: "owner",
  channelId: "dm-1",
  messageId: "msg-1",
  status: "pending" as const,
  spec: {
    action: "create" as const,
    provider: "telegram" as const,
    category: "im" as const,
    transport: "cloud_webhook" as const,
    targetTriggerId: null,
    targetName: "My Telegram",
    reason: "Connect owner Telegram",
    create: {
      name: "My Telegram",
      instruction: "Reply cleanly",
      accessPolicy: "allowlist" as const,
      requireMentionInGroups: true,
    },
  },
  result: null,
  decisionNonce: null,
  createdAt: "2026-12-08T14:00:00.000Z",
  resolvedAt: null,
}

const makeReq = (body: unknown, method = "POST") =>
  new NextRequest("http://local/api/community/bots/trigger-requests", { method, body: JSON.stringify(body) })

beforeEach(() => {
  vi.clearAllMocks()
  mocks.actor = { kind: "bot", userId: "bot-1", ownerUserId: "owner", machineId: "m-1", isActive: true }
  mocks.submit.mockResolvedValue({ row: baseRow, isNew: true })
  mocks.get.mockResolvedValue(baseRow)
  mocks.getBotOwnedBy.mockResolvedValue({ id: "bot-1", machineId: "m-1" })
})

describe("bot trigger request API routes", () => {
  it("submits as bot, dispatches once, and rejects forbidden secret fields before storage", async () => {
    const forbidden = await POST(makeReq({
      requestId: "req-secret",
      action: "create",
      provider: "telegram",
      name: "My Telegram",
      reason: "Connect Telegram",
      botToken: "123456:AA_secret",
    }))
    expect(forbidden.status).toBe(400)
    expect(await forbidden.json()).toMatchObject({
      code: "SECRETS_ENTERED_BY_OWNER_ON_APPROVAL",
      field: "botToken",
    })
    expect(mocks.submit).not.toHaveBeenCalled()

    const ok = await POST(makeReq({
      requestId: "req-1",
      action: "create",
      provider: "telegram",
      name: "My Telegram",
      reason: "Connect owner Telegram",
    }))
    expect(ok.status).toBe(201)
    expect(mocks.dispatch).toHaveBeenCalledWith(expect.anything(), "msg-1")
    expect(await ok.json()).toMatchObject({
      kind: "bot_trigger_request",
      requestId: "req-1",
      status: "pending",
      action: "create",
      provider: "telegram",
      dmRef: "/.dm/Owner#0001",
    })

    mocks.submit.mockResolvedValue({ row: baseRow, isNew: false })
    const dup = await POST(makeReq({
      requestId: "req-1",
      action: "create",
      provider: "telegram",
      name: "My Telegram",
      reason: "Connect owner Telegram",
    }))
    expect(dup.status).toBe(200)
    expect(mocks.dispatch).toHaveBeenCalledTimes(1)
  })

  it("enforces bot-only submit and human-owner-only approval", async () => {
    mocks.actor = { kind: "human", userId: "owner", isBot: false }
    expect((await POST(makeReq({
      requestId: "req-1",
      action: "create",
      provider: "github",
      name: "GH",
      reason: "CI alerts",
    }))).status).toBe(403)

    mocks.actor = { kind: "bot", userId: "bot-1", ownerUserId: "owner", machineId: "m-1", isActive: true }
    expect((await PATCH(makeReq({ decision: "approve" }, "PATCH"), { params: { id: "req-1" } })).status).toBe(403)
  })

  it("releases claim on retryable credential error and returns no-store one-time secrets & pairingCode on approval", async () => {
    mocks.actor = { kind: "human", userId: "owner", isBot: false }
    mocks.claim.mockResolvedValue({ kind: "claimed", row: baseRow, decisionNonce: "nonce-1" })
    mocks.execCreate.mockResolvedValueOnce({ ok: false, status: 400, error: "Invalid Telegram bot token" })

    const failed = await PATCH(
      makeReq({ decision: "approve", botToken: "bad-token" }, "PATCH"),
      { params: { id: "req-1" } },
    )
    expect(failed.status).toBe(400)
    expect(mocks.release).toHaveBeenCalledWith(expect.anything(), "owner", "req-1", "nonce-1")
    expect(mocks.finalize).not.toHaveBeenCalled()

    const createdSummary = {
      id: "wh_tg_1",
      botId: "bot-1",
      name: "My Telegram",
      provider: "telegram" as const,
      category: "im" as const,
      transport: "cloud_webhook" as const,
      connectionStatus: "pairing_required" as const,
      hasSigningSecret: true,
      hasOutboundCredentials: true,
      accessPolicy: "allowlist" as const,
      allowedSenders: [],
      requireMentionInGroups: true,
      pairingCode: "482910",
      pairingExpiresAt: "2026-12-08T14:10:00.000Z",
      botUsername: "maia_bot",
      botAccountLabel: null,
      region: null,
      feishuAppId: null,
      machineName: "Mac",
      machineOnline: true,
      daemonLastError: null,
      eventFilter: null,
      instruction: "Reply cleanly",
      enabled: true,
      lastTriggeredAt: null,
      createdAt: "2026-12-08T14:01:00.000Z",
      updatedAt: "2026-12-08T14:01:00.000Z",
      lastDelivery: null,
    }
    mocks.execCreate.mockResolvedValueOnce({
      ok: true,
      webhook: createdSummary,
      webhookUrl: "https://alook.ai/api/webhooks/bot/bwh_secret",
      signingSecret: null,
    })
    mocks.finalize.mockResolvedValueOnce({
      row: {
        ...baseRow,
        status: "approved",
        resolvedAt: "2026-12-08T14:01:00.000Z",
        result: {
          triggerId: "wh_tg_1",
          name: "My Telegram",
          provider: "telegram",
          category: "im",
          transport: "cloud_webhook",
          connectionStatus: "pairing_required",
          botUsername: "maia_bot",
        },
      },
      changed: true,
    })

    const approved = await PATCH(
      makeReq({ decision: "approve", botToken: "123456:AA_valid_token" }, "PATCH"),
      { params: { id: "req-1" } },
    )
    expect(approved.status).toBe(200)
    expect(approved.headers.get("Cache-Control")).toBe("no-store")
    expect(mocks.execCreate).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.anything(),
      expect.anything(),
      "owner",
      { id: "bot-1", machineId: "m-1" },
      expect.objectContaining({ provider: "telegram", botToken: "123456:AA_valid_token" }),
    )
    expect(mocks.broadcast).toHaveBeenCalledOnce()
    expect(mocks.notify).toHaveBeenCalledOnce()
    expect(await approved.json()).toMatchObject({
      botTrigger: { status: "approved", requestId: "req-1" },
      webhookUrl: "https://alook.ai/api/webhooks/bot/bwh_secret",
      pairingCode: "482910",
    })
  })
})
