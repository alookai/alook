import { createHmac } from "node:crypto"
import {
  BUSINESS_SCHEMA_VERSION,
  COMMUNITY_CONTRACT_HEADER,
  DEFAULT_BOT_IM_CONFIG,
  type StoredBotPrivateInboxEvent,
  type StoredBotWebhook,
} from "@alook/shared"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { ApiEnv } from "../../types"

const mockGetSessionWithUserByToken = vi.fn()
const mockFindActiveAgentRunnerKeyByBearer = vi.fn()
const mockGetUserInternal = vi.fn()
const mockGetBotBinding = vi.fn()
const mockGetBotOwnedBy = vi.fn()
const mockGetMachineByIdForUser = vi.fn()
const mockListBotWebhooks = vi.fn()
const mockCreateBotWebhook = vi.fn()
const mockGetBotWebhookById = vi.fn()
const mockUpdateBotWebhook = vi.fn()
const mockDeleteBotWebhook = vi.fn()
const mockGetLatestDeliveryForWebhook = vi.fn()
const mockAllowBotImTriggerSender = vi.fn()
const mockListBotWebhookDeliveries = vi.fn()
const mockCreateBotWebhookDelivery = vi.fn()
const mockDispatchBotPrivateInboxEvent = vi.fn()

vi.mock("../../services/db", () => ({
  getDb: vi.fn(() => ({ kind: "read-db" })),
  getPrimaryDb: vi.fn(() => ({ kind: "primary-db" })),
}))

vi.mock("@alook/shared/db", async () => {
  const actual = await vi.importActual<typeof import("@alook/shared/db")>("@alook/shared/db")
  return {
    ...actual,
    withD1Retry: (op: () => unknown) => op(),
    queries: {
      ...actual.queries,
      session: {
        ...actual.queries.session,
        getSessionWithUserByToken: (...args: unknown[]) => mockGetSessionWithUserByToken(...args),
      },
      communityMachine: {
        ...actual.queries.communityMachine,
        findActiveAgentRunnerKeyByBearer: (...args: unknown[]) =>
          mockFindActiveAgentRunnerKeyByBearer(...args),
        getMachineByIdForUser: (...args: unknown[]) => mockGetMachineByIdForUser(...args),
      },
      user: {
        ...actual.queries.user,
        getUserInternal: (...args: unknown[]) => mockGetUserInternal(...args),
      },
      communityBot: {
        ...actual.queries.communityBot,
        getBotBinding: (...args: unknown[]) => mockGetBotBinding(...args),
        getBotOwnedBy: (...args: unknown[]) => mockGetBotOwnedBy(...args),
      },
      communityBotWebhook: {
        ...actual.queries.communityBotWebhook,
        listBotWebhooks: (...args: unknown[]) => mockListBotWebhooks(...args),
        createBotWebhook: (...args: unknown[]) => mockCreateBotWebhook(...args),
        getBotWebhookById: (...args: unknown[]) => mockGetBotWebhookById(...args),
        updateBotWebhook: (...args: unknown[]) => mockUpdateBotWebhook(...args),
        deleteBotWebhook: (...args: unknown[]) => mockDeleteBotWebhook(...args),
        getLatestDeliveryForWebhook: (...args: unknown[]) =>
          mockGetLatestDeliveryForWebhook(...args),
        allowBotImTriggerSender: (...args: unknown[]) => mockAllowBotImTriggerSender(...args),
        listBotWebhookDeliveries: (...args: unknown[]) => mockListBotWebhookDeliveries(...args),
        createBotWebhookDelivery: (...args: unknown[]) => mockCreateBotWebhookDelivery(...args),
      },
    },
  }
})
vi.mock("@alook/shared/bot-private-inbox-dispatch", async () => {
  const actual = await vi.importActual<typeof import("@alook/shared/bot-private-inbox-dispatch")>("@alook/shared/bot-private-inbox-dispatch")
  return {
    ...actual,
    dispatchBotPrivateInboxEvent: (...args: unknown[]) => mockDispatchBotPrivateInboxEvent(...args),
  }
})

