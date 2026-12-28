import {
  BUSINESS_SCHEMA_VERSION,
  COMMUNITY_CONTRACT_HEADER,
  DEFAULT_BOT_IM_CONFIG,
  WS_EVENTS,
  type EmailSendApprovalEmbed,
  type StoredBotPrivateInboxEvent,
  type StoredBotWebhook,
} from "@alook/shared"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { ApiEnv } from "../../types"
import {
  createRouteRequester,
  makeApiEnv,
  makeHumanSession,
  makeMockDbServices,
  makeRunnerKeyAuth,
  mockSharedDbQueries,
} from "../route-test-helpers"

const mockDispatchBotPrivateInboxEvent = vi.fn()

vi.mock("../../services/db", () => makeMockDbServices())

const q = vi.hoisted(() => ({
  session: {
    getSessionWithUserByToken: vi.fn(),
  },
  automation: {
    authenticateSdkAccessCode: vi.fn(),
  },
  communityMachine: {
    findActiveAgentRunnerKeyByBearer: vi.fn(),
    getMachineByIdForUser: vi.fn(),
  },
  user: {
    getUserInternal: vi.fn(),
  },
  communityBot: {
    getBotBinding: vi.fn(),
    getBotOwnedBy: vi.fn(),
  },
  communityBotWebhook: {
    listBotWebhooks: vi.fn(),
    createBotWebhook: vi.fn(),
    getBotWebhookById: vi.fn(),
    updateBotWebhook: vi.fn(),
    deleteBotWebhook: vi.fn(),
    deleteBotImReplyRefsByTrigger: vi.fn(async () => undefined),
    getLatestDeliveryForWebhook: vi.fn(),
    allowBotImTriggerSender: vi.fn(),
    updateBotImDaemonStatus: vi.fn(),
    updateEmailSendApprovalDmCardStatus: vi.fn(async () => undefined),
    listBotWebhookDeliveries: vi.fn(),
    createBotWebhookDelivery: vi.fn(),
  },
}))

