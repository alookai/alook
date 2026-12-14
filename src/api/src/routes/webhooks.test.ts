import { createHmac } from "node:crypto"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { ApiEnv } from "../types"

const mockCheckRateLimit = vi.fn()
const mockGetBotWebhookByTokenHash = vi.fn()
const mockCreateBotWebhookDelivery = vi.fn()
const mockUpdateBotWebhook = vi.fn()
const mockUpsertBotImReplyRef = vi.fn()
const mockDispatchBotPrivateInboxEvent = vi.fn()

vi.mock("../services/db", () => ({
  getDb: vi.fn(() => ({ kind: "read-db" })),
  getPrimaryDb: vi.fn(() => ({ kind: "primary-db" })),
}))

vi.mock("../services/rate-limit", () => ({
  checkRateLimit: (...args: unknown[]) => mockCheckRateLimit(...args),
}))

vi.mock("@alook/shared/bot-private-inbox-dispatch", async () => {
  const actual = await vi.importActual<typeof import("@alook/shared/bot-private-inbox-dispatch")>("@alook/shared/bot-private-inbox-dispatch")
  return {
    ...actual,
    dispatchBotPrivateInboxEvent: (...args: unknown[]) => mockDispatchBotPrivateInboxEvent(...args),
  }
})
vi.mock("@alook/shared/db", async () => {
  const actual = await vi.importActual<typeof import("@alook/shared/db")>("@alook/shared/db")
  return {
    ...actual,
    queries: {
      ...actual.queries,
      communityBotWebhook: {
        ...actual.queries.communityBotWebhook,
        getBotWebhookByTokenHash: (...args: unknown[]) => mockGetBotWebhookByTokenHash(...args),
        createBotWebhookDelivery: (...args: unknown[]) => mockCreateBotWebhookDelivery(...args),
        updateBotWebhook: (...args: unknown[]) => mockUpdateBotWebhook(...args),
        upsertBotImReplyRef: (...args: unknown[]) => mockUpsertBotImReplyRef(...args),
      },
    },
  }
})

import { app } from "../app"
import { encryptBotWebhookSecret } from "../services/bot-webhook-crypto"

const env = {
  DB: {} as D1Database,
  BETTER_AUTH_SECRET: "webhooks-test-secret",
  ENCRYPTION_KEY: "webhooks-encryption-key",
} as ApiEnv

const validToken = "bwh_0123456789abcdef0123456789abcdef"

function makeWebhookRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "wh_1",
    ownerUserId: "owner_1",
    botUserId: "bot_1",
    name: "Test Trigger",
    provider: "github",
    category: "webhook",
    transport: "cloud_webhook",
    signingSecretEnc: null,
    outboundCredsEnc: null,
    config: {
      accessPolicy: "allowlist",
      allowedSenders: [],
      requireMentionInGroups: true,
    },
    eventFilter: [],
    instruction: "",
    enabled: true,
    lastTriggeredAtMs: null,
    createdAtMs: Date.now(),
    updatedAtMs: Date.now(),
    ...overrides,
  }
}

