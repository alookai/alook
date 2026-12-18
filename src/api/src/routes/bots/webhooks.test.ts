import {
  BUSINESS_SCHEMA_VERSION,
  COMMUNITY_CONTRACT_HEADER,
  DEFAULT_BOT_IM_CONFIG,
  type StoredBotPrivateInboxEvent,
  type StoredBotWebhook,
} from "@alook/shared"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { ApiEnv } from "../../types"
import {
  createRouteRequester,
  makeApiEnv,
  makeHumanSession,
  makeRunnerKeyAuth,
} from "../route-test-helpers"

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
const makeEnv = (
  wsFetch?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>,
  extra: Partial<ApiEnv> = {},
) => makeApiEnv(SECRET, { wsFetch, overrides: { ENCRYPTION_KEY, ...extra } })
const req = createRouteRequester(app, SECRET, { token: "tok_wh", makeEnv })

function makeDeliveryRow(overrides: Partial<StoredBotPrivateInboxEvent> = {}): StoredBotPrivateInboxEvent {
  return {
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
    ...overrides,
  }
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
    mockGetSessionWithUserByToken.mockResolvedValue(
      makeHumanSession({ sessionId: "sess-1", userId: "owner-1", email: "owner@example.com" }),
    )
    mockFindActiveAgentRunnerKeyByBearer.mockResolvedValue(
      makeRunnerKeyAuth({ agentId: "bot-1", userId: "owner-1", machineId: "mach-1" }),
    )
    mockGetUserInternal.mockResolvedValue({ id: "bot-1", isBot: true, ownerUserId: "owner-1", deletedAt: null })
    mockGetBotBinding.mockResolvedValue({ botUserId: "bot-1", machineId: "mach-1", isActive: true })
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
    const wrongBot = await req.bot("GET", "/api/community/bots/bot-other/webhooks", { bearer: "crk_runner" })
    expect(wrongBot.status).toBe(403)

    mockListBotWebhooks.mockResolvedValueOnce({ webhooks: [makeWebhookRow()], lastDeliveryByWebhookId: {} })
    const ownBot = await req.bot("GET", "/api/community/bots/me/webhooks", { bearer: "crk_runner" })
    expect(ownBot.status).toBe(200)
    const ownBody = (await ownBot.json()) as { webhooks: Array<{ id: string }> }
    expect(ownBody.webhooks[0]?.id).toBe("wh-1")

    mockGetBotOwnedBy.mockResolvedValueOnce(null)
    const unownedPost = await req.human("POST", "/api/community/bots/bot-1/webhooks", {
      headers: { "Content-Type": "application/json" },
      rawBody: "{bad-json",
    })
    expect(unownedPost.status).toBe(404)
  })

  it("creates, updates, allows sender, lists deliveries, runs test delivery, and deletes webhooks", async () => {
    mockCreateBotWebhook.mockImplementationOnce(async (_db, input) => ({
      ok: true,
      webhook: makeWebhookRow({ name: input.name, signingSecretEnc: input.signingSecretEnc }),
    }))

    const created = await req.human("POST", "/api/community/bots/bot-1/webhooks", {
      body: { name: "GitHub PRs", provider: "github", instruction: "Summarize PRs" },
    })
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
    const updated = await req.human("PATCH", "/api/community/bots/bot-1/webhooks/wh-1", {
      body: { enabled: false },
    })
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
    const allowed = await req.human("POST", "/api/community/bots/bot-1/webhooks/wh-1/allow-sender", {
      body: { senderId: "U123" },
    })
    expect(allowed.status).toBe(200)
    await expect(allowed.json()).resolves.toMatchObject({ added: true })

    const deliveryRow = makeDeliveryRow()
    mockListBotWebhookDeliveries.mockResolvedValueOnce([deliveryRow])
    const deliveries = await req.bot("GET", "/api/community/bots/me/webhooks/wh-1/deliveries?limit=999", {
      bearer: "crk_runner",
    })
    expect(deliveries.status).toBe(200)
    expect(mockListBotWebhookDeliveries).toHaveBeenCalledWith(expect.anything(), "owner-1", "bot-1", "wh-1", 50)

    const botTestRes = await req.bot("POST", "/api/community/bots/me/webhooks/wh-1/test", {
      bearer: "crk_runner",
    })
    expect(botTestRes.status).toBe(400)

    const botWithContractTestRes = await req.bot("POST", "/api/community/bots/bot-1/webhooks/wh-1/test", {
      bearer: "crk_runner",
      headers: { [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION) },
    })
    expect(botWithContractTestRes.status).toBe(401)

    mockCreateBotWebhookDelivery.mockResolvedValueOnce({ delivery: deliveryRow })
    mockDispatchBotPrivateInboxEvent.mockResolvedValueOnce({ outcome: "dispatched", event: deliveryRow })
    const testRes = await req.human("POST", "/api/community/bots/bot-1/webhooks/wh-1/test")
    expect(testRes.status).toBe(200)

    mockDeleteBotWebhook.mockResolvedValueOnce(true)
    const deleted = await req.human("DELETE", "/api/community/bots/bot-1/webhooks/wh-1")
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
          frame: { status: "pending", sessionId: "qr-sess-1", qrUrl: "https://wx.example/qr/1", expiresAt: "2099-01-01T00:00:00.000Z" },
        })
      }
      return Response.json({
        state: { qrStatus: "pending", sessionId: "qr-sess-1", qrUrl: "https://wx.example/qr/1", expiresAt: "2099-01-01T00:00:00.000Z", botAccountLabel: null, error: null },
      })
    })
    const env = makeEnv(wsFetch)

    const startRes = await req.human("POST", "/api/community/bots/bot-1/webhooks/wh-wx/im-qr", { env })
    expect(startRes.status).toBe(200)
    await expect(startRes.json()).resolves.toMatchObject({ sessionId: "qr-sess-1", status: "pending" })

    const pollRes = await req.bot("GET", "/api/community/bots/me/webhooks/wh-wx/im-qr", { bearer: "crk_runner", env })
    expect(pollRes.status).toBe(200)
    await expect(pollRes.json()).resolves.toMatchObject({
      triggerId: "wh-wx", qrStatus: "pending", sessionId: null, qrUrl: null, expiresAt: null,
    })

    const ownerPollRes = await req.human("GET", "/api/community/bots/bot-1/webhooks/wh-wx/im-qr", { env })
    expect(ownerPollRes.status).toBe(200)
    await expect(ownerPollRes.json()).resolves.toMatchObject({
      triggerId: "wh-wx", qrStatus: "pending", sessionId: "qr-sess-1", qrUrl: "https://wx.example/qr/1",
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
    const botListRes = await req.bot("GET", "/api/community/bots/me/webhooks", { bearer: "crk_runner", env })
    expect(botListRes.status).toBe(200)
    await expect(botListRes.json()).resolves.toMatchObject({
      webhooks: [{ id: "wh-tg", pairingCode: null, pairingExpiresAt: null }],
    })
    const ownerListRes = await req.human("GET", "/api/community/bots/bot-1/webhooks", { env })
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
    const createRes = await req.human("POST", "/api/community/bots/bot-1/webhooks", {
      body: { name: "CI Failures", provider: "github", payloadFilter, coalesce },
    })
    expect(createRes.status).toBe(201)
    await expect(createRes.json()).resolves.toMatchObject({ webhook: { payloadFilter, coalesce } })

    // 2. PATCH updating ONLY payloadFilter (clearing with null) preserves coalesce
    mockGetBotWebhookById.mockResolvedValueOnce(makeWebhookRow({ payloadFilter, coalesce }))
    mockUpdateBotWebhook.mockImplementationOnce(async (_db, _owner, _bot, _id, patch) =>
      makeWebhookRow({
        payloadFilter: patch.runtimeConfig?.payloadFilter ?? null,
        coalesce: patch.runtimeConfig?.coalesce ?? null,
      }),
    )
    const clearFilterRes = await req.human("PATCH", "/api/community/bots/bot-1/webhooks/wh-1", {
      body: { payloadFilter: null },
    })
    expect(clearFilterRes.status).toBe(200)
    await expect(clearFilterRes.json()).resolves.toMatchObject({ webhook: { payloadFilter: null, coalesce } })

    // 3. Reject non-null payloadFilter or coalesce on IM triggers (POST & PATCH) with 400
    const imCreateRes = await req.human("POST", "/api/community/bots/bot-1/webhooks", {
      body: { name: "TG Bot", provider: "telegram", botToken: "123456:ABC-DEF", payloadFilter },
    })
    expect(imCreateRes.status).toBe(400)

    mockGetBotWebhookById.mockResolvedValueOnce(makeWebhookRow({ id: "wh-im", provider: "slack", category: "im" }))
    const imPatchRes = await req.human("PATCH", "/api/community/bots/bot-1/webhooks/wh-im", {
      body: { coalesce },
    })
    expect(imPatchRes.status).toBe(400)

    // 3b. Symmetrically reject IM access settings & allow-sender on webhook triggers (never wipe payloadFilter/coalesce)
    const whImCreateRes = await req.human("POST", "/api/community/bots/bot-1/webhooks", {
      body: { name: "GH Bad IM Field", provider: "github", accessPolicy: "anyone", payloadFilter, coalesce },
    })
    expect(whImCreateRes.status).toBe(400)

    mockGetBotWebhookById.mockResolvedValueOnce(makeWebhookRow({ payloadFilter, coalesce }))
    const whImPatchRes = await req.human("PATCH", "/api/community/bots/bot-1/webhooks/wh-1", {
      body: { accessPolicy: "anyone", payloadFilter },
    })
    expect(whImPatchRes.status).toBe(400)
    expect(mockUpdateBotWebhook).toHaveBeenCalledTimes(1)

    mockAllowBotImTriggerSender.mockResolvedValueOnce({ ok: false, code: "not_im" })
    const whAllowSenderRes = await req.human("POST", "/api/community/bots/bot-1/webhooks/wh-1/allow-sender", {
      body: { senderId: "U999" },
    })
    expect(whAllowSenderRes.status).toBe(400)
    await expect(whAllowSenderRes.json()).resolves.toMatchObject({
      error: { code: "invalid_input", message: "Allow-sender is only supported on IM triggers" },
    })

    // 4. POST /:id/webhooks/:webhookId/test bypasses payloadFilter and coalesce
    mockGetBotWebhookById.mockResolvedValueOnce(
      makeWebhookRow({
        payloadFilter: { match: "all", rules: [{ path: "impossible.field", op: "eq", value: "never" }] },
        coalesce: { windowSec: 3600, keyPath: "id" },
      }),
    )
    mockCreateBotWebhookDelivery.mockResolvedValueOnce({
      inserted: true,
      delivery: makeDeliveryRow({ id: "whd_test_1", status: "pending", dispatchedAtMs: null }),
    })
    mockDispatchBotPrivateInboxEvent.mockResolvedValueOnce({
      outcome: "dispatched",
      event: makeDeliveryRow({ id: "whd_test_1", status: "dispatched" }),
    })
    const testRes = await req.human("POST", "/api/community/bots/bot-1/webhooks/wh-1/test")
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