vi.mock("@alook/shared/db", () => mockSharedDbQueries(q))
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
    q.session.getSessionWithUserByToken.mockResolvedValue(
      makeHumanSession({ sessionId: "sess-1", userId: "owner-1", email: "owner@example.com" }),
    )
    q.communityMachine.findActiveAgentRunnerKeyByBearer.mockResolvedValue(
      makeRunnerKeyAuth({ agentId: "bot-1", userId: "owner-1", machineId: "mach-1" }),
    )
    q.user.getUserInternal.mockResolvedValue({ id: "bot-1", isBot: true, ownerUserId: "owner-1", deletedAt: null })
    q.communityBot.getBotBinding.mockResolvedValue({ botUserId: "bot-1", machineId: "mach-1", isActive: true })
    q.communityBot.getBotOwnedBy.mockResolvedValue({ id: "bot-1", machineId: "mach-1" })
    q.communityMachine.getMachineByIdForUser.mockResolvedValue({
      id: "mach-1",
      displayName: "Work Mac",
      hostname: "work.local",
      status: "online",
    })
    q.communityBotWebhook.getLatestDeliveryForWebhook.mockResolvedValue(null)
  })

  it("enforces bot :id === 'me' on GET /:id/webhooks and owner 404 before body parse on POST", async () => {
    const wrongBot = await req.bot("GET", "/api/community/bots/bot-other/webhooks", { bearer: "crk_runner" })
    expect(wrongBot.status).toBe(403)

    q.communityBotWebhook.listBotWebhooks.mockResolvedValueOnce({ webhooks: [makeWebhookRow()], lastDeliveryByWebhookId: {} })
    const ownBot = await req.bot("GET", "/api/community/bots/me/webhooks", { bearer: "crk_runner" })
    expect(ownBot.status).toBe(200)
    const ownBody = (await ownBot.json()) as { webhooks: Array<{ id: string }> }
    expect(ownBody.webhooks[0]?.id).toBe("wh-1")

    q.communityBot.getBotOwnedBy.mockResolvedValueOnce(null)
    const unownedPost = await req.human("POST", "/api/community/bots/bot-1/webhooks", {
      headers: { "Content-Type": "application/json" },
      rawBody: "{bad-json",
    })
    expect(unownedPost.status).toBe(404)
  })

  it("creates, updates, allows sender, lists deliveries, runs test delivery, and deletes webhooks", async () => {
    q.communityBotWebhook.createBotWebhook.mockImplementationOnce(async (_db, input) => ({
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

    q.communityBotWebhook.getBotWebhookById.mockResolvedValue(makeWebhookRow())
    q.communityBotWebhook.updateBotWebhook.mockResolvedValueOnce(makeWebhookRow({ enabled: false }))
    const updated = await req.human("PATCH", "/api/community/bots/bot-1/webhooks/wh-1", {
      body: { enabled: false },
    })
    expect(updated.status).toBe(200)

    q.communityBotWebhook.allowBotImTriggerSender.mockResolvedValueOnce({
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
    q.communityBotWebhook.listBotWebhookDeliveries.mockResolvedValueOnce([deliveryRow])
    const deliveries = await req.bot("GET", "/api/community/bots/me/webhooks/wh-1/deliveries?limit=999", {
      bearer: "crk_runner",
    })
    expect(deliveries.status).toBe(200)
    expect(q.communityBotWebhook.listBotWebhookDeliveries).toHaveBeenCalledWith(expect.anything(), "owner-1", "bot-1", "wh-1", 50)

    const botTestRes = await req.bot("POST", "/api/community/bots/me/webhooks/wh-1/test", {
      bearer: "crk_runner",
    })
    expect(botTestRes.status).toBe(400)

    const botWithContractTestRes = await req.bot("POST", "/api/community/bots/bot-1/webhooks/wh-1/test", {
      bearer: "crk_runner",
      headers: { [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION) },
    })
    expect(botWithContractTestRes.status).toBe(401)

    q.communityBotWebhook.createBotWebhookDelivery.mockResolvedValueOnce({ delivery: deliveryRow })
    mockDispatchBotPrivateInboxEvent.mockResolvedValueOnce({ outcome: "dispatched", event: deliveryRow })
    const testRes = await req.human("POST", "/api/community/bots/bot-1/webhooks/wh-1/test")
    expect(testRes.status).toBe(200)

    q.communityBotWebhook.deleteBotWebhook.mockResolvedValueOnce(true)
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
    q.communityBotWebhook.getBotWebhookById.mockResolvedValue(wechatRow)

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

    // Disabled WeChat trigger must be rejected with 409 without dispatching im:qr_start to the machine
    wsFetch.mockClear()
    q.communityBotWebhook.getBotWebhookById.mockResolvedValueOnce({ ...wechatRow, enabled: false })
    const disabledStartRes = await req.human("POST", "/api/community/bots/bot-1/webhooks/wh-wx/im-qr", { env })
    expect(disabledStartRes.status).toBe(409)
    await expect(disabledStartRes.json()).resolves.toMatchObject({
      error: { message: "Enable this WeChat trigger before connecting." },
    })
    expect(wsFetch).not.toHaveBeenCalled()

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
    q.communityBotWebhook.listBotWebhooks.mockResolvedValue({ webhooks: [tgRow], lastDeliveryByWebhookId: {} })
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

  it("masks pairingCode and lastDelivery for SDK reads and rejects im-qr and webhook mutations with 403", async () => {
    const tgRow = makeWebhookRow({
      id: "wh-tg",
      provider: "telegram",
      category: "im",
      transport: "cloud_webhook",
      config: {
        ...DEFAULT_BOT_IM_CONFIG,
        accessPolicy: "allowlist",
        pairingCode: "654321",
        pairingExpiresAtMs: Date.now() + 60_000,
      },
    })
    q.communityBotWebhook.listBotWebhooks.mockResolvedValue({
      webhooks: [tgRow],
      lastDeliveryByWebhookId: { "wh-tg": { status: "delivered", createdAt: "2026-12-26T00:00:00.000Z" } },
    })
    const sdkEnv = makeEnv(vi.fn(async () => Response.json({ allowed: true })))
    const sdkHeaders = { Authorization: `Bearer aac_${"c".repeat(64)}`, [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION) }
    q.automation.authenticateSdkAccessCode.mockResolvedValueOnce({
      codeId: "code_ro",
      userId: "owner-1",
      email: "owner@example.test",
      name: "Owner",
      discriminator: "0001",
      expiresAt: null,
      canRead: true,
      canWrite: true,
    })
    const sdkListRes = await req.raw("GET", "/api/community/bots/bot-1/webhooks", { headers: sdkHeaders, env: sdkEnv })
    expect(sdkListRes.status).toBe(200)
    await expect(sdkListRes.json()).resolves.toMatchObject({
      webhooks: [{ id: "wh-tg", pairingCode: null, pairingExpiresAt: null, lastDelivery: null }],
    })
    const qrRes = await req.raw("GET", "/api/community/bots/bot-1/webhooks/wh-tg/im-qr", { headers: sdkHeaders, env: sdkEnv })
    expect(qrRes.status).toBe(403)
    const mutateRes = await req.raw("POST", "/api/community/bots/bot-1/webhooks", { headers: sdkHeaders, env: sdkEnv })
    expect(mutateRes.status).toBe(403)
  })

  it("supports payloadFilter and coalesce on webhook create/update/clear, rejects them on IM triggers with 400, and lets /test bypass filters", async () => {
    const payloadFilter = {
      match: "all" as const,
      rules: [{ path: "workflow_run.conclusion", op: "eq" as const, value: "failure" }],
    }
    const coalesce = { windowSec: 90, keyPath: "workflow_run.name" }

    // 1. Create webhook with payloadFilter + coalesce
    q.communityBotWebhook.createBotWebhook.mockImplementationOnce(async (_db, input) => ({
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
    q.communityBotWebhook.getBotWebhookById.mockResolvedValueOnce(makeWebhookRow({ payloadFilter, coalesce }))
    q.communityBotWebhook.updateBotWebhook.mockImplementationOnce(async (_db, _owner, _bot, _id, patch) =>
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

    q.communityBotWebhook.getBotWebhookById.mockResolvedValueOnce(makeWebhookRow({ id: "wh-im", provider: "slack", category: "im" }))
    const imPatchRes = await req.human("PATCH", "/api/community/bots/bot-1/webhooks/wh-im", {
      body: { coalesce },
    })
    expect(imPatchRes.status).toBe(400)

    // 3b. Symmetrically reject IM access settings & allow-sender on webhook triggers (never wipe payloadFilter/coalesce)
    const whImCreateRes = await req.human("POST", "/api/community/bots/bot-1/webhooks", {
      body: { name: "GH Bad IM Field", provider: "github", accessPolicy: "anyone", payloadFilter, coalesce },
    })
    expect(whImCreateRes.status).toBe(400)

    q.communityBotWebhook.getBotWebhookById.mockResolvedValueOnce(makeWebhookRow({ payloadFilter, coalesce }))
    const whImPatchRes = await req.human("PATCH", "/api/community/bots/bot-1/webhooks/wh-1", {
      body: { accessPolicy: "anyone", payloadFilter },
    })
    expect(whImPatchRes.status).toBe(400)
    expect(q.communityBotWebhook.updateBotWebhook).toHaveBeenCalledTimes(1)

    q.communityBotWebhook.allowBotImTriggerSender.mockResolvedValueOnce({ ok: false, code: "not_im" })
    const whAllowSenderRes = await req.human("POST", "/api/community/bots/bot-1/webhooks/wh-1/allow-sender", {
      body: { senderId: "U999" },
    })
    expect(whAllowSenderRes.status).toBe(400)
    await expect(whAllowSenderRes.json()).resolves.toMatchObject({
      error: { code: "invalid_input", message: "Allow-sender is only supported on IM and email triggers" },
    })

    // 4. POST /:id/webhooks/:webhookId/test bypasses payloadFilter and coalesce
    q.communityBotWebhook.getBotWebhookById.mockResolvedValueOnce(
      makeWebhookRow({
        payloadFilter: { match: "all", rules: [{ path: "impossible.field", op: "eq", value: "never" }] },
        coalesce: { windowSec: 3600, keyPath: "id" },
      }),
    )
    q.communityBotWebhook.createBotWebhookDelivery.mockResolvedValueOnce({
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
    q.communityBotWebhook.updateBotWebhook.mockImplementation(async (_db, _owner, _bot, _id, patch: { config?: unknown }) => ({
      ...verifiedWebhook, config: (patch.config as StoredBotWebhook["config"]) ?? verifiedWebhook.config,
    }))

    const createMissingVt = await executeCreateBotWebhook(
      feishuEnv, {} as never, { url: "https://alook.ai/api/community/bots/bot-1/webhooks" }, "owner-1", { id: "bot-1", machineId: null },
      { name: "Feishu", provider: "feishu", feishuAppId: "cli_123", feishuAppSecret: "app_sec", feishuEncryptKey: "enc_only" } as never,
    )
    expect(createMissingVt).toMatchObject({ ok: false, status: 400 })

    const updateFeishu = (feishuEncryptKey: string) => {
      q.communityBotWebhook.updateBotWebhook.mockClear()
      q.communityBotWebhook.getBotWebhookById.mockResolvedValueOnce(verifiedWebhook)
      return executeUpdateBotWebhook(
        feishuEnv, {} as never, { url: "https://alook.ai/api/community/bots/bot-1/webhooks/wh_fs_1" },
        "owner-1", { id: "bot-1", machineId: null }, "wh_fs_1", { feishuEncryptKey },
      )
    }

    expect((await updateFeishu(encryptKey)).ok).toBe(true)
    expect(q.communityBotWebhook.updateBotWebhook).toHaveBeenCalledWith(expect.anything(), "owner-1", "bot-1", "wh_fs_1", expect.objectContaining({ hasConfig: false }))

    expect((await updateFeishu("new-encrypt-key")).ok).toBe(true)
    expect(q.communityBotWebhook.updateBotWebhook).toHaveBeenCalledWith(
      expect.anything(), "owner-1", "bot-1", "wh_fs_1",
      expect.objectContaining({ hasConfig: true, config: expect.objectContaining({ feishuVerifiedAtMs: null }) }),
    )
  })

  it("handles ephemeral Gmail App Password connect (online -> 200 connected, offline -> 409, zero cloud password persistence)", async () => {
    q.session.getSessionWithUserByToken.mockResolvedValue(makeHumanSession({ userId: "owner-1" }))
    q.communityBot.getBotOwnedBy.mockResolvedValue({
      id: "bot-1",
      ownerId: "owner-1",
      machineId: "mach-1",
    })
    q.communityBotWebhook.getBotWebhookById.mockResolvedValue(
      makeWebhookRow({
        id: "wh_gm_1",
        provider: "gmail",
        category: "email",
        transport: "daemon_poll",
      }),
    )
    q.communityBotWebhook.updateBotImDaemonStatus.mockResolvedValue({})

    // Invalid request body & 404 still include Cache-Control: no-store (P0-4)
    const badRes = await req.human("POST", "/api/community/bots/bot-1/triggers/wh_gm_1/email/connect", {
      body: { accountEmail: "bad", appPassword: "short" },
    })
    expect(badRes.status).toBe(400)
    expect(badRes.headers.get("cache-control")).toContain("no-store")

    q.communityBotWebhook.getBotWebhookById.mockResolvedValueOnce(null)
    const missingRes = await req.human("POST", "/api/community/bots/bot-1/triggers/wh_missing/email/connect", {
      body: { accountEmail: "Owner@Example.TEST", appPassword: "ABCD efgh IJKL mnop" },
    })
    expect(missingRes.status).toBe(404)
    expect(missingRes.headers.get("cache-control")).toContain("no-store")

    // Offline machine -> 409 machine_offline immediately with no-store
    q.communityMachine.getMachineByIdForUser.mockResolvedValueOnce({
      id: "mach-1",
      status: "offline",
      displayName: "Mac",
      hostname: "mac.local",
    })
    const offlineRes = await req.human("POST", "/api/community/bots/bot-1/triggers/wh_gm_1/email/connect", {
      body: { accountEmail: "Owner@Example.TEST", appPassword: "ABCD efgh IJKL mnop" },
    })
    expect(offlineRes.status).toBe(409)
    expect(offlineRes.headers.get("cache-control")).toContain("no-store")
    expect(await offlineRes.json()).toMatchObject({ error: { message: "This computer is offline." } })

    // Online machine -> ephemeral pass-through -> 200 connected, zero password in D1/response, no redundant D1 rewrite
    q.communityMachine.getMachineByIdForUser.mockResolvedValueOnce({
      id: "mach-1",
      status: "online",
      displayName: "Mac",
      hostname: "mac.local",
    })
    let forwardedCommand: Record<string, unknown> | null = null
    const wsFetch = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      forwardedCommand = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>
      return Response.json({
        ok: true,
        frame: {
          type: "email:connect_result",
          requestId: forwardedCommand.requestId,
          botId: "bot-1",
          triggerId: "wh_gm_1",
          provider: "gmail",
          ok: true,
          accountEmail: "owner@example.test",
          status: "connected",
        },
      })
    })
    const onlineReq = createRouteRequester(app, SECRET, { token: "tok_wh", makeEnv: () => makeEnv(wsFetch) })
    const okRes = await onlineReq.human("POST", "/api/community/bots/bot-1/triggers/wh_gm_1/email/connect", {
      body: { accountEmail: "Owner@Example.TEST", appPassword: "ABCD\u00A0efgh IJKL mnop" },
    })
    expect(okRes.status).toBe(200)
    expect(okRes.headers.get("cache-control")).toContain("no-store")
    const okText = await okRes.text()
    expect(JSON.parse(okText)).toEqual({ ok: true, accountEmail: "owner@example.test", status: "connected" })
    expect(okText).not.toContain("abcdefghijklmnop")
    expect(forwardedCommand).toMatchObject({
      type: "email:connect",
      botId: "bot-1",
      triggerId: "wh_gm_1",
      provider: "gmail",
      accountEmail: "owner@example.test",
      appPassword: "abcdefghijklmnop",
    })
    expect(q.communityBotWebhook.updateBotImDaemonStatus).not.toHaveBeenCalled()

    // Non-email trigger rejected with 400
    q.communityBotWebhook.getBotWebhookById.mockResolvedValueOnce(
      makeWebhookRow({ id: "wh_gh_1", provider: "github", category: "webhook", transport: "cloud_webhook" }),
    )
    const nonEmailRes = await req.human("POST", "/api/community/bots/bot-1/triggers/wh_gh_1/email/connect", {
      body: { accountEmail: "owner@example.test", appPassword: "abcd efgh ijkl mnop" },
    })
    expect(nonEmailRes.status).toBe(400)

    // Disabled Gmail trigger rejected with 409 trigger_paused without dispatching to machine
    wsFetch.mockClear()
    q.communityBotWebhook.getBotWebhookById.mockResolvedValueOnce(
      makeWebhookRow({
        id: "wh_gm_1",
        provider: "gmail",
        category: "email",
        transport: "daemon_poll",
        enabled: false,
      }),
    )
    const disabledGmailRes = await onlineReq.human("POST", "/api/community/bots/bot-1/triggers/wh_gm_1/email/connect", {
      body: { accountEmail: "owner@example.test", appPassword: "abcd efgh ijkl mnop" },
    })
    expect(disabledGmailRes.status).toBe(409)
    expect(disabledGmailRes.headers.get("cache-control")).toContain("no-store")
    expect(await disabledGmailRes.json()).toMatchObject({
      error: { message: "Enable this Gmail trigger before connecting." },
    })
    expect(wsFetch).not.toHaveBeenCalled()

    // Machine dispatch failure codes (timeout -> 504, unsupported -> 409, unavailable -> 503) and frame error codes (401, 502)
    for (const [resp, expectedStatus] of [
      [{ ok: false, code: "timeout" }, 504],
      [{ ok: false, code: "unsupported" }, 409],
      [{ ok: false, code: "unavailable" }, 503],
      [{ ok: true, frame: { type: "email:connect_result", requestId: "r1", botId: "bot-1", triggerId: "wh_gm_1", provider: "gmail", ok: false, code: "invalid_credentials", error: "bad" } }, 401],
      [{ ok: true, frame: { type: "email:connect_result", requestId: "r2", botId: "bot-1", triggerId: "wh_gm_1", provider: "gmail", ok: false, code: "connection_failed", error: "net" } }, 502],
    ] as const) {
      q.communityMachine.getMachineByIdForUser.mockResolvedValueOnce({ id: "mach-1", status: "online", displayName: "Mac", hostname: "mac.local" })
      const errReq = createRouteRequester(app, SECRET, {
        token: "tok_wh",
        makeEnv: () => makeEnv(vi.fn(async () => Response.json(resp))),
      })
      const r = await errReq.human("POST", "/api/community/bots/bot-1/triggers/wh_gm_1/email/connect", {
        body: { accountEmail: "owner@example.test", appPassword: "abcd efgh ijkl mnop" },
      })
      expect(r.status).toBe(expectedStatus)
    }
  })

  it("enforces owner-only auth and WS-DO dispatch on POST /:id/email-approvals/:approvalId/decide (P0-1)", async () => {
    const digest = "a".repeat(64)
    // Bot caller rejected with 403
    const botRes = await req.bot("POST", "/api/community/bots/bot-1/email-approvals/emap_1/decide", {
      bearer: "crk_runner",
      body: { decision: "approve", digest },
    })
    expect(botRes.status).toBe(403)
    expect(botRes.headers.get("cache-control")).toContain("no-store")

    // Human owner approves -> forwarded via WS-DO -> 200 approved (with messageId DM card sync)
    q.session.getSessionWithUserByToken.mockResolvedValue(makeHumanSession({ userId: "owner-1" }))
    q.communityBot.getBotOwnedBy.mockResolvedValue({ id: "bot-1", ownerId: "owner-1", machineId: "mach-1" })
    q.communityMachine.getMachineByIdForUser.mockResolvedValueOnce({ id: "mach-1", status: "online", displayName: "Mac", hostname: "mac.local" })
    let sentCmd: Record<string, unknown> | null = null
    const wsFetch = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      sentCmd = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>
      return Response.json({
        ok: true,
        frame: {
          type: "email:approve_send_result",
          requestId: sentCmd.requestId,
          botId: "bot-1",
          approvalId: "emap_1",
          ok: true,
          status: "approved",
          messageId: "<approved@example.test>",
          threadId: "th_1",
        },
      })
    })
    const ownerReq = createRouteRequester(app, SECRET, { token: "tok_wh", makeEnv: () => makeEnv(wsFetch) })
    const approveRes = await ownerReq.human("POST", "/api/community/bots/bot-1/email-approvals/emap_1/decide", {
      body: { decision: "approve", digest, messageId: "msg_card_1" },
    })
    expect(approveRes.status).toBe(200)
    expect(approveRes.headers.get("cache-control")).toContain("no-store")
    expect(await approveRes.json()).toEqual({ ok: true, status: "approved", messageId: "<approved@example.test>", threadId: "th_1" })
    expect(q.communityBotWebhook.updateEmailSendApprovalDmCardStatus).toHaveBeenCalledWith(
      expect.anything(),
      "owner-1",
      "bot-1",
      "msg_card_1",
      "emap_1",
      digest,
      "approved",
      "<approved@example.test>",
    )
    expect(sentCmd).toMatchObject({
      type: "email:approve_send",
      botId: "bot-1",
      approvalId: "emap_1",
      decision: "approve",
      digest,
    })

    // Bot not found -> 404; machine offline -> 409; timeout/unavailable/expired/pii_blocked/paused mappings
    q.communityBot.getBotOwnedBy.mockResolvedValueOnce(null)
    const missingBotRes = await req.human("POST", "/api/community/bots/bot-missing/email-approvals/emap_1/decide", {
      body: { decision: "approve", digest },
    })
    expect(missingBotRes.status).toBe(404)

    q.communityMachine.getMachineByIdForUser.mockResolvedValueOnce({ id: "mach-1", status: "offline", displayName: "Mac", hostname: "mac.local" })
    const offDecideRes = await req.human("POST", "/api/community/bots/bot-1/email-approvals/emap_1/decide", {
      body: { decision: "approve", digest },
    })
    expect(offDecideRes.status).toBe(409)

    for (const [resp, expectedStatus, bodyExtra] of [
      [{ ok: false, code: "timeout" }, 504, {}],
      [{ ok: false, code: "unavailable" }, 503, {}],
      [{ ok: true, frame: { type: "email:approve_send_result", requestId: "r1", botId: "bot-1", approvalId: "emap_1", ok: false, code: "expired", error: "Expired" } }, 410, { messageId: "msg_card_exp" }],
      [{ ok: true, frame: { type: "email:approve_send_result", requestId: "r2", botId: "bot-1", approvalId: "emap_1", ok: false, code: "pii_blocked", error: "Blocked" } }, 422, {}],
      [{ ok: true, frame: { type: "email:approve_send_result", requestId: "r3", botId: "bot-1", approvalId: "emap_1", ok: false, code: "trigger_paused", error: "Paused" } }, 409, {}],
    ] as const) {
      q.communityMachine.getMachineByIdForUser.mockResolvedValueOnce({ id: "mach-1", status: "online", displayName: "Mac", hostname: "mac.local" })
      const errReq = createRouteRequester(app, SECRET, {
        token: "tok_wh",
        makeEnv: () => makeEnv(vi.fn(async () => Response.json(resp))),
      })
      const r = await errReq.human("POST", "/api/community/bots/bot-1/email-approvals/emap_1/decide", {
        body: { decision: "approve", digest, ...bodyExtra },
      })
      expect(r.status).toBe(expectedStatus)
    }
    expect(q.communityBotWebhook.updateEmailSendApprovalDmCardStatus).toHaveBeenCalledWith(
      expect.anything(),
      "owner-1",
      "bot-1",
      "msg_card_exp",
      "emap_1",
      digest,
      "expired",
    )

    // Unauthenticated 401 still carries route-level Cache-Control: no-store (P2-2)
    q.session.getSessionWithUserByToken.mockResolvedValueOnce(null)
    const unauthRes = await req.human("POST", "/api/community/bots/bot-1/triggers/wh_gm_1/email/connect", {
      body: { accountEmail: "owner@example.test", appPassword: "abcd efgh ijkl mnop" },
    })
    expect(unauthRes.status).toBe(401)
    expect(unauthRes.headers.get("cache-control")).toContain("no-store")
  })

  it("derives email accessPolicy strictly from readScope on create and downgrade update (P1-2)", async () => {
    q.session.getSessionWithUserByToken.mockResolvedValue(makeHumanSession({ userId: "owner-1" }))
    q.communityBot.getBotOwnedBy.mockResolvedValue({ id: "bot-1", ownerId: "owner-1", machineId: "mach-1" })
    q.communityMachine.getMachineByIdForUser.mockResolvedValue({ id: "mach-1", status: "offline", displayName: "Mac", hostname: "mac.local" })
    q.communityBotWebhook.createBotWebhook.mockImplementation(async (_db: unknown, input: Record<string, unknown>) => ({
      ok: true,
      webhook: makeWebhookRow({
        id: "wh_gm_scope",
        provider: "gmail",
        category: "email",
        transport: "daemon_poll",
        config: input.config as StoredBotWebhook["config"],
      }),
    }))
    const createRes = await req.human("POST", "/api/community/bots/bot-1/webhooks", {
      body: {
        name: "Inbox",
        provider: "gmail",
        readScope: "folder",
        allowedSenders: ["boss@example.test"],
      },
    })
    expect(createRes.status).toBe(201)
    expect(q.communityBotWebhook.createBotWebhook).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        config: expect.objectContaining({ readScope: "folder", accessPolicy: "anyone" }),
      }),
    )

    // Invalid email address in allowedSenders rejected with 400
    const badCreateRes = await req.human("POST", "/api/community/bots/bot-1/webhooks", {
      body: { name: "Inbox", provider: "gmail", allowedSenders: ["not-an-email"] },
    })
    expect(badCreateRes.status).toBe(400)

    q.communityBotWebhook.getBotWebhookById.mockResolvedValue(
      makeWebhookRow({
        id: "wh_gm_scope",
        provider: "gmail",
        category: "email",
        transport: "daemon_poll",
        config: { ...DEFAULT_BOT_IM_CONFIG, readScope: "folder", accessPolicy: "anyone", allowedSenders: ["boss@example.test"] },
      }),
    )
    q.communityBotWebhook.updateBotWebhook.mockImplementation(async (_db: unknown, _o: unknown, _b: unknown, _id: unknown, input: Record<string, unknown>) =>
      makeWebhookRow({
        id: "wh_gm_scope",
        provider: "gmail",
        category: "email",
        transport: "daemon_poll",
        config: input.config as StoredBotWebhook["config"],
      }),
    )
    const patchRes = await req.human("PATCH", "/api/community/bots/bot-1/webhooks/wh_gm_scope", {
      body: {
        readScope: "allowed_senders",
        accountEmail: "owner@example.test",
        folderOrLabel: "Work",
        outboundPolicy: "auto_send",
        allowedSenders: ["boss@example.test", "Boss@Example.TEST", "cto@example.test"],
      },
    })
    expect(patchRes.status).toBe(200)
    expect(q.communityBotWebhook.updateBotWebhook).toHaveBeenCalledWith(
      expect.anything(),
      "owner-1",
      "bot-1",
      "wh_gm_scope",
      expect.objectContaining({
        hasConfig: true,
        config: expect.objectContaining({
          readScope: "allowed_senders",
          accessPolicy: "allowlist",
          accountEmail: "owner@example.test",
          folderOrLabel: "Work",
          outboundPolicy: "auto_send",
          allowedSenders: ["boss@example.test", "cto@example.test"],
        }),
      }),
    )

    // Invalid email in update allowedSenders -> 400
    const badPatchSenders = await req.human("PATCH", "/api/community/bots/bot-1/webhooks/wh_gm_scope", {
      body: { allowedSenders: ["bad-email"] },
    })
    expect(badPatchSenders.status).toBe(400)

    // allow-sender invalid_sender -> 400; success -> 200
    q.communityBotWebhook.allowBotImTriggerSender.mockResolvedValueOnce({ ok: false, code: "invalid_sender" })
    const badAllow = await req.human("POST", "/api/community/bots/bot-1/webhooks/wh_gm_scope/allow-sender", {
      body: { senderId: "not-an-email" },
    })
    expect(badAllow.status).toBe(400)

    q.communityBotWebhook.allowBotImTriggerSender.mockResolvedValueOnce({
      ok: true,
      added: true,
      webhook: makeWebhookRow({ id: "wh_gm_scope", provider: "gmail", category: "email", transport: "daemon_poll" }),
    })
    const okAllow = await req.human("POST", "/api/community/bots/bot-1/webhooks/wh_gm_scope/allow-sender", {
      body: { senderId: "cto@example.test" },
    })
    expect(okAllow.status).toBe(200)

    // P2: reject signingSecret / rotateCredentials on email triggers
    const badRotate = await req.human("PATCH", "/api/community/bots/bot-1/webhooks/wh_gm_scope", {
      body: { rotateCredentials: true },
    })
    expect(badRotate.status).toBe(400)
    const badSecret = await req.human("PATCH", "/api/community/bots/bot-1/webhooks/wh_gm_scope", {
      body: { signingSecret: "whsec_1234567890" },
    })
    expect(badSecret.status).toBe(400)
  })

  it("rotates generated/optional signing secrets and returns 503 when encryption keys are unavailable", async () => {
    const db = {} as Parameters<typeof executeUpdateBotWebhook>[1]
    const bot = { id: "bot-1", machineId: null }
    const urlReq = { url: "https://api.alook.test/api/community/bots/bot-1/webhooks/wh-1" }

    q.communityBotWebhook.getBotWebhookById.mockResolvedValue(makeWebhookRow({ id: "wh-gh", provider: "github" }))
    q.communityBotWebhook.updateBotWebhook.mockImplementation(
      async (_db: unknown, _o: unknown, _b: unknown, id: string, input: Record<string, unknown>) =>
        makeWebhookRow({
          id,
          provider: id === "wh-gen" ? "generic" : "github",
          signingSecretEnc: input.hasSigningSecretEnc ? (input.signingSecretEnc as string | null) : "v1:aa:bb",
        }),
    )

    const rotatedGh = await executeUpdateBotWebhook(
      makeEnv(),
      db,
      urlReq,
      "owner-1",
      bot,
      "wh-gh",
      { rotateCredentials: true },
    )
    expect(rotatedGh.ok).toBe(true)
    if (rotatedGh.ok) {
      expect(rotatedGh.webhookUrl).toContain("/api/webhooks/bot/")
      expect(rotatedGh.signingSecret).toBeTruthy()
    }

    q.communityBotWebhook.getBotWebhookById.mockResolvedValue(
      makeWebhookRow({ id: "wh-gen", provider: "generic", signingSecretEnc: null }),
    )
    const enabledSecret = await executeUpdateBotWebhook(
      makeEnv(),
      db,
      urlReq,
      "owner-1",
      bot,
      "wh-gen",
      { requireSecret: true },
    )
    expect(enabledSecret.ok).toBe(true)
    if (enabledSecret.ok) expect(enabledSecret.signingSecret).toBeTruthy()

    const noKeyEnv = makeEnv(undefined, { ENCRYPTION_KEY: "", BETTER_AUTH_SECRET: "" })
    const failedSecret = await executeUpdateBotWebhook(
      noKeyEnv,
      db,
      urlReq,
      "owner-1",
      bot,
      "wh-gen",
      { requireSecret: true },
    )
    expect(failedSecret).toEqual({
      ok: false,
      status: 503,
      error: "webhook signing secret service unavailable",
    })

    const failedCreds = await executeCreateBotWebhook(noKeyEnv, db, urlReq, "owner-1", bot, {
      name: "Feishu",
      provider: "feishu",
      instruction: "",
      feishuAppId: "cli_1",
      feishuAppSecret: "sec_1",
      feishuVerificationToken: "vt_1",
    })
    expect(failedCreds).toEqual({
      ok: false,
      status: 503,
      error: "credential encryption service unavailable",
    })

    // Feishu validation errors + successful outbound creds & external signingSecret create
    expect(
      await executeCreateBotWebhook(makeEnv(), db, urlReq, "owner-1", bot, {
        name: "Feishu",
        provider: "feishu",
        instruction: "",
        feishuAppId: "cli_1",
      }),
    ).toEqual({ ok: false, status: 400, error: "Feishu App ID and App Secret are required" })
    expect(
      await executeCreateBotWebhook(makeEnv(), db, urlReq, "owner-1", bot, {
        name: "Feishu",
        provider: "feishu",
        instruction: "",
        feishuAppId: "cli_1",
        feishuAppSecret: "sec_1",
      }),
    ).toEqual({
      ok: false,
      status: 400,
      error: "Feishu Encrypt Key or Verification Token is required",
    })

    q.communityBotWebhook.createBotWebhook.mockImplementation(
      async (_db: unknown, input: Record<string, unknown>) => ({
        ok: true as const,
        webhook: makeWebhookRow({
          provider: input.provider as StoredBotWebhook["provider"],
          category: input.category as StoredBotWebhook["category"],
          signingSecretEnc: input.signingSecretEnc as string | null,
          outboundCredsEnc: input.outboundCredsEnc as string | null,
        }),
      }),
    )
    const createdFeishu = await executeCreateBotWebhook(makeEnv(), db, urlReq, "owner-1", bot, {
      name: "Feishu",
      provider: "feishu",
      instruction: "",
      feishuAppId: "cli_1",
      feishuAppSecret: "sec_1",
      feishuVerificationToken: "vt_1",
    })
    expect(createdFeishu.ok).toBe(true)
    const createdStripe = await executeCreateBotWebhook(makeEnv(), db, urlReq, "owner-1", bot, {
      name: "Stripe",
      provider: "stripe",
      instruction: "",
      signingSecret: "whsec_stripe_123456",
    })
    expect(createdStripe.ok).toBe(true)

    // Generic signingSecret update, optional clear, and rotate with requireSecret=false
    q.communityBotWebhook.getBotWebhookById.mockResolvedValue(
      makeWebhookRow({ id: "wh-gen", provider: "generic", signingSecretEnc: "v1:aa:bb" }),
    )
    expect(
      (await executeUpdateBotWebhook(makeEnv(), db, urlReq, "owner-1", bot, "wh-gen", {
        signingSecret: "custom_secret_123456",
      })).ok,
    ).toBe(true)
    expect(
      await executeUpdateBotWebhook(noKeyEnv, db, urlReq, "owner-1", bot, "wh-gen", {
        signingSecret: "custom_secret_123456",
      }),
    ).toEqual({ ok: false, status: 503, error: "webhook signing secret service unavailable" })
    const cleared = await executeUpdateBotWebhook(makeEnv(), db, urlReq, "owner-1", bot, "wh-gen", {
      requireSecret: false,
    })
    expect(cleared.ok && cleared.signingSecret).toBeNull()
    const rotatedNoSecret = await executeUpdateBotWebhook(
      makeEnv(),
      db,
      urlReq,
      "owner-1",
      bot,
      "wh-gen",
      { rotateCredentials: true, requireSecret: false },
    )
    expect(rotatedNoSecret.ok && rotatedNoSecret.signingSecret).toBeNull()

    // Slack updates (pairing regen, allowlist pairing, signingSecret, botToken, rotate + 503s)
    q.communityBotWebhook.getBotWebhookById.mockResolvedValue(
      makeWebhookRow({
        id: "wh-sl",
        provider: "slack",
        category: "im",
        config: { ...DEFAULT_BOT_IM_CONFIG, accessPolicy: "anyone", allowedSenders: [] },
      }),
    )
    const slackUpdated = await executeUpdateBotWebhook(makeEnv(), db, urlReq, "owner-1", bot, "wh-sl", {
      accessPolicy: "allowlist",
      signingSecret: "slack_signing_secret_1234",
      botToken: "xoxb-updated-token",
      rotateCredentials: true,
    })
    expect(slackUpdated.ok).toBe(true)
    const slackRegen = await executeUpdateBotWebhook(makeEnv(), db, urlReq, "owner-1", bot, "wh-sl", {
      regeneratePairingCode: true,
    })
    expect(slackRegen.ok).toBe(true)
    expect(
      await executeUpdateBotWebhook(noKeyEnv, db, urlReq, "owner-1", bot, "wh-sl", {
        signingSecret: "slack_signing_secret_1234",
      }),
    ).toEqual({ ok: false, status: 503, error: "webhook signing secret service unavailable" })
    expect(
      await executeUpdateBotWebhook(noKeyEnv, db, urlReq, "owner-1", bot, "wh-sl", {
        botToken: "xoxb-updated-token",
      }),
    ).toEqual({ ok: false, status: 503, error: "credential encryption service unavailable" })

    // Feishu rotation
    q.communityBotWebhook.getBotWebhookById.mockResolvedValue(
      makeWebhookRow({
        id: "wh-fs",
        provider: "feishu",
        category: "im",
        config: { ...DEFAULT_BOT_IM_CONFIG, feishuAppId: "cli_1", feishuVerifiedAtMs: 1234 },
      }),
    )
    expect(
      (await executeUpdateBotWebhook(makeEnv(), db, urlReq, "owner-1", bot, "wh-fs", {
        rotateCredentials: true,
      })).ok,
    ).toBe(true)

    // Telegram update re-registration (success + 503 encryption failure)
    q.communityBotWebhook.getBotWebhookById.mockResolvedValue(
      makeWebhookRow({ id: "wh-tg", provider: "telegram", category: "im" }),
    )
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input)
      if (url.endsWith("/getMe")) {
        return new Response(JSON.stringify({ ok: true, result: { username: "alook_tg_bot" } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        })
      }
      return new Response(JSON.stringify({ ok: true, result: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    })
    try {
      const tgOk = await executeUpdateBotWebhook(makeEnv(), db, urlReq, "owner-1", bot, "wh-tg", {
        botToken: "123456:telegram-bot-token",
      })
      expect(tgOk.ok).toBe(true)
      const tgFail = await executeUpdateBotWebhook(noKeyEnv, db, urlReq, "owner-1", bot, "wh-tg", {
        botToken: "123456:telegram-bot-token",
      })
      expect(tgFail).toEqual({
        ok: false,
        status: 503,
        error: "credential encryption service unavailable",
      })
    } finally {
      fetchSpy.mockRestore()
    }
  })

  it("revokes Cloud IM replyRefs when access narrows and blocks pairing regen outside empty allowlist", async () => {
    const db = {} as never
    const bot = { id: "bot-1", machineId: "mach-1" }
    const urlReq = new Request("https://alook.ai/api/community/bots/bot-1/webhooks/wh-sl")
    const updatedConfigs: Array<Record<string, unknown> | undefined> = []
    q.communityBotWebhook.updateBotWebhook.mockImplementation(
      async (
        _db: unknown,
        _owner: string,
        _botId: string,
        _id: string,
        patch: { config?: Record<string, unknown> },
      ) => {
        updatedConfigs.push(patch.config)
        return makeWebhookRow({
          id: "wh-sl",
          provider: "slack",
          category: "im",
          config: (patch.config as StoredBotWebhook["config"] | undefined) ?? { ...DEFAULT_BOT_IM_CONFIG },
        })
      },
    )

    // 1. Narrowing anyone -> allowlist revokes all replyRefs and issues pairing code when allowlist is empty
    q.communityBotWebhook.getBotWebhookById.mockResolvedValueOnce(
      makeWebhookRow({
        id: "wh-sl",
        provider: "slack",
        category: "im",
        config: { ...DEFAULT_BOT_IM_CONFIG, accessPolicy: "anyone", allowedSenders: [] },
      }),
    )
    const narrowedRes = await executeUpdateBotWebhook(makeEnv(), db, urlReq, "owner-1", bot, "wh-sl", {
      accessPolicy: "allowlist",
    })
    expect(narrowedRes.ok).toBe(true)
    expect(q.communityBotWebhook.deleteBotImReplyRefsByTrigger).toHaveBeenCalledTimes(1)
    expect(q.communityBotWebhook.deleteBotImReplyRefsByTrigger).toHaveBeenCalledWith(db, "wh-sl")
    expect(updatedConfigs.at(-1)?.pairingCode).toMatch(/^\d{6}$/)

    // 2. Removing a sender from allowlist revokes replyRefs; adding one does not
    q.communityBotWebhook.getBotWebhookById.mockResolvedValueOnce(
      makeWebhookRow({
        id: "wh-sl",
        provider: "slack",
        category: "im",
        config: { ...DEFAULT_BOT_IM_CONFIG, accessPolicy: "allowlist", allowedSenders: ["U_A", "U_B"] },
      }),
    )
    await executeUpdateBotWebhook(makeEnv(), db, urlReq, "owner-1", bot, "wh-sl", {
      allowedSenders: ["U_A"],
    })
    expect(q.communityBotWebhook.deleteBotImReplyRefsByTrigger).toHaveBeenCalledTimes(2)

    q.communityBotWebhook.getBotWebhookById.mockResolvedValueOnce(
      makeWebhookRow({
        id: "wh-sl",
        provider: "slack",
        category: "im",
        config: { ...DEFAULT_BOT_IM_CONFIG, accessPolicy: "allowlist", allowedSenders: ["U_A"] },
      }),
    )
    await executeUpdateBotWebhook(makeEnv(), db, urlReq, "owner-1", bot, "wh-sl", {
      allowedSenders: ["U_A", "U_C"],
    })
    expect(q.communityBotWebhook.deleteBotImReplyRefsByTrigger).toHaveBeenCalledTimes(2)

    // 3. regeneratePairingCode cannot activate a pairing code when allowedSenders is non-empty or policy is anyone
    q.communityBotWebhook.getBotWebhookById.mockResolvedValueOnce(
      makeWebhookRow({
        id: "wh-sl",
        provider: "slack",
        category: "im",
        config: {
          ...DEFAULT_BOT_IM_CONFIG,
          accessPolicy: "allowlist",
          allowedSenders: ["U_A"],
          pairingCode: "123456",
          pairingExpiresAtMs: Date.now() + 60_000,
        },
      }),
    )
    const blockedRegen = await executeUpdateBotWebhook(makeEnv(), db, urlReq, "owner-1", bot, "wh-sl", {
      regeneratePairingCode: true,
    })
    expect(blockedRegen.ok).toBe(true)
    expect(updatedConfigs.at(-1)?.pairingCode).toBeNull()

    // 4. regeneratePairingCode still issues a fresh code when allowlist is empty
    q.communityBotWebhook.getBotWebhookById.mockResolvedValueOnce(
      makeWebhookRow({
        id: "wh-sl",
        provider: "slack",
        category: "im",
        config: { ...DEFAULT_BOT_IM_CONFIG, accessPolicy: "allowlist", allowedSenders: [] },
      }),
    )
    const allowedRegen = await executeUpdateBotWebhook(makeEnv(), db, urlReq, "owner-1", bot, "wh-sl", {
      regeneratePairingCode: true,
    })
    expect(allowedRegen.ok).toBe(true)
    expect(updatedConfigs.at(-1)?.pairingCode).toMatch(/^\d{6}$/)
  })

  it("broadcasts MESSAGE_UPDATED with emailSendApproval on email-approvals decide (approved & expired)", async () => {
    const bot = { id: "bot-1", ownerUserId: "owner-1", machineId: "mach-1" }
    q.session.getSessionWithUserByToken.mockResolvedValue(makeHumanSession({ userId: "owner-1" }))
    q.communityBot.getBotOwnedBy.mockResolvedValue(bot)
    q.communityMachine.getMachineByIdForUser.mockResolvedValue({
      id: "mach-1",
      status: "online",
    })
    const makeEmbed = (status: EmailSendApprovalEmbed["status"]): EmailSendApprovalEmbed => ({
      kind: "email_send_approval",
      approvalId: "emap_1",
      triggerId: "tr_email_1",
      accountEmail: "bot@example.com",
      botId: "bot-1",
      digest: "a".repeat(64),
      status,
      expiresAt: "2026-12-28T12:00:00.000Z",
      decidedAt: "2026-12-28T11:00:00.000Z",
      summary: {
        to: ["to@example.com"],
        cc: [],
        bcc: [],
        subject: "Hi",
        attachmentCount: 0,
        attachments: [],
        snippet: "Hello",
        bodyTruncated: false,
        bodyCharLength: 5,
      },
    })

    const wsPayloads: Array<{ url: string; body: unknown }> = []
    const envApproved = makeEnv(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
      const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : null
      wsPayloads.push({ url, body })
      if (body?.type === "email:approve_send") {
        return Response.json({
          ok: true,
          frame: {
            type: "email:approve_send_result",
            requestId: body.requestId,
            botId: "bot-1",
            approvalId: "emap_1",
            ok: true,
            status: "approved",
            messageId: "<gmail_1@example.test>",
          },
        })
      }
      return Response.json({ sent: 1 })
    })
    const approvedEmbed = makeEmbed("approved")
    q.communityBotWebhook.updateEmailSendApprovalDmCardStatus.mockResolvedValueOnce({
      channelId: "dm_owner_bot",
      embed: approvedEmbed,
    } as never)
    const approveRes = await req.human("POST", "/api/community/bots/bot-1/email-approvals/emap_1/decide", {
      body: { decision: "approve", digest: "a".repeat(64), messageId: "msg_card_1" },
      env: envApproved,
    })
    expect(approveRes.status).toBe(200)
    expect(wsPayloads.map((p) => p.body)).toContainEqual(
      expect.objectContaining({
        type: WS_EVENTS.MESSAGE_UPDATED,
        channelId: "dm_owner_bot",
        messageId: "msg_card_1",
        emailSendApproval: approvedEmbed,
      }),
    )

    wsPayloads.length = 0
    const envExpired = makeEnv(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
      const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : null
      wsPayloads.push({ url, body })
      if (body?.type === "email:approve_send") {
        return Response.json({
          ok: true,
          frame: {
            type: "email:approve_send_result",
            requestId: body.requestId,
            botId: "bot-1",
            approvalId: "emap_1",
            ok: false,
            code: "expired",
            error: "Approval expired",
          },
        })
      }
      return Response.json({ sent: 1 })
    })
    const expiredEmbed = makeEmbed("expired")
    q.communityBotWebhook.updateEmailSendApprovalDmCardStatus.mockResolvedValueOnce({
      channelId: "dm_owner_bot",
      embed: expiredEmbed,
    } as never)
    const expRes = await req.human("POST", "/api/community/bots/bot-1/email-approvals/emap_1/decide", {
      body: { decision: "approve", digest: "a".repeat(64), messageId: "msg_card_1" },
      env: envExpired,
    })
    expect(expRes.status).toBe(410)
    expect(wsPayloads.map((p) => p.body)).toContainEqual(
      expect.objectContaining({
        type: WS_EVENTS.MESSAGE_UPDATED,
        channelId: "dm_owner_bot",
        messageId: "msg_card_1",
        emailSendApproval: expiredEmbed,
      }),
    )

    // Transient D1 error while persisting DM card status does not fail HTTP 200 or emit MESSAGE_UPDATED
    wsPayloads.length = 0
    q.communityBotWebhook.updateEmailSendApprovalDmCardStatus.mockRejectedValueOnce(
      new Error("d1 transient"),
    )
    const resilientRes = await req.human(
      "POST",
      "/api/community/bots/bot-1/email-approvals/emap_1/decide",
      {
        body: { decision: "approve", digest: "a".repeat(64), messageId: "msg_card_1" },
        env: envApproved,
      },
    )
    expect(resilientRes.status).toBe(200)
    expect(
      wsPayloads.filter((p) => (p.body as { type?: string } | null)?.type === WS_EVENTS.MESSAGE_UPDATED),
    ).toEqual([])
  })
})