describe("POST /api/webhooks/bot/:token", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockCheckRateLimit.mockResolvedValue({ allowed: true })
    mockCreateBotWebhookDelivery.mockImplementation(async (_db, input) => ({
      inserted: true,
      delivery: {
        id: input.id ?? "whd_test",
        sourceId: input.webhookId,
        status: input.status ?? "pending",
        lastError: null,
        createdAtMs: Date.now(),
      },
    }))
    mockDispatchBotPrivateInboxEvent.mockResolvedValue({
      outcome: "dispatched",
      event: { id: "whd_test", status: "dispatched", lastError: null },
    })
  })

  it("rejects malformed tokens with 404, enforces rate limits with 429, and rejects oversized payloads with 413", async () => {
    const badTokenRes = await app.request(
      "https://alook.ai/api/webhooks/bot/invalid",
      { method: "POST", body: "{}" },
      env,
    )
    expect(badTokenRes.status).toBe(404)

    mockCheckRateLimit.mockResolvedValueOnce({ allowed: false, retryAfterSec: 42 })
    const limitedRes = await app.request(
      `https://alook.ai/api/webhooks/bot/${validToken}`,
      { method: "POST", body: "{}" },
      env,
    )
    expect(limitedRes.status).toBe(429)
    expect(limitedRes.headers.get("Retry-After")).toBe("42")

    const hugeRes = await app.request(
      `https://alook.ai/api/webhooks/bot/${validToken}`,
      {
        method: "POST",
        headers: { "Content-Length": String(1024 * 1024) },
        body: "x",
      },
      env,
    )
    expect(hugeRes.status).toBe(413)
  })

  it("verifies GitHub HMAC-SHA256 signatures and dispatches deliveries", async () => {
    const signingSecret = "gh_secret_123"
    const encSecret = await encryptBotWebhookSecret(env, signingSecret)
    mockGetBotWebhookByTokenHash.mockResolvedValue(
      makeWebhookRow({ provider: "github", signingSecretEnc: encSecret }),
    )

    const payload = JSON.stringify({ action: "opened", repository: { full_name: "alookai/alook" } })
    const badSig = await app.request(
      `https://alook.ai/api/webhooks/bot/${validToken}`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-GitHub-Event": "issues",
          "X-Hub-Signature-256": "sha256=0000",
        },
        body: payload,
      },
      env,
    )
    expect(badSig.status).toBe(401)

    const goodMac = createHmac("sha256", signingSecret).update(payload, "utf8").digest("hex")
    const goodRes = await app.request(
      `https://alook.ai/api/webhooks/bot/${validToken}`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-GitHub-Event": "issues",
          "X-GitHub-Delivery": "deliv-1",
          "X-Hub-Signature-256": `sha256=${goodMac}`,
        },
        body: payload,
      },
      env,
    )
    expect(goodRes.status).toBe(200)
    await expect(goodRes.json()).resolves.toMatchObject({ ok: true, delivered: true })
  })

  it("handles Telegram pairing codes and Slack url_verification challenges", async () => {
    const tgSecret = "tg_secret_xyz"
    mockGetBotWebhookByTokenHash.mockResolvedValueOnce(
      makeWebhookRow({
        provider: "telegram",
        category: "im",
        signingSecretEnc: await encryptBotWebhookSecret(env, tgSecret),
        config: {
          accessPolicy: "allowlist",
          allowedSenders: [],
          requireMentionInGroups: true,
          pairingCode: "654321",
          pairingExpiresAtMs: Date.now() + 60_000,
        },
      }),
    )

    const tgRes = await app.request(
      `https://alook.ai/api/webhooks/bot/${validToken}`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Telegram-Bot-Api-Secret-Token": tgSecret,
        },
        body: JSON.stringify({
          update_id: 99,
          message: {
            message_id: 1,
            from: { id: 777, first_name: "Ada", is_bot: false },
            chat: { id: 777, type: "private" },
            text: "/pair 654321",
          },
        }),
      },
      env,
    )
    expect(tgRes.status).toBe(200)
    await expect(tgRes.json()).resolves.toEqual({ ok: true, paired: true, senderId: "777" })
    expect(mockUpdateBotWebhook).toHaveBeenCalledTimes(1)

    const slackSecret = "slack_signing_secret"
    mockGetBotWebhookByTokenHash.mockResolvedValueOnce(
      makeWebhookRow({
        provider: "slack",
        category: "im",
        signingSecretEnc: await encryptBotWebhookSecret(env, slackSecret),
      }),
    )
    const slackBody = JSON.stringify({ type: "url_verification", challenge: "challenge_abc" })
    const ts = String(Math.floor(Date.now() / 1000))
    const slackSig = `v0=${createHmac("sha256", slackSecret).update(`v0:${ts}:${slackBody}`).digest("hex")}`
    const slackRes = await app.request(
      `https://alook.ai/api/webhooks/bot/${validToken}`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Slack-Request-Timestamp": ts,
          "X-Slack-Signature": slackSig,
        },
        body: slackBody,
      },
      env,
    )
    expect(slackRes.status).toBe(200)
    await expect(slackRes.json()).resolves.toEqual({ challenge: "challenge_abc" })
  })

  it("ignores disabled webhooks and returns 404 for daemon_poll webhooks", async () => {
    mockGetBotWebhookByTokenHash.mockResolvedValueOnce(makeWebhookRow({ enabled: false }))
    const disabledRes = await app.request(
      `https://alook.ai/api/webhooks/bot/${validToken}`,
      { method: "POST", body: "{}" },
      env,
    )
    expect(disabledRes.status).toBe(200)
    await expect(disabledRes.json()).resolves.toEqual({ ok: true, ignored: "disabled" })

    mockGetBotWebhookByTokenHash.mockResolvedValueOnce(makeWebhookRow({ transport: "daemon_poll" }))
    const pollRes = await app.request(
      `https://alook.ai/api/webhooks/bot/${validToken}`,
      { method: "POST", body: "{}" },
      env,
    )
    expect(pollRes.status).toBe(404)
  })
})