import { app } from "../../app"
import { encryptOutboundImCreds } from "../../services/bot-im-control"
import { executeCreateBotWebhook, executeUpdateBotWebhook } from "../../services/bot-webhook-mutations"

const SECRET = "bots-webhooks-test-secret"
const ENCRYPTION_KEY = "bots-webhooks-enc-key-32-bytes-ok"

function makeCookie(token = "tok_wh"): string {
  const sig = createHmac("sha256", SECRET).update(token).digest("base64")
  return `__Secure-better-auth.session_token=${encodeURIComponent(`${token}.${sig}`)}`
}

function makeEnv(
  wsFetch: (input: string | URL | Request, init?: RequestInit) => Promise<Response> = vi.fn(
    async () => Response.json({ sent: 1 }),
  ),
  extra: Partial<ApiEnv> = {},
): ApiEnv {
  return {
    DB: {} as D1Database,
    WS_DO_WORKER: { fetch: wsFetch } as unknown as Fetcher,
    BETTER_AUTH_SECRET: SECRET,
    ENCRYPTION_KEY,
    ...extra,
  } as ApiEnv
}

function makeWebhookRow(overrides: Partial<StoredBotWebhook> = {}): StoredBotWebhook {
  return {
    id: "wh-1",
    ownerUserId: "owner-1",
    botUserId: "bot-1",
    name: "GitHub PRs",
    provider: "github",
    category: "webhook",
    transport: "cloud_webhook",
    tokenHash: "abc123",
    signingSecretEnc: "v1:aa:bb",
    outboundCredsEnc: null,
    config: { ...DEFAULT_BOT_IM_CONFIG },
    eventFilter: null,
    payloadFilter: null,
    coalesce: null,
    instruction: "Summarize PRs",
    enabled: true,
    lastTriggeredAtMs: null,
    createdAtMs: 1_700_000_000_000,
    updatedAtMs: 1_700_000_000_000,
    ...overrides,
  }
}

