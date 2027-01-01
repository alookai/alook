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
  makeSampleOwnerAuth,
  mockSharedDbQueries,
} from "../route-test-helpers"

const mockDispatchBotPrivateInboxEvent = vi.fn()

vi.mock("../../services/db", () => makeMockDbServices())

const q = vi.hoisted(() => ({
  session: { getSessionWithUserByToken: vi.fn() },
  automation: { authenticateSdkAccessCode: vi.fn() },
  communityMachine: {
    findActiveAgentRunnerKeyByBearer: vi.fn(),
    getMachineByIdForUser: vi.fn(),
  },
  user: { getUserInternal: vi.fn() },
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
  const actual = await vi.importActual<typeof import("@alook/shared/bot-private-inbox-dispatch")>(
    "@alook/shared/bot-private-inbox-dispatch",
  )
  return {
    ...actual,
    dispatchBotPrivateInboxEvent: (...args: unknown[]) => mockDispatchBotPrivateInboxEvent(...args),
  }
})

import { app } from "../../app"
import { encryptOutboundImCreds } from "../../services/bot-im-control"
import { encryptBotWebhookSecret } from "../../services/bot-webhook-crypto"
import { executeCreateBotWebhook, executeUpdateBotWebhook } from "../../services/bot-webhook-mutations"

const SECRET = "bots-webhooks-test-secret"
const ENCRYPTION_KEY = "bots-webhooks-enc-key-32-bytes-ok"
const WH_PATH = "/api/community/bots/bot-1/webhooks"
const EMAIL_DECIDE_PATH = "/api/community/bots/bot-1/email-approvals/emap_1/decide"
const SIGNING_SECRET_503 = { ok: false, status: 503, error: "webhook signing secret service unavailable" }
const CREDS_ENC_503 = { ok: false, status: 503, error: "credential encryption service unavailable" }
const VALID_EMAIL_CONNECT = { accountEmail: "owner@example.test", appPassword: "abcd efgh ijkl mnop" }
const MOCK_DB = {} as never

const makeEnv = (
  wsFetch?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>,
  extra: Partial<ApiEnv> = {},
) => makeApiEnv(SECRET, { wsFetch, overrides: { ENCRYPTION_KEY, ...extra } })
const req = createRouteRequester(app, SECRET, { token: "tok_wh", makeEnv })

const postWh = (body: unknown, opts: { env?: ApiEnv } = {}) => req.human("POST", WH_PATH, { body, ...opts })
const patchWh = (id: string, body: unknown, opts: { env?: ApiEnv } = {}) =>
  req.human("PATCH", `${WH_PATH}/${id}`, { body, ...opts })
const allowSender = (id: string, senderId: string) =>
  req.human("POST", `${WH_PATH}/${id}/allow-sender`, { body: { senderId } })
const connectEmail = (
  body: Record<string, unknown> = VALID_EMAIL_CONNECT,
  opts: { env?: ApiEnv; triggerId?: string } = {},
) =>
  req.human("POST", `/api/community/bots/bot-1/triggers/${opts.triggerId ?? "wh_gm_1"}/email/connect`, {
    body,
    ...(opts.env ? { env: opts.env } : {}),
  })
const decideEmail = (body: Record<string, unknown>, env?: ApiEnv) =>
  req.human("POST", EMAIL_DECIDE_PATH, { body, ...(env ? { env } : {}) })

function expectNoStoreStatus(res: Response, status: number) {
  expect(res.status).toBe(status)
  expect(res.headers.get("cache-control")).toContain("no-store")
}

async function expectJsonMatch(res: Response, status: number, match: Record<string, unknown>) {
  expect(res.status).toBe(status)
  await expect(res.json()).resolves.toMatchObject(match)
}

const makeMachine = (status: "online" | "offline" = "online") => ({
  id: "mach-1",
  displayName: "Work Mac",
  hostname: "work.local",
  status,
})

const makeStaticWsEnv = (payload: unknown) => makeEnv(vi.fn(async () => Response.json(payload)))

const makeEmailFrame = (type: string, extra: Record<string, unknown>) => ({
  ok: true,
  frame: { type, botId: "bot-1", ...extra },
})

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

function makeImRow(
  provider: StoredBotWebhook["provider"],
  overrides: Partial<StoredBotWebhook> = {},
  configOverrides: Partial<StoredBotWebhook["config"]> = {},
): StoredBotWebhook {
  return makeWebhookRow({
    provider,
    category: "im",
    ...overrides,
    config: { ...DEFAULT_BOT_IM_CONFIG, ...configOverrides },
  })
}

function makeEmailRow(
  overrides: Partial<StoredBotWebhook> = {},
  configOverrides: Partial<StoredBotWebhook["config"]> = {},
): StoredBotWebhook {
  return makeWebhookRow({
    id: "wh_gm_1",
    provider: "gmail",
    category: "email",
    transport: "daemon_poll",
    ...overrides,
    config: { ...DEFAULT_BOT_IM_CONFIG, ...configOverrides },
  })
}

const execCreate = (input: Parameters<typeof executeCreateBotWebhook>[5], env: ApiEnv = makeEnv()) =>
  executeCreateBotWebhook(
    env,
    MOCK_DB,
    { url: `https://alook.ai${WH_PATH}` },
    "owner-1",
    { id: "bot-1", machineId: null },
    input,
  )

const execUpdate = (
  id: string,
  patch: Parameters<typeof executeUpdateBotWebhook>[6],
  opts: { env?: ApiEnv; machineId?: string | null } = {},
) =>
  executeUpdateBotWebhook(
    opts.env ?? makeEnv(),
    MOCK_DB,
    { url: `https://alook.ai${WH_PATH}/${id}` },
    "owner-1",
    { id: "bot-1", machineId: opts.machineId ?? null },
    id,
    patch,
  )

function makeEmailApprovalEmbed(status: EmailSendApprovalEmbed["status"]): EmailSendApprovalEmbed {
  return {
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
  }
}

function makeApproveSendEnv(
  frame: Record<string, unknown>,
  wsPayloads: Array<{ url: string; body: Record<string, unknown> | null }>,
) {
  return makeEnv(async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
    const body = typeof init?.body === "string"
      ? (JSON.parse(init.body) as Record<string, unknown>)
      : null
    wsPayloads.push({ url, body })
    if (body?.type === "email:approve_send") {
      return Response.json(
        makeEmailFrame("email:approve_send_result", { requestId: body.requestId, approvalId: "emap_1", ...frame }),
      )
    }
    return Response.json({ sent: 1 })
  })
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
    q.communityBot.getBotOwnedBy.mockResolvedValue({
      id: "bot-1",
      ownerId: "owner-1",
      ownerUserId: "owner-1",
      machineId: "mach-1",
    })
    q.communityMachine.getMachineByIdForUser.mockResolvedValue(makeMachine("online"))
    q.communityBotWebhook.getLatestDeliveryForWebhook.mockResolvedValue(null)
  })

  it("enforces bot :id === 'me' on GET /:id/webhooks and owner 404 before body parse on POST", async () => {
    const wrongBot = await req.bot("GET", "/api/community/bots/bot-other/webhooks", { bearer: "crk_runner" })
    expect(wrongBot.status).toBe(403)

    q.communityBotWebhook.listBotWebhooks.mockResolvedValueOnce({
      webhooks: [makeWebhookRow()],
      lastDeliveryByWebhookId: {},
    })
    const ownBot = await req.bot("GET", "/api/community/bots/me/webhooks", { bearer: "crk_runner" })
    expect(ownBot.status).toBe(200)
    const ownBody = (await ownBot.json()) as { webhooks: Array<{ id: string }> }
    expect(ownBody.webhooks[0]?.id).toBe("wh-1")

    q.communityBot.getBotOwnedBy.mockResolvedValueOnce(null)
    const unownedPost = await req.human("POST", WH_PATH, {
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

    const created = await postWh({ name: "GitHub PRs", provider: "github", instruction: "Summarize PRs" })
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
    expect((await patchWh("wh-1", { enabled: false })).status).toBe(200)

    q.communityBotWebhook.allowBotImTriggerSender.mockResolvedValueOnce({
      ok: true,
      added: true,
      normalizedSenderId: "U123",
      webhook: makeImRow("slack", {}, { allowedSenders: ["U123"] }),
    })
    await expectJsonMatch(await allowSender("wh-1", "U123"), 200, { added: true })

    const deliveryRow = makeDeliveryRow()
    q.communityBotWebhook.listBotWebhookDeliveries.mockResolvedValueOnce([deliveryRow])
    const deliveries = await req.bot("GET", "/api/community/bots/me/webhooks/wh-1/deliveries?limit=999", {
      bearer: "crk_runner",
    })
    expect(deliveries.status).toBe(200)
    expect(q.communityBotWebhook.listBotWebhookDeliveries).toHaveBeenCalledWith(
      expect.anything(),
      "owner-1",
      "bot-1",
      "wh-1",
      50,
    )

    const botTestRes = await req.bot("POST", "/api/community/bots/me/webhooks/wh-1/test", { bearer: "crk_runner" })
    expect(botTestRes.status).toBe(400)

    const botWithContractTestRes = await req.bot("POST", `${WH_PATH}/wh-1/test`, {
      bearer: "crk_runner",
      headers: { [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION) },
    })
    expect(botWithContractTestRes.status).toBe(401)

    q.communityBotWebhook.createBotWebhookDelivery.mockResolvedValueOnce({ delivery: deliveryRow })
    mockDispatchBotPrivateInboxEvent.mockResolvedValueOnce({ outcome: "dispatched", event: deliveryRow })
    expect((await req.human("POST", `${WH_PATH}/wh-1/test`)).status).toBe(200)

    q.communityBotWebhook.deleteBotWebhook.mockResolvedValueOnce(true)
    const deleted = await req.human("DELETE", `${WH_PATH}/wh-1`)
    expect(deleted.status).toBe(200)
    await expect(deleted.json()).resolves.toEqual({ deleted: true })
  })

  it("handles GET/POST im-qr for WeChat daemon triggers", async () => {
    const wechatRow = makeImRow(
      "wechat",
      { id: "wh-wx", transport: "daemon_poll" },
      { daemonStatus: "scan_required" },
    )
    q.communityBotWebhook.getBotWebhookById.mockResolvedValue(wechatRow)

    const qrBase = {
      sessionId: "qr-sess-1",
      qrUrl: "https://wx.example/qr/1",
      expiresAt: "2099-01-01T00:00:00.000Z",
    }
    const wsFetch = vi.fn(async (input: string | URL | Request) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url)
      if (url.pathname.endsWith("/im")) {
        return Response.json({ ok: true, frame: { status: "pending", ...qrBase } })
      }
      return Response.json({ state: { qrStatus: "pending", ...qrBase, botAccountLabel: null, error: null } })
    })
    const env = makeEnv(wsFetch)

    await expectJsonMatch(await req.human("POST", `${WH_PATH}/wh-wx/im-qr`, { env }), 200, {
      sessionId: "qr-sess-1",
      status: "pending",
    })

    // Disabled WeChat trigger must be rejected with 409 without dispatching im:qr_start to the machine
    wsFetch.mockClear()
    q.communityBotWebhook.getBotWebhookById.mockResolvedValueOnce({ ...wechatRow, enabled: false })
    await expectJsonMatch(await req.human("POST", `${WH_PATH}/wh-wx/im-qr`, { env }), 409, {
      error: { message: "Enable this WeChat trigger before connecting." },
    })
    expect(wsFetch).not.toHaveBeenCalled()

    await expectJsonMatch(
      await req.bot("GET", "/api/community/bots/me/webhooks/wh-wx/im-qr", { bearer: "crk_runner", env }),
      200,
      { triggerId: "wh-wx", qrStatus: "pending", sessionId: null, qrUrl: null, expiresAt: null },
    )

    await expectJsonMatch(await req.human("GET", `${WH_PATH}/wh-wx/im-qr`, { env }), 200, {
      triggerId: "wh-wx",
      qrStatus: "pending",
      sessionId: "qr-sess-1",
      qrUrl: "https://wx.example/qr/1",
    })

    // RedTeam #7: bot runner listing webhooks receives redacted pairingCode / pairingExpiresAt
    const tgRow = makeImRow(
      "telegram",
      { id: "wh-tg" },
      { accessPolicy: "allowlist", allowedSenders: [], pairingCode: "654321", pairingExpiresAtMs: Date.now() + 60_000 },
    )
    q.communityBotWebhook.listBotWebhooks.mockResolvedValue({ webhooks: [tgRow], lastDeliveryByWebhookId: {} })
    await expectJsonMatch(
      await req.bot("GET", "/api/community/bots/me/webhooks", { bearer: "crk_runner", env }),
      200,
      { webhooks: [{ id: "wh-tg", pairingCode: null, pairingExpiresAt: null }] },
    )
    await expectJsonMatch(await req.human("GET", WH_PATH, { env }), 200, {
      webhooks: [{ id: "wh-tg", pairingCode: "654321" }],
    })
  })

  it("masks pairingCode and lastDelivery for SDK reads and rejects im-qr and webhook mutations with 403", async () => {
    const tgRow = makeImRow(
      "telegram",
      { id: "wh-tg" },
      { accessPolicy: "allowlist", pairingCode: "654321", pairingExpiresAtMs: Date.now() + 60_000 },
    )
    q.communityBotWebhook.listBotWebhooks.mockResolvedValue({
      webhooks: [tgRow],
      lastDeliveryByWebhookId: { "wh-tg": { status: "delivered", createdAt: "2026-12-26T00:00:00.000Z" } },
    })
    const sdkEnv = makeStaticWsEnv({ allowed: true })
    const sdkHeaders = {
      Authorization: `Bearer aac_${"c".repeat(64)}`,
      [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
    }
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
    await expectJsonMatch(await req.raw("GET", WH_PATH, { headers: sdkHeaders, env: sdkEnv }), 200, {
      webhooks: [{ id: "wh-tg", pairingCode: null, pairingExpiresAt: null, lastDelivery: null }],
    })
    expect((await req.raw("GET", `${WH_PATH}/wh-tg/im-qr`, { headers: sdkHeaders, env: sdkEnv })).status).toBe(403)
    expect((await req.raw("POST", WH_PATH, { headers: sdkHeaders, env: sdkEnv })).status).toBe(403)
  })

  it(
    "supports payloadFilter and coalesce on webhook create/update/clear, "
      + "rejects them on IM triggers with 400, and lets /test bypass filters",
    async () => {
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
      await expectJsonMatch(
        await postWh({ name: "CI Failures", provider: "github", payloadFilter, coalesce }),
        201,
        { webhook: { payloadFilter, coalesce } },
      )

      // 2. PATCH updating ONLY payloadFilter (clearing with null) preserves coalesce
      q.communityBotWebhook.getBotWebhookById.mockResolvedValueOnce(makeWebhookRow({ payloadFilter, coalesce }))
      q.communityBotWebhook.updateBotWebhook.mockImplementationOnce(async (_db, _owner, _bot, _id, patch) =>
        makeWebhookRow({
          payloadFilter: patch.runtimeConfig?.payloadFilter ?? null,
          coalesce: patch.runtimeConfig?.coalesce ?? null,
        }),
      )
      await expectJsonMatch(await patchWh("wh-1", { payloadFilter: null }), 200, {
        webhook: { payloadFilter: null, coalesce },
      })

      // 3. Reject non-null payloadFilter or coalesce on IM triggers (POST & PATCH) with 400
      expect(
        (await postWh({ name: "TG Bot", provider: "telegram", botToken: "123456:ABC-DEF", payloadFilter })).status,
      ).toBe(400)

      q.communityBotWebhook.getBotWebhookById.mockResolvedValueOnce(makeImRow("slack", { id: "wh-im" }))
      expect((await patchWh("wh-im", { coalesce })).status).toBe(400)

      // 3b. Symmetrically reject IM access settings & allow-sender on webhook triggers
      const badImFieldRes = await postWh({
        name: "GH Bad IM Field",
        provider: "github",
        accessPolicy: "anyone",
        payloadFilter,
        coalesce,
      })
      expect(badImFieldRes.status).toBe(400)

      q.communityBotWebhook.getBotWebhookById.mockResolvedValueOnce(makeWebhookRow({ payloadFilter, coalesce }))
      expect((await patchWh("wh-1", { accessPolicy: "anyone", payloadFilter })).status).toBe(400)
      expect(q.communityBotWebhook.updateBotWebhook).toHaveBeenCalledTimes(1)

      q.communityBotWebhook.allowBotImTriggerSender.mockResolvedValueOnce({ ok: false, code: "not_im" })
      await expectJsonMatch(await allowSender("wh-1", "U999"), 400, {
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
      await expectJsonMatch(await req.human("POST", `${WH_PATH}/wh-1/test`), 200, {
        delivery: { id: "whd_test_1", eventType: "test", status: "dispatched" },
      })
    },
  )

  it(
    "requires Feishu verificationToken with encryptKey, preserves feishuVerifiedAtMs on no-op update, "
      + "and clears it on rotation",
    async () => {
      const feishuEnv = makeEnv(undefined, { ENCRYPTION_KEY: Buffer.alloc(32, 9).toString("base64") })
      const encryptKey = "feishu-encrypt-secret-key"
      const outboundCredsEnc = await encryptOutboundImCreds(feishuEnv, {
        platform: "feishu",
        appId: "cli_123",
        appSecret: "app_sec",
        verificationToken: "vt_123",
        encryptKey,
      })
      const verifiedWebhook = makeImRow(
        "feishu",
        { id: "wh_fs_1", name: "Feishu", signingSecretEnc: null, outboundCredsEnc, instruction: "" },
        { feishuAppId: "cli_123", feishuVerifiedAtMs: 1_700_000_000_000 },
      )
      q.communityBotWebhook.updateBotWebhook.mockImplementation(
        async (_db, _owner, _bot, _id, patch: { config?: unknown }) => ({
          ...verifiedWebhook,
          config: (patch.config as StoredBotWebhook["config"]) ?? verifiedWebhook.config,
        }),
      )

      const createMissingVt = await execCreate(
        {
          name: "Feishu",
          provider: "feishu",
          feishuAppId: "cli_123",
          feishuAppSecret: "app_sec",
          feishuEncryptKey: "enc_only",
        } as never,
        feishuEnv,
      )
      expect(createMissingVt).toMatchObject({ ok: false, status: 400 })

      const updateFeishu = (feishuEncryptKey: string) => {
        q.communityBotWebhook.updateBotWebhook.mockClear()
        q.communityBotWebhook.getBotWebhookById.mockResolvedValueOnce(verifiedWebhook)
        return execUpdate("wh_fs_1", { feishuEncryptKey }, { env: feishuEnv })
      }

      expect((await updateFeishu(encryptKey)).ok).toBe(true)
      expect(q.communityBotWebhook.updateBotWebhook).toHaveBeenCalledWith(
        expect.anything(),
        "owner-1",
        "bot-1",
        "wh_fs_1",
        expect.objectContaining({ hasConfig: false }),
      )

      expect((await updateFeishu("new-encrypt-key")).ok).toBe(true)
      expect(q.communityBotWebhook.updateBotWebhook).toHaveBeenCalledWith(
        expect.anything(),
        "owner-1",
        "bot-1",
        "wh_fs_1",
        expect.objectContaining({
          hasConfig: true,
          config: expect.objectContaining({ feishuVerifiedAtMs: null }),
        }),
      )
    },
  )

  it(
    "handles ephemeral Gmail App Password connect "
      + "(online -> 200 connected, offline -> 409, zero cloud password persistence)",
    async () => {
      q.communityBotWebhook.getBotWebhookById.mockResolvedValue(makeEmailRow())
      q.communityBotWebhook.updateBotImDaemonStatus.mockResolvedValue({})

      // Invalid request body & 404 still include Cache-Control: no-store (P0-4)
      expectNoStoreStatus(await connectEmail({ accountEmail: "bad", appPassword: "short" }), 400)

      q.communityBotWebhook.getBotWebhookById.mockResolvedValueOnce(null)
      const missingRes = await connectEmail(
        { accountEmail: "Owner@Example.TEST", appPassword: "ABCD efgh IJKL mnop" },
        { triggerId: "wh_missing" },
      )
      expectNoStoreStatus(missingRes, 404)

      // Offline machine -> 409 machine_offline immediately with no-store
      q.communityMachine.getMachineByIdForUser.mockResolvedValueOnce(makeMachine("offline"))
      const offlineRes = await connectEmail({ accountEmail: "Owner@Example.TEST", appPassword: "ABCD efgh IJKL mnop" })
      expectNoStoreStatus(offlineRes, 409)
      expect(await offlineRes.json()).toMatchObject({ error: { message: "This computer is offline." } })

      // Online machine -> ephemeral pass-through -> 200 connected, zero password in D1/response
      let forwardedCommand: Record<string, unknown> | null = null
      const wsFetch = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
        forwardedCommand = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>
        return Response.json(
          makeEmailFrame("email:connect_result", {
            requestId: forwardedCommand.requestId,
            triggerId: "wh_gm_1",
            provider: "gmail",
            ok: true,
            accountEmail: "owner@example.test",
            status: "connected",
          }),
        )
      })
      const onlineEnv = makeEnv(wsFetch)
      const okRes = await connectEmail(
        { accountEmail: "Owner@Example.TEST", appPassword: "ABCD\u00A0efgh IJKL mnop" },
        { env: onlineEnv },
      )
      expectNoStoreStatus(okRes, 200)
      const okText = await okRes.text()
      expect(JSON.parse(okText)).toEqual({ ok: true, accountEmail: "owner@example.test", status: "connected" })
      expect(okText).not.toContain("abcdefghijklmnop")
      // Explicit authType in request -> response includes authType
      const explicitRes = await connectEmail(
        { authType: "app_password", accountEmail: "Owner@Example.TEST", appPassword: "ABCD efgh IJKL mnop" },
        { env: onlineEnv },
      )
      expectNoStoreStatus(explicitRes, 200)
      expect(await explicitRes.json()).toEqual({
        ok: true, accountEmail: "owner@example.test", status: "connected", authType: "app_password",
      })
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
      q.communityBotWebhook.getBotWebhookById.mockResolvedValueOnce(makeWebhookRow({ id: "wh_gh_1" }))
      expect((await connectEmail(VALID_EMAIL_CONNECT, { triggerId: "wh_gh_1" })).status).toBe(400)

      // Disabled Gmail trigger rejected with 409 trigger_paused without dispatching to machine
      wsFetch.mockClear()
      q.communityBotWebhook.getBotWebhookById.mockResolvedValueOnce(makeEmailRow({ enabled: false }))
      const disabledGmailRes = await connectEmail(VALID_EMAIL_CONNECT, { env: onlineEnv })
      expectNoStoreStatus(disabledGmailRes, 409)
      expect(await disabledGmailRes.json()).toMatchObject({
        error: { message: "Enable this Gmail trigger before connecting." },
      })
      expect(wsFetch).not.toHaveBeenCalled()

      // Machine dispatch failure codes (timeout -> 504, unsupported -> 409, unavailable -> 503) & frame errors
      const connectErr = (requestId: string, code: string, error: string) =>
        makeEmailFrame("email:connect_result", {
          requestId,
          triggerId: "wh_gm_1",
          provider: "gmail",
          ok: false,
          code,
          error,
        })
      for (const [resp, expectedStatus, expectedSubstr] of [
        [{ ok: false, code: "timeout" }, 504, "waiting for this computer"],
        [{ ok: false, code: "unsupported" }, 409, "Update Alook"],
        [{ ok: false, code: "unavailable" }, 503, "offline"],
        [connectErr("r1", "invalid_credentials", "bad"), 401, "App Password"],
        [connectErr("r2", "connection_failed", "net"), 502, "993/465"],
        [connectErr("r3", "timeout", "timed out"), 504, "993/465"],
      ] as const) {
        const res = await connectEmail(VALID_EMAIL_CONNECT, { env: makeStaticWsEnv(resp) })
        expect(res.status).toBe(expectedStatus)
        expect(await res.text()).toContain(expectedSubstr)
      }
    },
  )

  it("enforces owner-only auth and WS-DO dispatch on POST /:id/email-approvals/:approvalId/decide (P0-1)", async () => {
    const digest = "a".repeat(64)
    // Bot caller rejected with 403
    const botRes = await req.bot("POST", EMAIL_DECIDE_PATH, {
      bearer: "crk_runner",
      body: { decision: "approve", digest },
    })
    expectNoStoreStatus(botRes, 403)

    // Human owner approves -> forwarded via WS-DO -> 200 approved (with messageId DM card sync)
    const wsPayloads: Array<{ url: string; body: Record<string, unknown> | null }> = []
    const ownerEnv = makeApproveSendEnv(
      { ok: true, status: "approved", messageId: "<approved@example.test>", threadId: "th_1" },
      wsPayloads,
    )
    const approveRes = await decideEmail({ decision: "approve", digest, messageId: "msg_card_1" }, ownerEnv)
    expectNoStoreStatus(approveRes, 200)
    expect(await approveRes.json()).toEqual({
      ok: true,
      status: "approved",
      messageId: "<approved@example.test>",
      threadId: "th_1",
    })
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
    expect(wsPayloads[0]?.body).toMatchObject({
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

    q.communityMachine.getMachineByIdForUser.mockResolvedValueOnce(makeMachine("offline"))
    expect((await decideEmail({ decision: "approve", digest })).status).toBe(409)

    const approveErr = (requestId: string, code: string, error: string) =>
      makeEmailFrame("email:approve_send_result", { requestId, approvalId: "emap_1", ok: false, code, error })
    for (const [resp, expectedStatus, bodyExtra] of [
      [{ ok: false, code: "timeout" }, 504, {}],
      [{ ok: false, code: "unavailable" }, 503, {}],
      [approveErr("r1", "expired", "Expired"), 410, { messageId: "msg_card_exp" }],
      [approveErr("r2", "pii_blocked", "Blocked"), 422, {}],
      [approveErr("r3", "trigger_paused", "Paused"), 409, {}],
    ] as const) {
      const r = await decideEmail({ decision: "approve", digest, ...bodyExtra }, makeStaticWsEnv(resp))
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
    expectNoStoreStatus(await connectEmail(), 401)
  })

  it("derives email accessPolicy strictly from readScope on create and downgrade update (P1-2)", async () => {
    q.communityMachine.getMachineByIdForUser.mockResolvedValue(makeMachine("offline"))
    q.communityBotWebhook.createBotWebhook.mockImplementation(
      async (_db: unknown, input: Record<string, unknown>) => ({
        ok: true,
        webhook: makeEmailRow({ id: "wh_gm_scope", config: input.config as StoredBotWebhook["config"] }),
      }),
    )
    const createRes = await postWh({
      name: "Inbox",
      provider: "gmail",
      readScope: "folder",
      allowedSenders: ["boss@example.test"],
    })
    expect(createRes.status).toBe(201)
    expect(q.communityBotWebhook.createBotWebhook).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        config: expect.objectContaining({ readScope: "folder", accessPolicy: "anyone" }),
      }),
    )

    // Invalid email address in allowedSenders rejected with 400
    expect((await postWh({ name: "Inbox", provider: "gmail", allowedSenders: ["not-an-email"] })).status).toBe(400)

    q.communityBotWebhook.getBotWebhookById.mockResolvedValue(
      makeEmailRow(
        { id: "wh_gm_scope" },
        { readScope: "folder", accessPolicy: "anyone", allowedSenders: ["boss@example.test"] },
      ),
    )
    q.communityBotWebhook.updateBotWebhook.mockImplementation(
      async (_db: unknown, _o: unknown, _b: unknown, _id: unknown, input: Record<string, unknown>) =>
        makeEmailRow({ id: "wh_gm_scope", config: input.config as StoredBotWebhook["config"] }),
    )
    const patchRes = await patchWh("wh_gm_scope", {
      readScope: "allowed_senders",
      accountEmail: "owner@example.test",
      folderOrLabel: "Work",
      outboundPolicy: "auto_send",
      allowedSenders: ["boss@example.test", "Boss@Example.TEST", "cto@example.test"],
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
    expect((await patchWh("wh_gm_scope", { allowedSenders: ["bad-email"] })).status).toBe(400)

    // allow-sender invalid_sender -> 400; success -> 200
    q.communityBotWebhook.allowBotImTriggerSender.mockResolvedValueOnce({ ok: false, code: "invalid_sender" })
    expect((await allowSender("wh_gm_scope", "not-an-email")).status).toBe(400)

    q.communityBotWebhook.allowBotImTriggerSender.mockResolvedValueOnce({
      ok: true,
      added: true,
      normalizedSenderId: "cto@example.test",
      webhook: makeEmailRow({ id: "wh_gm_scope" }),
    })
    expect((await allowSender("wh_gm_scope", "cto@example.test")).status).toBe(200)

    // Bug #1 regression: signed allow-sender forwards normalized Gmail senderId on WS frame
    const imWsCalls: Array<Record<string, unknown>> = []
    const imWsEnv = makeEnv(async (_input, init) => {
      if (typeof init?.body === "string") imWsCalls.push(JSON.parse(init.body) as Record<string, unknown>)
      return Response.json({ sent: 1 })
    })
    const sampleImOwnerAuth = {
      v: 1 as const,
      alg: "ed25519" as const,
      scope: "im:policy" as const,
      ownerUserId: "owner-1",
      machineId: "mach-1",
      keyId: "K".repeat(22),
      pubKey: "P".repeat(43),
      nonce: "N".repeat(22),
      iat: Date.now(),
      exp: Date.now() + 60_000,
      payloadHash: "a".repeat(64),
      sig: "S".repeat(86),
    }
    q.communityBotWebhook.allowBotImTriggerSender.mockResolvedValueOnce({
      ok: true,
      added: true,
      normalizedSenderId: "alice@example.com",
      webhook: makeEmailRow({ id: "wh_gm_scope" }),
    })
    const mixedCaseRes = await req.human("POST", `${WH_PATH}/wh_gm_scope/allow-sender`, {
      body: { senderId: "  Alice@Example.COM ", ownerAuth: sampleImOwnerAuth },
      env: imWsEnv,
    })
    expect(mixedCaseRes.status).toBe(200)
    expect(imWsCalls).toContainEqual(expect.objectContaining({
      type: "im:config_sync",
      action: "allow_sender",
      provider: "gmail",
      senderId: "alice@example.com",
      ownerAuth: sampleImOwnerAuth,
    }))

    // Non-email (WeChat) allow-sender preserves case while trimming
    imWsCalls.length = 0
    q.communityBotWebhook.allowBotImTriggerSender.mockResolvedValueOnce({
      ok: true,
      added: true,
      normalizedSenderId: "WxUser_AbC",
      webhook: makeWebhookRow({
        id: "wh_wx_case",
        provider: "wechat",
        category: "im",
        transport: "daemon_poll",
        signingSecretEnc: null,
        outboundCredsEnc: null,
      }),
    })
    const wxRes = await req.human("POST", `${WH_PATH}/wh_wx_case/allow-sender`, {
      body: { senderId: "  WxUser_AbC  ", ownerAuth: sampleImOwnerAuth },
      env: imWsEnv,
    })
    expect(wxRes.status).toBe(200)
    expect(imWsCalls).toContainEqual(expect.objectContaining({
      type: "im:config_sync",
      action: "allow_sender",
      provider: "wechat",
      senderId: "WxUser_AbC",
      ownerAuth: sampleImOwnerAuth,
    }))

    // Reject signingSecret / rotateCredentials on daemon_poll (email & wechat) triggers
    expect((await patchWh("wh_gm_scope", { rotateCredentials: true })).status).toBe(400)
    expect((await patchWh("wh_gm_scope", { signingSecret: "whsec_1234567890" })).status).toBe(400)

    const wechatRow = makeWebhookRow({
      id: "wh_wx_1",
      provider: "wechat",
      category: "im",
      transport: "daemon_poll",
      signingSecretEnc: null,
      outboundCredsEnc: null,
    })
    q.communityBotWebhook.getBotWebhookById.mockResolvedValueOnce(wechatRow)
    expect((await patchWh("wh_wx_1", { rotateCredentials: true })).status).toBe(400)
    q.communityBotWebhook.getBotWebhookById.mockResolvedValueOnce(wechatRow)
    expect((await patchWh("wh_wx_1", { signingSecret: "whsec_1234567890" })).status).toBe(400)
  })

  it("rotates generated/optional signing secrets and returns 503 when encryption keys are unavailable", async () => {
    const noKeyEnv = makeEnv(undefined, { ENCRYPTION_KEY: "", BETTER_AUTH_SECRET: "" })
    const mockWh = (row: StoredBotWebhook) => q.communityBotWebhook.getBotWebhookById.mockResolvedValue(row)
    const expectOkUpdate = async (id: string, patch: Parameters<typeof executeUpdateBotWebhook>[6]) => {
      expect((await execUpdate(id, patch)).ok).toBe(true)
    }
    const expectNoKeyErr = async (
      id: string,
      patch: Parameters<typeof executeUpdateBotWebhook>[6],
      expected: typeof SIGNING_SECRET_503,
    ) => {
      expect(await execUpdate(id, patch, { env: noKeyEnv })).toEqual(expected)
    }

    mockWh(makeWebhookRow({ id: "wh-gh", provider: "github" }))
    q.communityBotWebhook.updateBotWebhook.mockImplementation(
      async (_db: unknown, _o: unknown, _b: unknown, id: string, input: Record<string, unknown>) =>
        makeWebhookRow({
          id,
          provider: id === "wh-gen" ? "generic" : "github",
          signingSecretEnc: input.hasSigningSecretEnc ? (input.signingSecretEnc as string | null) : "v1:aa:bb",
        }),
    )

    const rotatedGh = await execUpdate("wh-gh", { rotateCredentials: true })
    expect(rotatedGh.ok).toBe(true)
    if (rotatedGh.ok) {
      expect(rotatedGh.webhookUrl).toContain("/api/webhooks/bot/")
      expect(rotatedGh.signingSecret).toBeTruthy()
    }

    mockWh(makeWebhookRow({ id: "wh-gen", provider: "generic", signingSecretEnc: null }))
    const enabledSecret = await execUpdate("wh-gen", { requireSecret: true })
    expect(enabledSecret.ok).toBe(true)
    if (enabledSecret.ok) expect(enabledSecret.signingSecret).toBeTruthy()
    await expectNoKeyErr("wh-gen", { requireSecret: true }, SIGNING_SECRET_503)

    const feishuBase = {
      name: "Feishu",
      provider: "feishu" as const,
      instruction: "",
      feishuAppId: "cli_1",
      feishuAppSecret: "sec_1",
      feishuVerificationToken: "vt_1",
    }
    expect(await execCreate(feishuBase, noKeyEnv)).toEqual(CREDS_ENC_503)

    // Feishu validation errors + successful outbound creds & external signingSecret create
    expect(
      await execCreate({ name: "Feishu", provider: "feishu", instruction: "", feishuAppId: "cli_1" }),
    ).toEqual({ ok: false, status: 400, error: "Feishu App ID and App Secret are required" })
    expect(
      await execCreate({
        name: "Feishu",
        provider: "feishu",
        instruction: "",
        feishuAppId: "cli_1",
        feishuAppSecret: "sec_1",
      }),
    ).toEqual({ ok: false, status: 400, error: "Feishu Encrypt Key or Verification Token is required" })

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
    expect((await execCreate(feishuBase)).ok).toBe(true)
    const stripeRes = await execCreate({
      name: "Stripe",
      provider: "stripe",
      instruction: "",
      signingSecret: "whsec_stripe_123456",
    })
    expect(stripeRes.ok).toBe(true)

    // Generic signingSecret update, optional clear, and rotate with requireSecret=false
    mockWh(makeWebhookRow({ id: "wh-gen", provider: "generic", signingSecretEnc: "v1:aa:bb" }))
    await expectOkUpdate("wh-gen", { signingSecret: "custom_secret_123456" })
    await expectNoKeyErr("wh-gen", { signingSecret: "custom_secret_123456" }, SIGNING_SECRET_503)
    const cleared = await execUpdate("wh-gen", { requireSecret: false })
    expect(cleared.ok && cleared.signingSecret).toBeNull()
    const rotatedNoSecret = await execUpdate("wh-gen", { rotateCredentials: true, requireSecret: false })
    expect(rotatedNoSecret.ok && rotatedNoSecret.signingSecret).toBeNull()

    // Slack updates (pairing regen, allowlist pairing, signingSecret, botToken, rotate + 503s)
    mockWh(makeImRow("slack", { id: "wh-sl" }, { accessPolicy: "anyone", allowedSenders: [] }))
    await expectOkUpdate("wh-sl", {
      accessPolicy: "allowlist",
      signingSecret: "slack_signing_secret_1234",
      botToken: "xoxb-updated-token",
      rotateCredentials: true,
    })
    await expectOkUpdate("wh-sl", { regeneratePairingCode: true })
    await expectNoKeyErr("wh-sl", { signingSecret: "slack_signing_secret_1234" }, SIGNING_SECRET_503)
    await expectNoKeyErr("wh-sl", { botToken: "xoxb-updated-token" }, CREDS_ENC_503)

    // Feishu rotation
    mockWh(makeImRow("feishu", { id: "wh-fs" }, { feishuAppId: "cli_1", feishuVerifiedAtMs: 1234 }))
    await expectOkUpdate("wh-fs", { rotateCredentials: true })

    // Telegram update re-registration (success + 503 encryption failure)
    mockWh(makeImRow("telegram", { id: "wh-tg" }))
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) =>
      Response.json(
        String(input).endsWith("/getMe")
          ? { ok: true, result: { username: "alook_tg_bot" } }
          : { ok: true, result: true },
      ),
    )
    try {
      await expectOkUpdate("wh-tg", { botToken: "123456:telegram-bot-token" })
      await expectNoKeyErr("wh-tg", { botToken: "123456:telegram-bot-token" }, CREDS_ENC_503)
    } finally {
      fetchSpy.mockRestore()
    }
  })

  it("revokes Cloud IM replyRefs when access narrows and blocks pairing regen outside empty allowlist", async () => {
    const updatedConfigs: Array<Record<string, unknown> | undefined> = []
    q.communityBotWebhook.updateBotWebhook.mockImplementation(
      async (_db: unknown, _o: string, _b: string, _id: string, patch: { config?: Record<string, unknown> }) => {
        updatedConfigs.push(patch.config)
        return makeImRow("slack", { id: "wh-sl" }, patch.config as Partial<StoredBotWebhook["config"]>)
      },
    )
    const updateSlack = (
      currentConfig: Partial<StoredBotWebhook["config"]>,
      patch: Parameters<typeof executeUpdateBotWebhook>[6],
    ) => {
      q.communityBotWebhook.getBotWebhookById.mockResolvedValueOnce(makeImRow("slack", { id: "wh-sl" }, currentConfig))
      return execUpdate("wh-sl", patch, { machineId: "mach-1" })
    }

    // 1. Narrowing anyone -> allowlist revokes all replyRefs and issues pairing code when allowlist is empty
    const narrowedRes = await updateSlack(
      { accessPolicy: "anyone", allowedSenders: [] },
      { accessPolicy: "allowlist" },
    )
    expect(narrowedRes.ok).toBe(true)
    expect(q.communityBotWebhook.deleteBotImReplyRefsByTrigger).toHaveBeenCalledTimes(1)
    expect(q.communityBotWebhook.deleteBotImReplyRefsByTrigger).toHaveBeenCalledWith(MOCK_DB, "wh-sl")
    expect(updatedConfigs.at(-1)?.pairingCode).toMatch(/^\d{6}$/)

    // 2. Removing a sender from allowlist revokes replyRefs; adding one does not
    await updateSlack({ accessPolicy: "allowlist", allowedSenders: ["U_A", "U_B"] }, { allowedSenders: ["U_A"] })
    expect(q.communityBotWebhook.deleteBotImReplyRefsByTrigger).toHaveBeenCalledTimes(2)

    await updateSlack({ accessPolicy: "allowlist", allowedSenders: ["U_A"] }, { allowedSenders: ["U_A", "U_C"] })
    expect(q.communityBotWebhook.deleteBotImReplyRefsByTrigger).toHaveBeenCalledTimes(2)

    // 3. regeneratePairingCode cannot activate a pairing code when allowedSenders is non-empty or policy is anyone
    const blockedRegen = await updateSlack(
      {
        accessPolicy: "allowlist",
        allowedSenders: ["U_A"],
        pairingCode: "123456",
        pairingExpiresAtMs: Date.now() + 60_000,
      },
      { regeneratePairingCode: true },
    )
    expect(blockedRegen.ok).toBe(true)
    expect(updatedConfigs.at(-1)?.pairingCode).toBeNull()

    // 4. regeneratePairingCode still issues a fresh code when allowlist is empty
    const allowedRegen = await updateSlack(
      { accessPolicy: "allowlist", allowedSenders: [] },
      { regeneratePairingCode: true },
    )
    expect(allowedRegen.ok).toBe(true)
    expect(updatedConfigs.at(-1)?.pairingCode).toMatch(/^\d{6}$/)
  })

  it("broadcasts MESSAGE_UPDATED with emailSendApproval on email-approvals decide (approved & expired)", async () => {
    const decideBody = { decision: "approve", digest: "a".repeat(64), messageId: "msg_card_1" }
    const wsPayloads: Array<{ url: string; body: Record<string, unknown> | null }> = []
    const runDecide = async (
      frame: Record<string, unknown>,
      expectedStatus: number,
      embedStatus: EmailSendApprovalEmbed["status"],
    ) => {
      wsPayloads.length = 0
      const env = makeApproveSendEnv(frame, wsPayloads)
      const embed = makeEmailApprovalEmbed(embedStatus)
      q.communityBotWebhook.updateEmailSendApprovalDmCardStatus.mockResolvedValueOnce({
        channelId: "dm_owner_bot",
        embed,
      } as never)
      expect((await decideEmail(decideBody, env)).status).toBe(expectedStatus)
      expect(wsPayloads.map((p) => p.body)).toContainEqual(
        expect.objectContaining({
          type: WS_EVENTS.MESSAGE_UPDATED,
          channelId: "dm_owner_bot",
          messageId: "msg_card_1",
          emailSendApproval: embed,
        }),
      )
      return env
    }

    const envApproved = await runDecide(
      { ok: true, status: "approved", messageId: "<gmail_1@example.test>" },
      200,
      "approved",
    )
    await runDecide({ ok: false, code: "expired", error: "Approval expired" }, 410, "expired")

    // Transient D1 error while persisting DM card status does not fail HTTP 200 or emit MESSAGE_UPDATED
    wsPayloads.length = 0
    q.communityBotWebhook.updateEmailSendApprovalDmCardStatus.mockRejectedValueOnce(new Error("d1 transient"))
    expect((await decideEmail(decideBody, envApproved)).status).toBe(200)
    expect(wsPayloads.filter((p) => p.body?.type === WS_EVENTS.MESSAGE_UPDATED)).toEqual([])
  })

  it("pushes im:config_sync action set_enabled on toggle-only PATCH and upsert on field edit", async () => {
    const pushed: Record<string, unknown>[] = []
    const wsFetch = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      if (init?.body) pushed.push(JSON.parse(String(init.body)) as Record<string, unknown>)
      return Response.json({ ok: true })
    })
    const env = makeEnv(wsFetch)
    const wechatRow = makeImRow("wechat", {
      id: "wh_wc_1",
      transport: "daemon_poll",
      enabled: false,
      name: "WeChat",
      instruction: "",
    })
    const sampleOwnerAuth = makeSampleOwnerAuth({ keyId: "A".repeat(22), pubKey: "B".repeat(43), scope: "im:policy" })
    const patchCases: Array<{
      existing: typeof wechatRow
      updated: typeof wechatRow
      patch: Record<string, unknown>
      expected: Record<string, unknown>
    }> = [
      {
        existing: wechatRow,
        updated: { ...wechatRow, enabled: true },
        patch: { enabled: true },
        expected: { action: "set_enabled", enabled: true },
      },
      {
        existing: { ...wechatRow, enabled: true },
        updated: { ...wechatRow, enabled: true, name: "WeChat VIP" },
        patch: { enabled: true, name: "WeChat VIP" },
        expected: { action: "upsert", name: "WeChat VIP" },
      },
    ]
    for (const c of patchCases) {
      pushed.length = 0
      q.communityBotWebhook.getBotWebhookById.mockResolvedValueOnce(c.existing)
      q.communityBotWebhook.updateBotWebhook.mockResolvedValueOnce(c.updated)
      expect((await patchWh("wh_wc_1", { ...c.patch, ownerAuth: sampleOwnerAuth }, { env })).status).toBe(200)
      expect(pushed).toContainEqual(expect.objectContaining({
        type: "im:config_sync", botId: "bot-1", triggerId: "wh_wc_1", provider: "wechat",
        ...c.expected, ownerAuth: sampleOwnerAuth,
      }))
    }
  })

  it("gates authType/replyMode behind ?emailMeta=1 and requires email-oauth-v1 for replyMode", async () => {
    const emailRow = makeEmailRow(
      { id: "wh_gm_meta" },
      { accountEmail: "owner@example.test", authType: "oauth", replyMode: "draft_only" },
    )
    q.communityBotWebhook.listBotWebhooks.mockResolvedValue({
      webhooks: [emailRow],
      lastDeliveryByWebhookId: {},
    })

    // Without ?emailMeta=1 -> authType, replyMode & gmailOAuthEnabled omitted for v26 strict schemas
    const v26ListRes = await req.human("GET", WH_PATH)
    expect(v26ListRes.status).toBe(200)
    const v26Body = (await v26ListRes.json()) as {
      webhooks: Array<Record<string, unknown>>
      gmailOAuthEnabled?: boolean
    }
    const v26Hook = v26Body.webhooks[0]!
    expect("gmailOAuthEnabled" in v26Body).toBe(false)
    expect("authType" in v26Hook).toBe(false)
    expect("replyMode" in v26Hook).toBe(false)

    // With ?emailMeta=1 -> authType, replyMode & runtime gmailOAuthEnabled included
    const v27ListRes = await req.human("GET", `${WH_PATH}?emailMeta=1`)
    expect(v27ListRes.status).toBe(200)
    const v27Body = (await v27ListRes.json()) as {
      webhooks: Array<Record<string, unknown>>
      gmailOAuthEnabled?: boolean
    }
    const v27Hook = v27Body.webhooks[0]!
    expect(v27Body.gmailOAuthEnabled).toBe(false)
    expect(v27Hook.authType).toBe("oauth")
    expect(v27Hook.replyMode).toBe("draft_only")

    // With GOOGLE_GMAIL_CLIENT_ID & GOOGLE_GMAIL_CLIENT_SECRET configured -> gmailOAuthEnabled: true
    const oauthEnv = {
      ...makeEnv(),
      GOOGLE_GMAIL_CLIENT_ID: "gmail-client-id",
      GOOGLE_GMAIL_CLIENT_SECRET: "gmail-client-secret",
    }
    const oauthListRes = await req.human("GET", `${WH_PATH}?emailMeta=1`, { env: oauthEnv })
    expect(oauthListRes.status).toBe(200)
    expect(((await oauthListRes.json()) as { gmailOAuthEnabled?: boolean }).gmailOAuthEnabled).toBe(true)

    // P0-3 & P1-2: online N daemon rejects draft_only / read_only with 409 "Update Alook...",
    // offline machine rejects new draft_only / read_only with 409 "This computer is offline.",
    // while unchanged draft_only edits while offline and ask_first succeed cleanly.
    let daemonOnline = true
    let daemonEmailOAuth = false
    let capabilitiesStatus = 200
    const pushedSyncs: Array<Record<string, unknown>> = []
    const wsFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
      if (url.endsWith("/capabilities")) {
        return capabilitiesStatus === 404
          ? new Response("not found", { status: 404 })
          : capabilitiesStatus === 400
            ? new Response("userId required", { status: 400 })
            : Response.json({ online: daemonOnline, emailOAuth: daemonEmailOAuth })
      }
      pushedSyncs.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>)
      return Response.json({ sent: 1, unsupported: 0 })
    })
    const env = makeEnv(wsFetch)
    q.communityBot.getBotOwnedBy.mockResolvedValue({ id: "bot-1", machineId: "mach-1" })
    q.communityBotWebhook.createBotWebhook.mockImplementation(
      async (_db: unknown, data: { config?: Record<string, unknown> }) => ({
      ok: true,
      webhook: makeEmailRow({ id: "wh_gm_new" }, data.config as Partial<StoredBotWebhook["config"]>),
    }))
    q.communityBotWebhook.getBotWebhookById.mockResolvedValue(
      makeEmailRow({ id: "wh_gm_meta" }, { accountEmail: "owner@example.test", replyMode: "ask_first" }),
    )
    q.communityBotWebhook.updateBotWebhook.mockImplementation(
      async (_db: unknown, _u: string, _b: string, _id: string, patch: { config?: Record<string, unknown> }) =>
      makeEmailRow({ id: "wh_gm_meta" }, patch.config as Partial<StoredBotWebhook["config"]>),
    )

    const capOAuthEnv = {
      ...env,
      GOOGLE_GMAIL_CLIENT_ID: "gmail-client-id",
      GOOGLE_GMAIL_CLIENT_SECRET: "gmail-client-secret",
    }
    // When gmailOAuthEnabled is false (no GOOGLE_GMAIL_CLIENT_*), non-default replyMode is rejected with 400
    for (const mode of ["draft_only", "read_only"] as const) {
      const gatedCreate = await req.human("POST", `${WH_PATH}?emailMeta=1`, {
        env, body: { name: "Gmail", provider: "gmail", replyMode: mode },
      })
      expect(gatedCreate.status).toBe(400)
      const gatedPatch = await req.human("PATCH", `${WH_PATH}/wh_gm_meta?emailMeta=1`, {
        env, body: { replyMode: mode },
      })
      expect(gatedPatch.status).toBe(400)
    }

    for (const mode of ["draft_only", "read_only"] as const) {
      const createRes = await req.human("POST", `${WH_PATH}?emailMeta=1`, {
        env: capOAuthEnv, body: { name: "Gmail", provider: "gmail", replyMode: mode },
      })
      expect(createRes.status).toBe(409)
      expect(await createRes.json()).toMatchObject({
        error: { message: "Update Alook on this computer to use this reply mode." },
      })

      const patchRes = await req.human("PATCH", `${WH_PATH}/wh_gm_meta?emailMeta=1`, {
        env: capOAuthEnv, body: { replyMode: mode },
      })
      expect(patchRes.status).toBe(409)
      expect(await patchRes.json()).toMatchObject({
        error: { message: "Update Alook on this computer to use this reply mode." },
      })
    }
    // N WS-DO returning 404 or 400 ("userId required" from handleUpgrade) on /capabilities maps to "Update Alook..."
    for (const status of [404, 400] as const) {
      capabilitiesStatus = status
      const nWsDoRes = await req.human("PATCH", `${WH_PATH}/wh_gm_meta?emailMeta=1`, {
        env: capOAuthEnv, body: { replyMode: "read_only" },
      })
      expect(nWsDoRes.status).toBe(409)
      expect(await nWsDoRes.json()).toMatchObject({
        error: { message: "Update Alook on this computer to use this reply mode." },
      })
    }
    capabilitiesStatus = 200

    // Offline machine: changing replyMode to draft_only returns 409 "This computer is offline."
    daemonOnline = false
    const offlineChange = await req.human("PATCH", `${WH_PATH}/wh_gm_meta?emailMeta=1`, {
      env: capOAuthEnv, body: { replyMode: "draft_only" },
    })
    expect(offlineChange.status).toBe(409)
    expect(await offlineChange.json()).toMatchObject({
      error: { message: "This computer is offline." },
    })
    expect(pushedSyncs).toHaveLength(0)

    // Offline machine: editing name/filters on an already-configured draft_only trigger succeeds!
    q.communityBotWebhook.getBotWebhookById.mockResolvedValueOnce(
      makeEmailRow({ id: "wh_gm_meta" }, { accountEmail: "owner@example.test", replyMode: "draft_only" }),
    )
    const offlineUnchanged = await req.human("PATCH", `${WH_PATH}/wh_gm_meta?emailMeta=1`, {
      env: capOAuthEnv, body: { name: "Renamed Offline", replyMode: "draft_only" },
    })
    expect(offlineUnchanged.status).toBe(200)
    daemonOnline = true
    pushedSyncs.length = 0

    // ask_first succeeds on N daemon without emitting replyMode in im:config_sync, and respects ?emailMeta=1 on POST
    const askCreate = await req.human("POST", WH_PATH, {
      env, body: { name: "Gmail", provider: "gmail", replyMode: "ask_first" },
    })
    expect(askCreate.status).toBe(201)
    const askCreatedBody = (await askCreate.json()) as { webhook: Record<string, unknown> }
    expect("replyMode" in askCreatedBody.webhook).toBe(false)
    expect("authType" in askCreatedBody.webhook).toBe(false)
    expect(pushedSyncs).toHaveLength(1)
    expect("replyMode" in pushedSyncs[0]!).toBe(false)

    // Once daemon supports email-oauth-v1, draft_only create & patch succeed and ?emailMeta=1 returns replyMode
    daemonEmailOAuth = true
    const draftPatch = await req.human("PATCH", `${WH_PATH}/wh_gm_meta?emailMeta=1`, {
      env: capOAuthEnv, body: { replyMode: "draft_only" },
    })
    expect(draftPatch.status).toBe(200)
    const draftPatchBody = (await draftPatch.json()) as { webhook: Record<string, unknown> }
    expect(draftPatchBody.webhook.replyMode).toBe("draft_only")
    expect(pushedSyncs.at(-1)?.replyMode).toBe("draft_only")

    // OAuth POST /email/connect: invalid handoff -> 401 token_expired; valid handoff -> 200 with authType: "oauth"
    const oauthConnectEnv = makeEnv(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
      if (url.includes("/rate-limit")) return Response.json({ allowed: true })
      const cmd = JSON.parse(String(init?.body ?? "{}")) as { requestId?: string }
      return Response.json(
        makeEmailFrame("email:connect_result", {
          requestId: cmd.requestId, triggerId: "wh_gm_meta", provider: "gmail",
          ok: true, accountEmail: "owner@example.test", authType: "oauth",
        }),
      )
    })
    const badHandoffRes = await req.human("POST", "/api/community/bots/bot-1/triggers/wh_gm_meta/email/connect", {
      env: oauthConnectEnv,
      body: { authType: "oauth", accountEmail: "owner@example.test", handoffToken: "bad-handoff" },
    })
    expect(badHandoffRes.status).toBe(401)
    expect(await badHandoffRes.json()).toMatchObject({
      error: { message: "Gmail authorization expired. Please reconnect with Google." },
    })

    const validHandoff = await encryptBotWebhookSecret(oauthConnectEnv, JSON.stringify({
      jti: "0123456789abcdef0123456789abcdef", userId: "owner-1", botId: "bot-1", triggerId: "wh_gm_meta",
      accountEmail: "owner@example.test", refreshToken: "1//ref_tok", accessToken: "ya29.acc",
      expiresAtMs: Date.now() + 3_600_000,
      scopes: ["https://www.googleapis.com/auth/gmail.readonly", "https://www.googleapis.com/auth/gmail.compose"],
      expMs: Date.now() + 60_000,
    }), "gmail-oauth:handoff:v1")
    const okHandoffRes = await req.human("POST", "/api/community/bots/bot-1/triggers/wh_gm_meta/email/connect", {
      env: oauthConnectEnv,
      body: { authType: "oauth", accountEmail: "owner@example.test", handoffToken: validHandoff },
    })
    expect(okHandoffRes.status).toBe(200)
    expect(await okHandoffRes.json()).toMatchObject({
      ok: true, accountEmail: "owner@example.test", status: "connected", authType: "oauth",
    })
  })

  it("emits wechat_qr_unsupported and qr_status_unsupported for non-WeChat triggers", async () => {
    q.communityBot.getBotOwnedBy.mockResolvedValue({ id: "bot-1", machineId: "mach-1" })
    q.communityBotWebhook.getBotWebhookById.mockResolvedValue(makeImRow("telegram"))

    const qrRes = await req.human("POST", `${WH_PATH}/wh-1/im-qr`)
    expect(qrRes.status).toBe(400)
    await expect(qrRes.json()).resolves.toMatchObject({ error: { domainCode: "wechat_qr_unsupported" } })

    const statusRes = await req.human("GET", `${WH_PATH}/wh-1/im-qr`)
    expect(statusRes.status).toBe(400)
    await expect(statusRes.json()).resolves.toMatchObject({ error: { domainCode: "qr_status_unsupported" } })
  })
})