describe("community bots webhook and IM trigger routes", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockGetSessionWithUserByToken.mockResolvedValue({
      sessionId: "sess-1",
      userId: "owner-1",
      email: "owner@example.com",
      expiresAt: "2099-01-01T00:00:00.000Z",
      isBot: false,
      deletedAt: null,
    })
    mockFindActiveAgentRunnerKeyByBearer.mockResolvedValue({
      agentId: "bot-1",
      userId: "owner-1",
      machineId: "mach-1",
      botUser: { isBot: true, deletedAt: null },
      binding: { machineId: "mach-1", isActive: true },
    })
    mockGetUserInternal.mockResolvedValue({
      id: "bot-1",
      isBot: true,
      ownerUserId: "owner-1",
      deletedAt: null,
    })
    mockGetBotBinding.mockResolvedValue({
      botUserId: "bot-1",
      machineId: "mach-1",
      isActive: true,
    })
    mockGetBotOwnedBy.mockResolvedValue({ id: "bot-1", machineId: "mach-1" })
    mockGetMachineByIdForUser.mockResolvedValue({
      id: "mach-1",
      displayName: "Work Mac",
      hostname: "work.local",
      status: "online",
    })
    mockGetLatestDeliveryForWebhook.mockResolvedValue(null)
  })

  it("enforces bot :id === 'me' on GET /:id/webhooks and owner 404 before body parse on POST", async () => {
    const wrongBot = await app.request(
      "https://alook.ai/api/community/bots/bot-other/webhooks",
      { headers: { Authorization: "Bearer crk_runner" } },
      makeEnv(),
    )
    expect(wrongBot.status).toBe(403)

    mockListBotWebhooks.mockResolvedValueOnce({
      webhooks: [makeWebhookRow()],
      lastDeliveryByWebhookId: {},
    })
    const ownBot = await app.request(
      "https://alook.ai/api/community/bots/me/webhooks",
      { headers: { Authorization: "Bearer crk_runner" } },
      makeEnv(),
    )
    expect(ownBot.status).toBe(200)
    const ownBody = (await ownBot.json()) as { webhooks: Array<{ id: string }> }
    expect(ownBody.webhooks[0]?.id).toBe("wh-1")

    mockGetBotOwnedBy.mockResolvedValueOnce(null)
    const unownedPost = await app.request(
      "https://alook.ai/api/community/bots/bot-1/webhooks",
      {
        method: "POST",
        headers: {
          Cookie: makeCookie(),
          "Content-Type": "application/json",
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
        body: "{bad-json",
      },
      makeEnv(),
    )
    expect(unownedPost.status).toBe(404)
  })

  it("creates, updates, allows sender, lists deliveries, runs test delivery, and deletes webhooks", async () => {
    mockCreateBotWebhook.mockImplementationOnce(async (_db, input) => ({
      ok: true,
      webhook: makeWebhookRow({
        name: input.name,
        signingSecretEnc: input.signingSecretEnc,
      }),
    }))

    const created = await app.request(
      "https://alook.ai/api/community/bots/bot-1/webhooks",
      {
        method: "POST",
        headers: {
          Cookie: makeCookie(),
          "Content-Type": "application/json",
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
        body: JSON.stringify({
          name: "GitHub PRs",
          provider: "github",
          instruction: "Summarize PRs",
        }),
      },
      makeEnv(),
    )
    expect(created.status).toBe(201)
    const createdJson = (await created.json()) as {
      webhook: { id: string }
      webhookUrl: string
      signingSecret: string
    }
    expect(createdJson.webhookUrl).toMatch(/^https:\/\/alook\.ai\/api\/webhooks\/bot\/bwh_/)
    expect(createdJson.signingSecret).toMatch(/^whsec_/)

    mockGetBotWebhookById.mockResolvedValue(makeWebhookRow())
    mockUpdateBotWebhook.mockResolvedValueOnce(makeWebhookRow({ enabled: false }))
    const updated = await app.request(
      "https://alook.ai/api/community/bots/bot-1/webhooks/wh-1",
      {
        method: "PATCH",
        headers: {
          Cookie: makeCookie(),
          "Content-Type": "application/json",
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
        body: JSON.stringify({ enabled: false }),
      },
      makeEnv(),
    )
    expect(updated.status).toBe(200)

    mockAllowBotImTriggerSender.mockResolvedValueOnce({
      ok: true,
      added: true,
      webhook: makeWebhookRow({
        provider: "slack",
        category: "im",
        config: { ...DEFAULT_BOT_IM_CONFIG, allowedSenders: ["U123"] },
      }),
    })
    const allowed = await app.request(
      "https://alook.ai/api/community/bots/bot-1/webhooks/wh-1/allow-sender",
      {
        method: "POST",
        headers: {
          Cookie: makeCookie(),
          "Content-Type": "application/json",
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
        body: JSON.stringify({ senderId: "U123" }),
      },
      makeEnv(),
    )
    expect(allowed.status).toBe(200)
    await expect(allowed.json()).resolves.toMatchObject({ added: true })

    const deliveryRow: StoredBotPrivateInboxEvent = {
      id: "whd_1",
      sourceKind: "webhook",
      sourceId: "wh-1",
      sourceRefId: null,
      ownerUserId: "owner-1",
      botUserId: "bot-1",
      direction: "inbound",
      senderId: null,
      senderLabel: null,
      chatLabel: null,
      dedupeKey: null,
      eventType: "test",
      summary: "Test notification",
      promptText: "prompt",
      status: "dispatched",
      lastError: null,
      createdAtMs: 1_700_000_000_000,
      dispatchedAtMs: 1_700_000_001_000,
    }
    mockListBotWebhookDeliveries.mockResolvedValueOnce([deliveryRow])
    const deliveries = await app.request(
      "https://alook.ai/api/community/bots/me/webhooks/wh-1/deliveries?limit=999",
      { headers: { Authorization: "Bearer crk_runner" } },
      makeEnv(),
    )
    expect(deliveries.status).toBe(200)
    expect(mockListBotWebhookDeliveries).toHaveBeenCalledWith(
      expect.anything(),
      "owner-1",
      "bot-1",
      "wh-1",
      50,
    )

    const botTestRes = await app.request(
      "https://alook.ai/api/community/bots/me/webhooks/wh-1/test",
      {
        method: "POST",
        headers: { Authorization: "Bearer crk_runner" },
      },
      makeEnv(),
    )
    expect(botTestRes.status).toBe(400)

    const botWithContractTestRes = await app.request(
      "https://alook.ai/api/community/bots/bot-1/webhooks/wh-1/test",
      {
        method: "POST",
        headers: {
          Authorization: "Bearer crk_runner",
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
      },
      makeEnv(),
    )
    expect(botWithContractTestRes.status).toBe(401)

    mockCreateBotWebhookDelivery.mockResolvedValueOnce({ delivery: deliveryRow })
    mockDispatchBotPrivateInboxEvent.mockResolvedValueOnce({
      outcome: "dispatched",
      event: deliveryRow,
    })
    const testRes = await app.request(
      "https://alook.ai/api/community/bots/bot-1/webhooks/wh-1/test",
      {
        method: "POST",
        headers: {
          Cookie: makeCookie(),
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
      },
      makeEnv(),
    )
    expect(testRes.status).toBe(200)

    mockDeleteBotWebhook.mockResolvedValueOnce(true)
    const deleted = await app.request(
      "https://alook.ai/api/community/bots/bot-1/webhooks/wh-1",
      {
        method: "DELETE",
        headers: {
          Cookie: makeCookie(),
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
      },
      makeEnv(),
    )
    expect(deleted.status).toBe(200)
    await expect(deleted.json()).resolves.toEqual({ deleted: true })
  })

  it("handles GET/POST im-qr for WeChat daemon triggers", async () => {
    const wechatRow = makeWebhookRow({
      id: "wh-wx",
      provider: "wechat",
      category: "im",
      transport: "daemon_poll",
      config: { ...DEFAULT_BOT_IM_CONFIG, daemonStatus: "scan_required" },
    })
    mockGetBotWebhookById.mockResolvedValue(wechatRow)

    const wsFetch = vi.fn(async (input: string | URL | Request) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url)
      if (url.pathname.endsWith("/im")) {
        return Response.json({
          ok: true,
          frame: {
            status: "pending",
            sessionId: "qr-sess-1",
            qrUrl: "https://wx.example/qr/1",
            expiresAt: "2099-01-01T00:00:00.000Z",
          },
        })
      }
      return Response.json({
        state: {
          qrStatus: "pending",
          sessionId: "qr-sess-1",
          qrUrl: "https://wx.example/qr/1",
          expiresAt: "2099-01-01T00:00:00.000Z",
          botAccountLabel: null,
          error: null,
        },
      })
    })

    const startRes = await app.request(
      "https://alook.ai/api/community/bots/bot-1/webhooks/wh-wx/im-qr",
      {
        method: "POST",
        headers: {
          Cookie: makeCookie(),
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
      },
      makeEnv(wsFetch),
    )
    expect(startRes.status).toBe(200)
    await expect(startRes.json()).resolves.toMatchObject({
      sessionId: "qr-sess-1",
      status: "pending",
    })

    const pollRes = await app.request(
      "https://alook.ai/api/community/bots/me/webhooks/wh-wx/im-qr",
      { headers: { Authorization: "Bearer crk_runner" } },
      makeEnv(wsFetch),
    )
    expect(pollRes.status).toBe(200)
    await expect(pollRes.json()).resolves.toMatchObject({
      triggerId: "wh-wx",
      qrStatus: "pending",
      sessionId: null,
      qrUrl: null,
      expiresAt: null,
    })

    const ownerPollRes = await app.request(
      "https://alook.ai/api/community/bots/bot-1/webhooks/wh-wx/im-qr",
      {
        headers: {
          Cookie: makeCookie(),
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
      },
      makeEnv(wsFetch),
    )
    expect(ownerPollRes.status).toBe(200)
    await expect(ownerPollRes.json()).resolves.toMatchObject({
      triggerId: "wh-wx",
      qrStatus: "pending",
      sessionId: "qr-sess-1",
      qrUrl: "https://wx.example/qr/1",
    })

    // RedTeam #7: bot runner listing webhooks receives redacted pairingCode / pairingExpiresAt
    const tgRow = makeWebhookRow({
      id: "wh-tg",
      provider: "telegram",
      category: "im",
      transport: "cloud_webhook",
      config: {
        ...DEFAULT_BOT_IM_CONFIG,
        accessPolicy: "allowlist",
        allowedSenders: [],
        pairingCode: "654321",
        pairingExpiresAtMs: Date.now() + 60_000,
      },
    })
    mockListBotWebhooks.mockResolvedValue({ webhooks: [tgRow], lastDeliveryByWebhookId: {} })
    const botListRes = await app.request(
      "https://alook.ai/api/community/bots/me/webhooks",
      { headers: { Authorization: "Bearer crk_runner" } },
      makeEnv(wsFetch),
    )
    expect(botListRes.status).toBe(200)
    await expect(botListRes.json()).resolves.toMatchObject({
      webhooks: [{ id: "wh-tg", pairingCode: null, pairingExpiresAt: null }],
    })
    const ownerListRes = await app.request(
      "https://alook.ai/api/community/bots/bot-1/webhooks",
      {
        headers: {
          Cookie: makeCookie(),
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
      },
      makeEnv(wsFetch),
    )
    expect(ownerListRes.status).toBe(200)
    await expect(ownerListRes.json()).resolves.toMatchObject({
      webhooks: [{ id: "wh-tg", pairingCode: "654321" }],
    })
  })

  it("supports payloadFilter and coalesce on webhook create/update/clear, rejects them on IM triggers with 400, and lets /test bypass filters", async () => {
    const payloadFilter = {
      match: "all" as const,
      rules: [{ path: "workflow_run.conclusion", op: "eq" as const, value: "failure" }],
    }
    const coalesce = { windowSec: 90, keyPath: "workflow_run.name" }

    // 1. Create webhook with payloadFilter + coalesce
    mockCreateBotWebhook.mockImplementationOnce(async (_db, input) => ({
      ok: true,
      webhook: makeWebhookRow({
        name: input.name,
        payloadFilter: input.payloadFilter ?? null,
        coalesce: input.coalesce ?? null,
      }),
    }))
    const createRes = await app.request(
      "https://alook.ai/api/community/bots/bot-1/webhooks",
      {
        method: "POST",
        headers: {
          Cookie: makeCookie(),
          "Content-Type": "application/json",
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
        body: JSON.stringify({
          name: "CI Failures",
          provider: "github",
          payloadFilter,
          coalesce,
        }),
      },
      makeEnv(),
    )
    expect(createRes.status).toBe(201)
    await expect(createRes.json()).resolves.toMatchObject({
      webhook: { payloadFilter, coalesce },
    })

    // 2. PATCH updating ONLY payloadFilter (clearing with null) preserves coalesce
    mockGetBotWebhookById.mockResolvedValueOnce(makeWebhookRow({ payloadFilter, coalesce }))
    mockUpdateBotWebhook.mockImplementationOnce(async (_db, _owner, _bot, _id, patch) =>
      makeWebhookRow({
        payloadFilter: patch.runtimeConfig?.payloadFilter ?? null,
        coalesce: patch.runtimeConfig?.coalesce ?? null,
      }),
    )
    const clearFilterRes = await app.request(
      "https://alook.ai/api/community/bots/bot-1/webhooks/wh-1",
      {
        method: "PATCH",
        headers: {
          Cookie: makeCookie(),
          "Content-Type": "application/json",
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
        body: JSON.stringify({ payloadFilter: null }),
      },
      makeEnv(),
    )
    expect(clearFilterRes.status).toBe(200)
    await expect(clearFilterRes.json()).resolves.toMatchObject({
      webhook: { payloadFilter: null, coalesce },
    })

    // 3. Reject non-null payloadFilter or coalesce on IM triggers (POST & PATCH) with 400
    const imCreateRes = await app.request(
      "https://alook.ai/api/community/bots/bot-1/webhooks",
      {
        method: "POST",
        headers: {
          Cookie: makeCookie(),
          "Content-Type": "application/json",
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
        body: JSON.stringify({
          name: "TG Bot",
          provider: "telegram",
          botToken: "123456:ABC-DEF",
          payloadFilter,
        }),
      },
      makeEnv(),
    )
    expect(imCreateRes.status).toBe(400)

    mockGetBotWebhookById.mockResolvedValueOnce(
      makeWebhookRow({ id: "wh-im", provider: "slack", category: "im" }),
    )
    const imPatchRes = await app.request(
      "https://alook.ai/api/community/bots/bot-1/webhooks/wh-im",
      {
        method: "PATCH",
        headers: {
          Cookie: makeCookie(),
          "Content-Type": "application/json",
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
        body: JSON.stringify({ coalesce }),
      },
      makeEnv(),
    )
    expect(imPatchRes.status).toBe(400)

    // 3b. Symmetrically reject IM access settings & allow-sender on webhook triggers (never wipe payloadFilter/coalesce)
    const whImCreateRes = await app.request(
      "https://alook.ai/api/community/bots/bot-1/webhooks",
      {
        method: "POST",
        headers: {
          Cookie: makeCookie(),
          "Content-Type": "application/json",
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
        body: JSON.stringify({
          name: "GH Bad IM Field",
          provider: "github",
          accessPolicy: "anyone",
          payloadFilter,
          coalesce,
        }),
      },
      makeEnv(),
    )
    expect(whImCreateRes.status).toBe(400)

    mockGetBotWebhookById.mockResolvedValueOnce(makeWebhookRow({ payloadFilter, coalesce }))
    const whImPatchRes = await app.request(
      "https://alook.ai/api/community/bots/bot-1/webhooks/wh-1",
      {
        method: "PATCH",
        headers: {
          Cookie: makeCookie(),
          "Content-Type": "application/json",
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
        body: JSON.stringify({ accessPolicy: "anyone", payloadFilter }),
      },
      makeEnv(),
    )
    expect(whImPatchRes.status).toBe(400)
    expect(mockUpdateBotWebhook).toHaveBeenCalledTimes(1)

    mockAllowBotImTriggerSender.mockResolvedValueOnce({ ok: false, code: "not_im" })
    const whAllowSenderRes = await app.request(
      "https://alook.ai/api/community/bots/bot-1/webhooks/wh-1/allow-sender",
      {
        method: "POST",
        headers: {
          Cookie: makeCookie(),
          "Content-Type": "application/json",
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
        body: JSON.stringify({ senderId: "U999" }),
      },
      makeEnv(),
    )
    expect(whAllowSenderRes.status).toBe(400)
    await expect(whAllowSenderRes.json()).resolves.toMatchObject({
      error: {
        code: "invalid_input",
        message: "Allow-sender is only supported on IM triggers",
      },
    })

    // 4. POST /:id/webhooks/:webhookId/test bypasses payloadFilter and coalesce
    mockGetBotWebhookById.mockResolvedValueOnce(
      makeWebhookRow({
        payloadFilter: {
          match: "all",
          rules: [{ path: "impossible.field", op: "eq", value: "never" }],
        },
        coalesce: { windowSec: 3600, keyPath: "id" },
      }),
    )
    mockCreateBotWebhookDelivery.mockResolvedValueOnce({
      inserted: true,
      delivery: {
        id: "whd_test_1",
        sourceKind: "webhook",
        sourceId: "wh-1",
        sourceRefId: null,
        ownerUserId: "owner-1",
        botUserId: "bot-1",
        direction: "inbound",
        senderId: null,
        senderLabel: null,
        chatLabel: null,
        dedupeKey: null,
        eventType: "test",
        summary: "Test notification",
        promptText: "prompt",
        status: "pending",
        lastError: null,
        createdAtMs: 1_700_000_000_000,
        dispatchedAtMs: null,
      },
    })
    mockDispatchBotPrivateInboxEvent.mockResolvedValueOnce({
      outcome: "dispatched",
      event: {
        id: "whd_test_1",
        sourceKind: "webhook",
        sourceId: "wh-1",
        sourceRefId: null,
        ownerUserId: "owner-1",
        botUserId: "bot-1",
        direction: "inbound",
        senderId: null,
        senderLabel: null,
        chatLabel: null,
        dedupeKey: null,
        eventType: "test",
        summary: "Test notification",
        promptText: "prompt",
        status: "dispatched",
        lastError: null,
        createdAtMs: 1_700_000_000_000,
        dispatchedAtMs: 1_700_000_001_000,
      },
    })
    const testRes = await app.request(
      "https://alook.ai/api/community/bots/bot-1/webhooks/wh-1/test",
      {
        method: "POST",
        headers: {
          Cookie: makeCookie(),
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
      },
      makeEnv(),
    )
    expect(testRes.status).toBe(200)
    await expect(testRes.json()).resolves.toMatchObject({
      delivery: { id: "whd_test_1", eventType: "test", status: "dispatched" },
    })
  })

  it("requires Feishu verificationToken with encryptKey, preserves feishuVerifiedAtMs on no-op update, and clears it on rotation", async () => {
    const feishuEnv = makeEnv(undefined, { ENCRYPTION_KEY: Buffer.alloc(32, 9).toString("base64") })
    const encryptKey = "feishu-encrypt-secret-key"
    const outboundCredsEnc = await encryptOutboundImCreds(feishuEnv, {
      platform: "feishu", appId: "cli_123", appSecret: "app_sec", verificationToken: "vt_123", encryptKey,
    })
    const verifiedWebhook = makeWebhookRow({
      id: "wh_fs_1", name: "Feishu", provider: "feishu", category: "im", signingSecretEnc: null, outboundCredsEnc,
      config: { ...DEFAULT_BOT_IM_CONFIG, feishuAppId: "cli_123", feishuVerifiedAtMs: 1_700_000_000_000 }, instruction: "",
    })
    mockUpdateBotWebhook.mockImplementation(async (_db, _owner, _bot, _id, patch: { config?: unknown }) => ({
      ...verifiedWebhook, config: (patch.config as StoredBotWebhook["config"]) ?? verifiedWebhook.config,
    }))

    const createMissingVt = await executeCreateBotWebhook(
      feishuEnv, {} as never, { url: "https://alook.ai/api/community/bots/bot-1/webhooks" }, "owner-1", { id: "bot-1", machineId: null },
      { name: "Feishu", provider: "feishu", feishuAppId: "cli_123", feishuAppSecret: "app_sec", feishuEncryptKey: "enc_only" } as never,
    )
    expect(createMissingVt).toMatchObject({ ok: false, status: 400 })

    const updateFeishu = (feishuEncryptKey: string) => {
      mockUpdateBotWebhook.mockClear()
      mockGetBotWebhookById.mockResolvedValueOnce(verifiedWebhook)
      return executeUpdateBotWebhook(
        feishuEnv, {} as never, { url: "https://alook.ai/api/community/bots/bot-1/webhooks/wh_fs_1" },
        "owner-1", { id: "bot-1", machineId: null }, "wh_fs_1", { feishuEncryptKey },
      )
    }

    expect((await updateFeishu(encryptKey)).ok).toBe(true)
    expect(mockUpdateBotWebhook).toHaveBeenCalledWith(expect.anything(), "owner-1", "bot-1", "wh_fs_1", expect.objectContaining({ hasConfig: false }))

    expect((await updateFeishu("new-encrypt-key")).ok).toBe(true)
    expect(mockUpdateBotWebhook).toHaveBeenCalledWith(
      expect.anything(), "owner-1", "bot-1", "wh_fs_1",
      expect.objectContaining({ hasConfig: true, config: expect.objectContaining({ feishuVerifiedAtMs: null }) }),
    )
  })
})
