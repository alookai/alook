import { createCipheriv, createHash, createHmac } from "node:crypto"
import { DEFAULT_BOT_IM_CONFIG } from "@alook/shared"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { ApiEnv } from "../types"
import { makeMockDbServices, mockSharedDbQueries } from "./route-test-helpers"

const mockCheckRateLimit = vi.fn()
const mockGetBotWebhookByTokenHash = vi.fn()
const mockGetPrivateInboxEventByDedupeKey = vi.fn()
const mockCreateBotWebhookDelivery = vi.fn()
const mockUpdateBotWebhook = vi.fn()
const mockUpsertBotImReplyRef = vi.fn()
const mockCreateAttachment = vi.fn()
const mockDispatchBotPrivateInboxEvent = vi.fn()

vi.mock("../services/db", () => makeMockDbServices())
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
vi.mock("@alook/shared/db", () =>
  mockSharedDbQueries({
    communityAttachment: {
      createAttachment: (...args: unknown[]) => mockCreateAttachment(...args),
    },
    communityBotPrivateInbox: {
      getPrivateInboxEventByDedupeKey: (...args: unknown[]) => mockGetPrivateInboxEventByDedupeKey(...args),
    },
    communityBotWebhook: {
      getBotWebhookByTokenHash: (...args: unknown[]) => mockGetBotWebhookByTokenHash(...args),
      createBotWebhookDelivery: (...args: unknown[]) => mockCreateBotWebhookDelivery(...args),
      updateBotWebhook: (...args: unknown[]) => mockUpdateBotWebhook(...args),
      upsertBotImReplyRef: (...args: unknown[]) => mockUpsertBotImReplyRef(...args),
    },
  }),
)

import { app } from "../app"
import { encryptOutboundImCreds } from "../services/bot-im-control"
import { encryptBotWebhookSecret } from "../services/bot-webhook-crypto"
import { ingestBotWebhook } from "../services/webhooks/bot-webhook-ingest"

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
    payloadFilter: null,
    coalesce: null,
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
    mockGetPrivateInboxEventByDedupeKey.mockResolvedValue(null)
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
    const writeDataPoint = vi.fn()
    const analyticsEnv = { ...env, ANALYTICS: { writeDataPoint } as unknown as AnalyticsEngineDataset }
    mockGetBotWebhookByTokenHash.mockResolvedValueOnce(makeWebhookRow({ enabled: false }))
    const disabledRes = await app.request(
      `https://alook.ai/api/webhooks/bot/${validToken}`,
      { method: "POST", body: "{}" },
      analyticsEnv,
    )
    expect(disabledRes.status).toBe(200)
    await expect(disabledRes.json()).resolves.toEqual({ ok: true, ignored: "disabled" })

    mockGetBotWebhookByTokenHash.mockResolvedValueOnce(makeWebhookRow({ transport: "daemon_poll" }))
    const pollRes = await app.request(
      `https://alook.ai/api/webhooks/bot/${validToken}`,
      { method: "POST", body: "{}" },
      analyticsEnv,
    )
    expect(pollRes.status).toBe(404)

    const ingestCalls = writeDataPoint.mock.calls
      .map((call) => call[0].blobs)
      .filter((blobs) => blobs[1] === "webhook.ingest")
    expect(ingestCalls).toEqual([
      ["operation", "webhook.ingest", "owner_1", "api", "server", expect.any(String), "github", "", "ok", "", ""],
      ["operation", "webhook.ingest", "owner_1", "api", "server", expect.any(String), "github", "", "ok", "http_404", ""],
    ])
  })

  it("records webhook.ingest outcome=ok for 2xx and 404 (preserving http_404) and outcome=error for 401/429/503", async () => {
    const writeDataPoint = vi.fn()
    const analyticsEnv = { ...env, ANALYTICS: { writeDataPoint } as unknown as AnalyticsEngineDataset }
    const encSecret = await encryptBotWebhookSecret(analyticsEnv, "wh_outcome_secret")

    // 404 unknown/deleted webhook
    mockGetBotWebhookByTokenHash.mockResolvedValueOnce(null)
    const notFoundRes = await ingestBotWebhook(
      new Request(`https://alook.ai/api/webhooks/bot/${validToken}`, { method: "POST", body: "{}" }),
      analyticsEnv,
      validToken,
    )
    expect(notFoundRes.status).toBe(404)

    // 401 invalid signature
    mockGetBotWebhookByTokenHash.mockResolvedValueOnce(
      makeWebhookRow({ provider: "github", signingSecretEnc: encSecret }),
    )
    const badSigRes = await ingestBotWebhook(
      new Request(`https://alook.ai/api/webhooks/bot/${validToken}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-GitHub-Event": "issues", "X-Hub-Signature-256": "sha256=0000" },
        body: "{}",
      }),
      analyticsEnv,
      validToken,
    )
    expect(badSigRes.status).toBe(401)

    // 429 rate limited
    mockCheckRateLimit.mockResolvedValueOnce({ allowed: false, retryAfterSec: 30 })
    const rateLimitedRes = await ingestBotWebhook(
      new Request(`https://alook.ai/api/webhooks/bot/${validToken}`, { method: "POST", body: "{}" }),
      analyticsEnv,
      validToken,
    )
    expect(rateLimitedRes.status).toBe(429)

    // 503 missing signing secret on configured provider
    mockGetBotWebhookByTokenHash.mockResolvedValueOnce(
      makeWebhookRow({ provider: "github", signingSecretEnc: null }),
    )
    const unconfiguredRes = await ingestBotWebhook(
      new Request(`https://alook.ai/api/webhooks/bot/${validToken}`, { method: "POST", body: "{}" }),
      analyticsEnv,
      validToken,
    )
    expect(unconfiguredRes.status).toBe(503)

    // 200 ok
    mockGetBotWebhookByTokenHash.mockResolvedValueOnce(makeWebhookRow({ provider: "generic", signingSecretEnc: null }))
    const okRes = await ingestBotWebhook(
      new Request(`https://alook.ai/api/webhooks/bot/${validToken}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ event: "ping" }),
      }),
      analyticsEnv,
      validToken,
    )
    expect(okRes.status).toBe(200)

    expect(writeDataPoint.mock.calls.map((c) => [c[0].blobs[1], c[0].blobs[6], c[0].blobs[8], c[0].blobs[9]])).toEqual([
      ["webhook.ingest", "unknown", "ok", "http_404"],
      ["webhook.ingest", "github", "error", "http_401"],
      ["webhook.ingest", "unknown", "error", "http_429"],
      ["webhook.ingest", "github", "error", "http_503"],
      ["webhook.ingest", "generic", "ok", ""],
    ])
  })

  it("filters payloads across GitHub, Sentry, Stripe, Linear, and Generic (JSON + plain text) while letting GitHub ping bypass filters", async () => {
    const signingSecret = "wh_filter_secret_123"
    const encSecret = await encryptBotWebhookSecret(env, signingSecret)

    // 1. GitHub workflow_run filtered out ("Cache Cleanup") vs allowed ("CI Gate" failure) + ping bypass
    const ghHook = makeWebhookRow({
      provider: "github",
      signingSecretEnc: encSecret,
      eventFilter: ["workflow_run.completed"],
      payloadFilter: {
        match: "all",
        rules: [
          { path: "workflow_run.conclusion", op: "eq", value: "failure" },
          { path: "workflow_run.name", op: "not_in", value: ["Cache Cleanup", "Auto-Tag"] },
        ],
      },
      coalesce: { windowSec: 60, keyPath: "workflow_run.name" },
    })
    mockGetBotWebhookByTokenHash.mockResolvedValue(ghHook)

    const pingBody = JSON.stringify({ zen: "Keep it logically awesome." })
    const pingMac = createHmac("sha256", signingSecret).update(pingBody, "utf8").digest("hex")
    const pingRes = await app.request(
      `https://alook.ai/api/webhooks/bot/${validToken}`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-GitHub-Event": "ping",
          "X-Hub-Signature-256": `sha256=${pingMac}`,
        },
        body: pingBody,
      },
      env,
    )
    expect(pingRes.status).toBe(200)
    await expect(pingRes.json()).resolves.toEqual({ ok: true, event: "ping" })

    const noisyBody = JSON.stringify({
      action: "completed",
      workflow_run: { name: "Cache Cleanup", conclusion: "failure" },
    })
    const noisyMac = createHmac("sha256", signingSecret).update(noisyBody, "utf8").digest("hex")
    const noisyRes = await app.request(
      `https://alook.ai/api/webhooks/bot/${validToken}`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-GitHub-Event": "workflow_run",
          "X-GitHub-Delivery": "gh-noisy",
          "X-Hub-Signature-256": `sha256=${noisyMac}`,
        },
        body: noisyBody,
      },
      env,
    )
    expect(noisyRes.status).toBe(200)
    await expect(noisyRes.json()).resolves.toEqual({ ok: true, ignored: "payload_filtered" })
    expect(mockCreateBotWebhookDelivery).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({
        status: "ignored",
        lastError: "payload_filtered",
        eventType: "workflow_run.completed",
      }),
    )

    // 2. Sentry payloadFilter
    mockGetBotWebhookByTokenHash.mockResolvedValueOnce(
      makeWebhookRow({
        provider: "sentry",
        signingSecretEnc: encSecret,
        payloadFilter: {
          match: "all",
          rules: [{ path: "data.issue.level", op: "in", value: ["error", "fatal"] }],
        },
      }),
    )
    const sentryBody = JSON.stringify({
      action: "created",
      data: { issue: { id: "42", level: "info", title: "Low priority notice" } },
    })
    const sentrySig = createHmac("sha256", signingSecret).update(sentryBody, "utf8").digest("hex")
    const sentryRes = await app.request(
      `https://alook.ai/api/webhooks/bot/${validToken}`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Sentry-Hook-Resource": "issue",
          "Sentry-Hook-Signature": sentrySig,
        },
        body: sentryBody,
      },
      env,
    )
    expect(sentryRes.status).toBe(200)
    await expect(sentryRes.json()).resolves.toEqual({ ok: true, ignored: "payload_filtered" })

    // 3. Stripe payloadFilter (livemode === true)
    mockGetBotWebhookByTokenHash.mockResolvedValueOnce(
      makeWebhookRow({
        provider: "stripe",
        signingSecretEnc: encSecret,
        payloadFilter: {
          match: "all",
          rules: [{ path: "livemode", op: "eq", value: true }],
        },
      }),
    )
    const stripeBody = JSON.stringify({ id: "evt_test_1", type: "invoice.payment_failed", livemode: false })
    const stripeTs = String(Math.floor(Date.now() / 1000))
    const stripeSig = createHmac("sha256", signingSecret)
      .update(`${stripeTs}.${stripeBody}`, "utf8")
      .digest("hex")
    const stripeRes = await app.request(
      `https://alook.ai/api/webhooks/bot/${validToken}`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Stripe-Signature": `t=${stripeTs},v1=${stripeSig}`,
        },
        body: stripeBody,
      },
      env,
    )
    expect(stripeRes.status).toBe(200)
    await expect(stripeRes.json()).resolves.toEqual({ ok: true, ignored: "payload_filtered" })

    // 4. Linear payloadFilter
    mockGetBotWebhookByTokenHash.mockResolvedValueOnce(
      makeWebhookRow({
        provider: "linear",
        signingSecretEnc: encSecret,
        payloadFilter: {
          match: "all",
          rules: [{ path: "data.priority", op: "eq", value: 1 }],
        },
      }),
    )
    const linearBody = JSON.stringify({
      action: "create",
      type: "Issue",
      webhookTimestamp: Date.now(),
      data: { id: "lin_1", title: "Urgent bug", priority: 1 },
    })
    const linearSig = createHmac("sha256", signingSecret).update(linearBody, "utf8").digest("hex")
    const linearRes = await app.request(
      `https://alook.ai/api/webhooks/bot/${validToken}`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Linear-Event": "Issue",
          "Linear-Signature": linearSig,
        },
        body: linearBody,
      },
      env,
    )
    expect(linearRes.status).toBe(200)
    await expect(linearRes.json()).resolves.toMatchObject({ ok: true, delivered: true })

    // 5. Generic JSON match + non-JSON plain text fail-closed
    const genericHook = makeWebhookRow({
      provider: "generic",
      signingSecretEnc: null,
      payloadFilter: {
        match: "all",
        rules: [{ path: "severity", op: "eq", value: "critical" }],
      },
    })
    mockGetBotWebhookByTokenHash.mockResolvedValue(genericHook)

    const genericMatchRes = await app.request(
      `https://alook.ai/api/webhooks/bot/${validToken}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ event: "alert", severity: "critical", title: "DB down" }),
      },
      env,
    )
    expect(genericMatchRes.status).toBe(200)
    await expect(genericMatchRes.json()).resolves.toMatchObject({ ok: true, delivered: true })

    const plainTextRes = await app.request(
      `https://alook.ai/api/webhooks/bot/${validToken}`,
      {
        method: "POST",
        headers: { "Content-Type": "text/plain" },
        body: "critical server alert plain text",
      },
      env,
    )
    expect(plainTextRes.status).toBe(200)
    await expect(plainTextRes.json()).resolves.toEqual({ ok: true, ignored: "payload_filtered" })

    // 6. Generic negative operators (neq, not_in, exists:false) fail closed on non-JSON and malformed JSON,
    //    while passing on valid JSON object `{}` with missing fields.
    mockGetBotWebhookByTokenHash.mockResolvedValue(
      makeWebhookRow({
        provider: "generic",
        signingSecretEnc: null,
        payloadFilter: {
          match: "all",
          rules: [
            { path: "workflow_run.name", op: "neq", value: "Cache Cleanup" },
            { path: "workflow_run.name", op: "not_in", value: ["Auto-Tag"] },
            { path: "debug", op: "exists", value: false },
          ],
        },
      }),
    )

    const plainTextNegRes = await app.request(
      `https://alook.ai/api/webhooks/bot/${validToken}`,
      {
        method: "POST",
        headers: { "Content-Type": "text/plain" },
        body: "plain text spam",
      },
      env,
    )
    expect(plainTextNegRes.status).toBe(200)
    await expect(plainTextNegRes.json()).resolves.toEqual({ ok: true, ignored: "payload_filtered" })

    const malformedJsonNegRes = await app.request(
      `https://alook.ai/api/webhooks/bot/${validToken}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{broken-json",
      },
      env,
    )
    expect(malformedJsonNegRes.status).toBe(200)
    await expect(malformedJsonNegRes.json()).resolves.toEqual({ ok: true, ignored: "payload_filtered" })

    const emptyObjNegRes = await app.request(
      `https://alook.ai/api/webhooks/bot/${validToken}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      },
      env,
    )
    expect(emptyObjNegRes.status).toBe(200)
    await expect(emptyObjNegRes.json()).resolves.toMatchObject({ ok: true, delivered: true })
  })

  it("coalesces burst webhooks with immediate-first dispatch, 0 D1 writes on suppression, distinct-key isolation, and eventType fallback", async () => {
    const seenCoalesceKeys = new Set<string>()
    mockCheckRateLimit.mockImplementation(async (_env, name: string, key: string) => {
      if (name === "webhook:coalesce") {
        if (seenCoalesceKeys.has(key)) {
          return { allowed: false, retryAfterSec: 47 }
        }
        seenCoalesceKeys.add(key)
      }
      return { allowed: true }
    })

    mockGetBotWebhookByTokenHash.mockResolvedValue(
      makeWebhookRow({
        provider: "generic",
        signingSecretEnc: null,
        coalesce: { windowSec: 60, keyPath: "service" },
      }),
    )

    // 1st hit for service=api dispatches immediately
    const firstRes = await app.request(
      `https://alook.ai/api/webhooks/bot/${validToken}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ event: "error", service: "api", message: "boom 1" }),
      },
      env,
    )
    expect(firstRes.status).toBe(200)
    await expect(firstRes.json()).resolves.toMatchObject({ ok: true, delivered: true })
    expect(mockCreateBotWebhookDelivery).toHaveBeenCalledTimes(1)
    expect(mockCheckRateLimit).toHaveBeenCalledWith(
      env,
      "webhook:coalesce",
      expect.stringMatching(/^wh_1:[0-9a-f]{32}$/),
      { windowMs: 60_000 },
    )

    // 2nd hit for same service=api is suppressed with 0 D1 delivery writes
    const suppressedRes = await app.request(
      `https://alook.ai/api/webhooks/bot/${validToken}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ event: "error", service: "api", message: "boom 2" }),
      },
      env,
    )
    expect(suppressedRes.status).toBe(200)
    await expect(suppressedRes.json()).resolves.toEqual({
      ok: true,
      ignored: "coalesced",
      retryAfterSec: 47,
    })
    expect(mockCreateBotWebhookDelivery).toHaveBeenCalledTimes(1)

    // Distinct keyPath value (service=billing) dispatches immediately
    const distinctRes = await app.request(
      `https://alook.ai/api/webhooks/bot/${validToken}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ event: "error", service: "billing", message: "boom 3" }),
      },
      env,
    )
    expect(distinctRes.status).toBe(200)
    await expect(distinctRes.json()).resolves.toMatchObject({ ok: true, delivered: true })
    expect(mockCreateBotWebhookDelivery).toHaveBeenCalledTimes(2)

    // Missing keyPath falls back to per-eventType coalescing
    const fallback1 = await app.request(
      `https://alook.ai/api/webhooks/bot/${validToken}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ event: "disk_full", host: "n1" }),
      },
      env,
    )
    expect(fallback1.status).toBe(200)
    await expect(fallback1.json()).resolves.toMatchObject({ ok: true, delivered: true })
    expect(mockCreateBotWebhookDelivery).toHaveBeenCalledTimes(3)

    const fallback2 = await app.request(
      `https://alook.ai/api/webhooks/bot/${validToken}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ event: "disk_full", host: "n2" }),
      },
      env,
    )
    expect(fallback2.status).toBe(200)
    await expect(fallback2.json()).resolves.toEqual({
      ok: true,
      ignored: "coalesced",
      retryAfterSec: 47,
    })
    expect(mockCreateBotWebhookDelivery).toHaveBeenCalledTimes(3)
  })

  it("enforces webhook:ingestIp before per-token shard tracking and collapses unsigned Feishu failures to uniform 401", async () => {
    const feishuEnv = { ...env, ENCRYPTION_KEY: Buffer.alloc(32, 9).toString("base64") } as ApiEnv
    mockCheckRateLimit.mockImplementationOnce(async (_env, name: string) => {
      expect(name).toBe("webhook:ingestIp")
      return { allowed: false, retryAfterSec: 42 }
    })

    const ipLimitedRes = await ingestBotWebhook(
      new Request("https://alook.ai/api/webhooks/bot/bwh_randomtoken1234567890", {
        method: "POST",
        headers: { "cf-connecting-ip": "198.51.100.77" },
        body: "{}",
      }),
      feishuEnv,
      "bwh_randomtoken1234567890",
    )
    expect(ipLimitedRes.status).toBe(429)
    expect(ipLimitedRes.headers.get("Retry-After")).toBe("42")
    expect(mockCheckRateLimit).toHaveBeenCalledTimes(1)
    expect(mockCheckRateLimit).toHaveBeenCalledWith(feishuEnv, "webhook:ingestIp", expect.any(String))
    expect(mockGetBotWebhookByTokenHash).not.toHaveBeenCalled()

    const encryptKey = "feishu-encrypt-secret-key"
    const encryptBytes = (plaintext: Buffer) => {
      const iv = Buffer.alloc(16, 7)
      const cipher = createCipheriv("aes-256-cbc", createHash("sha256").update(encryptKey, "utf8").digest(), iv)
      return Buffer.concat([iv, cipher.update(plaintext), cipher.final()]).toString("base64")
    }
    const postFeishu = (encrypt: string) =>
      ingestBotWebhook(
        new Request(`https://alook.ai/api/webhooks/bot/${validToken}`, { method: "POST", body: JSON.stringify({ encrypt }) }),
        feishuEnv,
        validToken,
      )
    const outboundCredsEnc = await encryptOutboundImCreds(feishuEnv, {
      platform: "feishu", appId: "cli_123", appSecret: "app_sec", verificationToken: "vt_123", encryptKey,
    })
    const baseWebhook = makeWebhookRow({
      id: "wh_fs_1", name: "Feishu", provider: "feishu", category: "im", outboundCredsEnc,
      config: { ...DEFAULT_BOT_IM_CONFIG }, eventFilter: null,
    })
    mockGetBotWebhookByTokenHash.mockResolvedValue(baseWebhook)

    for (const encrypt of [
      Buffer.alloc(32, 0xaa).toString("base64"),
      encryptBytes(Buffer.from("not-json")),
      encryptBytes(Buffer.from(JSON.stringify({ type: "event_callback" }))),
      encryptBytes(Buffer.from(JSON.stringify({ type: "url_verification", token: "wrong", challenge: "c1" }))),
    ]) {
      const res = await postFeishu(encrypt)
      expect(res.status).toBe(401)
      await expect(res.json()).resolves.toEqual({ error: "invalid webhook request" })
    }

    mockGetBotWebhookByTokenHash.mockResolvedValueOnce({
      ...baseWebhook,
      config: { ...DEFAULT_BOT_IM_CONFIG, feishuVerifiedAtMs: 1_700_000_000_000 },
    })
    const postVerifiedRes = await postFeishu(
      encryptBytes(Buffer.from(JSON.stringify({ type: "url_verification", token: "vt_123", challenge: "c2" }))),
    )
    expect(postVerifiedRes.status).toBe(401)
  })

  it("checks webhook:ingest only after D1 finds an active webhook and returns 404 for unknown/soft-deleted tokens (RedTeam P2-1 & P2-6)", async () => {
    mockCheckRateLimit.mockClear()
    mockGetBotWebhookByTokenHash.mockResolvedValueOnce(null)
    const missingToken = "bwh_" + "z".repeat(32)
    const res = await ingestBotWebhook(
      new Request(`https://alook.ai/api/webhooks/bot/${missingToken}`, {
        method: "POST",
        headers: { "CF-Connecting-IP": "203.0.113.10", "Content-Type": "application/json" },
        body: JSON.stringify({ hello: "world" }),
      }),
      env,
      missingToken,
    )
    expect(res.status).toBe(404)
    expect(mockCheckRateLimit).toHaveBeenCalledTimes(1)
    expect(mockCheckRateLimit.mock.calls[0]?.[1]).toBe("webhook:ingestIp")
    expect(mockCheckRateLimit.mock.calls.some((call) => call[1] === "webhook:ingest")).toBe(false)
    expect(mockCreateBotWebhookDelivery).not.toHaveBeenCalled()
  })

  it("emits webhook.ingest internal_error telemetry and rethrows when an unexpected error occurs", async () => {
    const writeDataPoint = vi.fn()
    mockGetBotWebhookByTokenHash.mockRejectedValueOnce(new Error("d1_unavailable"))
    await expect(
      ingestBotWebhook(
        new Request(`https://alook.ai/api/webhooks/bot/${validToken}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ hello: "world" }),
        }),
        { ...env, ANALYTICS: { writeDataPoint } as unknown as AnalyticsEngineDataset },
        validToken,
      ),
    ).rejects.toThrow("d1_unavailable")
    expect(writeDataPoint).toHaveBeenCalledWith(expect.objectContaining({
      blobs: ["operation", "webhook.ingest", "", "api", "server", expect.any(String), "unknown", "", "error", "internal_error", ""],
    }))
  })

  it("bound-parallelizes inbound Slack/Feishu multi-attachment ingest with order preservation, failure isolation, and CACHE_KV pre-warm guard", async () => {
    const makeMediaEnv = (seed: number, extra: Partial<ApiEnv> = {}) => ({
      ...env,
      ENCRYPTION_KEY: Buffer.alloc(32, seed).toString("base64"),
      COMMUNITY_MEDIA: {
        put: vi.fn(async (_key: string, body: Uint8Array) => ({
          size: body.byteLength,
          checksums: { sha256: await crypto.subtle.digest("SHA-256", body as BufferSource) },
        })),
      } as unknown as R2Bucket,
      ...extra,
    }) as ApiEnv
    let attSeq = 0
    mockCreateAttachment.mockImplementation(async (_db: unknown, d: { filename: string; contentType: string; size: number }) => ({
      id: `att_in_${++attSeq}`, filename: d.filename, contentType: d.contentType, size: d.size,
    }))
    let lastPrompt = ""
    mockCreateBotWebhookDelivery.mockImplementation(async (_db: unknown, input: { promptText: string }) => {
      lastPrompt = input.promptText
      return {
        inserted: true,
        delivery: {
          id: "whd_in_1", webhookId: "wh_in", ownerUserId: "owner_1", botUserId: "bot_1",
          externalDeliveryId: "ev_in", eventType: "im.message", summary: "files",
          promptText: input.promptText, status: "pending", lastError: null,
          createdAtMs: Date.now(), updatedAtMs: Date.now(),
        },
      }
    })
    const postWebhook = (body: string, targetEnv: ApiEnv, headers: Record<string, string> = {}) =>
      ingestBotWebhook(
        new Request(`https://alook.ai/api/webhooks/bot/${validToken}`, {
          method: "POST",
          headers: { "Content-Type": "application/json", ...headers },
          body,
        }),
        targetEnv,
        validToken,
      )

    const delay = (ms: number) => new Promise((r) => setTimeout(r, ms))
    const origFetch = globalThis.fetch
    try {
      // 1. Slack: out-of-order downloads preserve order and isolate a 404 middle file
      const slackSecret = "slack-signing-secret-test"
      const slackEnv = makeMediaEnv(5)
      mockGetBotWebhookByTokenHash.mockResolvedValueOnce(makeWebhookRow({
        id: "wh_sl_in", name: "Slack IM", provider: "slack", category: "im", eventFilter: null,
        signingSecretEnc: await encryptBotWebhookSecret(slackEnv, slackSecret),
        outboundCredsEnc: await encryptOutboundImCreds(slackEnv, { platform: "slack", botToken: "xoxb-inbound-test" }),
        config: { ...DEFAULT_BOT_IM_CONFIG, accessPolicy: "allowlist", allowedSenders: ["U_SENDER"] },
      }))
      let active = 0
      let peak = 0
      globalThis.fetch = vi.fn(async (url: string | URL | Request) => {
        const s = String(url)
        active += 1
        peak = Math.max(peak, active)
        try {
          await delay(s.includes("file_0") ? 30 : s.includes("file_1") ? 5 : 10)
          if (s.includes("file_1")) return new Response("not found", { status: 404 })
          return new Response(new Uint8Array([10, 20]), { status: 200, headers: { "content-type": s.includes("file_2") ? "image/png" : "text/plain" } })
        } finally {
          active -= 1
        }
      }) as unknown as typeof fetch

      const slackBody = JSON.stringify({
        type: "event_callback",
        event_id: "EvMultiAtt1",
        event: {
          type: "message", channel: "D12345", channel_type: "im", user: "U_SENDER", ts: "1700000000.000100", text: "check",
          files: [
            { id: "F0", name: "first.txt", mimetype: "text/plain", size: 2, url_private_download: "https://files.slack.com/files-pri/T1/file_0.txt" },
            { id: "F1", name: "broken.txt", mimetype: "text/plain", size: 2, url_private_download: "https://files.slack.com/files-pri/T1/file_1.txt" },
            { id: "F2", name: "third.png", mimetype: "image/png", size: 2, url_private_download: "https://files.slack.com/files-pri/T1/file_2.png" },
          ],
        },
      })
      const ts = String(Math.floor(Date.now() / 1000))
      const sig = `v0=${createHmac("sha256", slackSecret).update(`v0:${ts}:${slackBody}`, "utf8").digest("hex")}`
      expect((await postWebhook(slackBody, slackEnv, { "x-slack-request-timestamp": ts, "x-slack-signature": sig })).status).toBe(200)
      expect(peak).toBeGreaterThan(1)
      expect(lastPrompt.indexOf("first.txt")).toBeGreaterThan(-1)
      expect(lastPrompt.indexOf("third.png")).toBeGreaterThan(lastPrompt.indexOf("first.txt"))
      expect(lastPrompt).not.toContain("broken.txt")
      expect(mockCreateAttachment).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ uploadScope: "im_inbound" }),
      )
      const upsertCall = mockUpsertBotImReplyRef.mock.calls.at(-1)?.[1] as { targetJson?: string }
      expect(JSON.parse(upsertCall.targetJson ?? "{}")).toMatchObject({
        platform: "slack",
        channel: "D12345",
        senderId: "U_SENDER",
      })

      // 2. Feishu: CACHE_KV auth failure short-circuits (1 auth call); missing CACHE_KV skips pre-warm (3 auth calls, not 4)
      const baseFsEnv = makeMediaEnv(7)
      const fsRow = makeWebhookRow({
        id: "wh_fs_in", name: "Feishu IM", provider: "feishu", category: "im", signingSecretEnc: null, eventFilter: null,
        outboundCredsEnc: await encryptOutboundImCreds(baseFsEnv, { platform: "feishu", appId: "cli_1", appSecret: "sec_1", verificationToken: "vt_1" }),
        config: { ...DEFAULT_BOT_IM_CONFIG, accessPolicy: "allowlist", allowedSenders: ["ou_sender"] },
      })
      const fsBody = (eventId: string) => JSON.stringify({
        schema: "2.0",
        header: { event_id: eventId, event_type: "im.message.receive_v1", token: "vt_1" },
        event: {
          sender: { sender_type: "user", sender_id: { open_id: "ou_sender" } },
          message: {
            message_id: `om_${eventId}`, chat_id: "oc_1", chat_type: "p2p", message_type: "post",
            content: JSON.stringify({ title: "Imgs", content: [[{ tag: "img", image_key: "i1" }, { tag: "img", image_key: "i2" }, { tag: "img", image_key: "i3" }]] }),
          },
        },
      })

      let authCalls = 0
      globalThis.fetch = vi.fn(async (url: string | URL | Request) => {
        if (String(url).includes("tenant_access_token")) {
          authCalls += 1
          return Response.json({ code: 99991663, msg: "bad secret" }, { status: 400 })
        }
        return new Response(new Uint8Array([1]), { status: 200 })
      }) as unknown as typeof fetch
      mockGetBotWebhookByTokenHash.mockResolvedValueOnce(fsRow)
      const kvEnv = makeMediaEnv(7, {
        CACHE_KV: { get: async () => null, put: async () => {}, delete: async () => {} } as unknown as KVNamespace,
      })
      expect((await postWebhook(fsBody("ev_fs_fail"), kvEnv)).status).toBe(200)
      expect(authCalls).toBe(1)

      authCalls = 0
      globalThis.fetch = vi.fn(async (url: string | URL | Request) => {
        if (String(url).includes("tenant_access_token")) {
          authCalls += 1
          return Response.json({ code: 0, tenant_access_token: "tok_nokv", expire: 7200 })
        }
        return new Response(new Uint8Array([1, 2]), { status: 200, headers: { "content-type": "image/png" } })
      }) as unknown as typeof fetch
      mockGetBotWebhookByTokenHash.mockResolvedValueOnce(fsRow)
      expect((await postWebhook(fsBody("ev_fs_nokv"), baseFsEnv)).status).toBe(200)
      expect(authCalls).toBe(3)
    } finally {
      globalThis.fetch = origFetch
    }
  })

  it(
    "hardens Linear timestamp/type, GitHub form payload validation, and body-hash dedup",
    async () => {
    const signingSecret = "wh_replay_hardening_secret"
    const encSecret = await encryptBotWebhookSecret(env, signingSecret)
    const signHex = (body: string) => createHmac("sha256", signingSecret).update(body, "utf8").digest("hex")

    // 1. Linear: reject missing/stale/future webhookTimestamp; derive eventType from signed body
    mockGetBotWebhookByTokenHash.mockResolvedValue(
      makeWebhookRow({
        provider: "linear",
        signingSecretEnc: encSecret,
        eventFilter: ["issue.create"],
      }),
    )
    const nowMs = Date.now()
    for (const badBody of [
      JSON.stringify({ action: "create", type: "Issue", data: { id: "l0" } }),
      JSON.stringify({ action: "create", type: "Issue", webhookTimestamp: nowMs - 301_000, data: { id: "l1" } }),
      JSON.stringify({ action: "create", type: "Issue", webhookTimestamp: nowMs + 301_000, data: { id: "l2" } }),
      JSON.stringify({ action: "create", type: "Issue", webhookTimestamp: "not-a-number", data: { id: "l3" } }),
    ]) {
      const res = await app.request(
        `https://alook.ai/api/webhooks/bot/${validToken}`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Linear-Event": "Issue",
            "Linear-Signature": signHex(badBody),
          },
          body: badBody,
        },
        env,
      )
      expect(res.status, badBody).toBe(401)
    }

    // Unsigned Linear-Event: Issue header MUST NOT bypass eventFilter when signed body has no type or a different type
    for (const spoofedBody of [
      JSON.stringify({ action: "create", webhookTimestamp: nowMs, data: { id: "l_notype" } }),
      JSON.stringify({ action: "create", type: "Comment", webhookTimestamp: nowMs, data: { id: "l_comment" } }),
    ]) {
      const res = await app.request(
        `https://alook.ai/api/webhooks/bot/${validToken}`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Linear-Event": "Issue",
            "Linear-Signature": signHex(spoofedBody),
          },
          body: spoofedBody,
        },
        env,
      )
      expect(res.status).toBe(200)
      await expect(res.json()).resolves.toEqual({ ok: true, ignored: "event_filtered" })
    }

    // Signed body type: "Issue" passes even if unsigned Linear-Event header lies
    const validLinearBody = JSON.stringify({
      action: "create",
      type: "Issue",
      webhookTimestamp: nowMs,
      data: { id: "l_ok", title: "Real issue" },
    })
    const seenKeys = new Set<string>()
    mockCreateBotWebhookDelivery.mockImplementation(async (_db, input) => {
      const key = input.externalDeliveryId as string | null
      const dup = key !== null && seenKeys.has(key)
      if (key !== null) seenKeys.add(key)
      return {
        inserted: !dup,
        delivery: {
          id: "whd_dedup",
          sourceId: input.webhookId,
          status: dup ? "dispatched" : (input.status ?? "pending"),
          lastError: null,
          createdAtMs: Date.now(),
        },
      }
    })
    const linearOk = await app.request(
      `https://alook.ai/api/webhooks/bot/${validToken}`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Linear-Event": "Comment",
          "Linear-Delivery": "lin-deliv-1",
          "Linear-Signature": signHex(validLinearBody),
        },
        body: validLinearBody,
      },
      env,
    )
    expect(linearOk.status).toBe(200)
    await expect(linearOk.json()).resolves.toMatchObject({ ok: true, delivered: true })

    // Replaying exact signed Linear body with rotated Linear-Delivery header MUST dedup via deterministic body hash
    const linearReplay = await app.request(
      `https://alook.ai/api/webhooks/bot/${validToken}`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Linear-Event": "Issue",
          "Linear-Delivery": "lin-deliv-rotated-2",
          "Linear-Signature": signHex(validLinearBody),
        },
        body: validLinearBody,
      },
      env,
    )
    expect(linearReplay.status).toBe(200)
    await expect(linearReplay.json()).resolves.toEqual({ ok: true, duplicate: true, deliveryId: "whd_dedup" })

    // 2. GitHub: reject form-urlencoded missing/empty payload (prevent Content-Type downgrade to {}),
    //    and dedup replays despite rotated or omitted X-GitHub-Delivery
    mockGetBotWebhookByTokenHash.mockResolvedValue(
      makeWebhookRow({ provider: "github", signingSecretEnc: encSecret }),
    )
    const rawJsonBody = JSON.stringify({ action: "opened", issue: { number: 7 } })
    const smuggledJsonBody = JSON.stringify({
      action: "created",
      comment: { body: `pwn &payload=${encodeURIComponent(rawJsonBody)}& end` },
    })
    const trailingParamFormBody = `payload=${encodeURIComponent(rawJsonBody)}&extra=1`
    for (const badFormBody of [
      rawJsonBody,
      smuggledJsonBody,
      trailingParamFormBody,
      "foo=bar",
      "payload=",
      "payload=%20%20",
    ]) {
      const res = await app.request(
        `https://alook.ai/api/webhooks/bot/${validToken}`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            "X-GitHub-Event": "issues",
            "X-Hub-Signature-256": `sha256=${signHex(badFormBody)}`,
          },
          body: badFormBody,
        },
        env,
      )
      expect(res.status, badFormBody).toBe(400)
    }

    const validFormBody = `payload=${encodeURIComponent(rawJsonBody)}`
    const ghFirst = await app.request(
      `https://alook.ai/api/webhooks/bot/${validToken}`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          "X-GitHub-Event": "issues",
          "X-GitHub-Delivery": "gh-1",
          "X-Hub-Signature-256": `sha256=${signHex(validFormBody)}`,
        },
        body: validFormBody,
      },
      env,
    )
    expect(ghFirst.status).toBe(200)
    await expect(ghFirst.json()).resolves.toMatchObject({ ok: true, delivered: true })

    const ghReplay = await app.request(
      `https://alook.ai/api/webhooks/bot/${validToken}`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          "X-GitHub-Event": "issues",
          "X-GitHub-Delivery": "gh-rotated-2",
          "X-Hub-Signature-256": `sha256=${signHex(validFormBody)}`,
        },
        body: validFormBody,
      },
      env,
    )
    expect(ghReplay.status).toBe(200)
    await expect(ghReplay.json()).resolves.toEqual({ ok: true, duplicate: true, deliveryId: "whd_dedup" })

    // 3. Sentry: dedup replays despite rotated/omitted Request-ID header
    mockGetBotWebhookByTokenHash.mockResolvedValue(
      makeWebhookRow({ provider: "sentry", signingSecretEnc: encSecret }),
    )
    const sentryBody = JSON.stringify({ action: "created", data: { issue: { id: "s_1", title: "Boom" } } })
    const sentryFirst = await app.request(
      `https://alook.ai/api/webhooks/bot/${validToken}`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Sentry-Hook-Resource": "issue",
          "Request-ID": "req-1",
          "Sentry-Hook-Signature": signHex(sentryBody),
        },
        body: sentryBody,
      },
      env,
    )
    expect(sentryFirst.status).toBe(200)
    await expect(sentryFirst.json()).resolves.toMatchObject({ ok: true, delivered: true })

    const sentryReplay = await app.request(
      `https://alook.ai/api/webhooks/bot/${validToken}`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Sentry-Hook-Resource": "issue",
          "Request-ID": "req-rotated-2",
          "Sentry-Hook-Signature": signHex(sentryBody),
        },
        body: sentryBody,
      },
      env,
    )
    expect(sentryReplay.status).toBe(200)
    await expect(sentryReplay.json()).resolves.toEqual({ ok: true, duplicate: true, deliveryId: "whd_dedup" })
  })

  it("skips cloud IM media ingestion before fetching or writing R2/D1 when dedupeKey already exists", async () => {
    const slackSecret = "slack-replay-media-secret"
    const r2Put = vi.fn()
    const mediaEnv = {
      ...env,
      ENCRYPTION_KEY: Buffer.alloc(32, 11).toString("base64"),
      COMMUNITY_MEDIA: { put: r2Put } as unknown as R2Bucket,
    } as ApiEnv
    mockGetBotWebhookByTokenHash.mockResolvedValue(
      makeWebhookRow({
        id: "wh_sl_replay",
        name: "Slack IM",
        provider: "slack",
        category: "im",
        eventFilter: null,
        signingSecretEnc: await encryptBotWebhookSecret(mediaEnv, slackSecret),
        outboundCredsEnc: await encryptOutboundImCreds(mediaEnv, { platform: "slack", botToken: "xoxb-replay-test" }),
        config: { ...DEFAULT_BOT_IM_CONFIG, accessPolicy: "allowlist", allowedSenders: ["U_ALLOWED"] },
      }),
    )

    const fetchSpy = vi.fn(async () => new Response(new Uint8Array([1, 2, 3]), { status: 200 }))
    const origFetch = globalThis.fetch
    globalThis.fetch = fetchSpy as unknown as typeof fetch
    try {
      const slackBody = JSON.stringify({
        type: "event_callback",
        event_id: "EvReplayMedia1",
        event: {
          type: "message",
          channel: "D123",
          channel_type: "im",
          user: "U_ALLOWED",
          ts: "1700000000.000200",
          text: "photo",
          files: [
            {
              id: "F_REPLAY",
              name: "big.png",
              mimetype: "image/png",
              size: 1024,
              url_private_download: "https://files.slack.com/files-pri/T1/big.png",
            },
          ],
        },
      })
      const ts = String(Math.floor(Date.now() / 1000))
      const sig = `v0=${createHmac("sha256", slackSecret).update(`v0:${ts}:${slackBody}`, "utf8").digest("hex")}`

      // 1) Existing dispatched delivery -> return duplicate=true with 0 external fetches, 0 R2 puts, 0 D1 writes.
      mockGetPrivateInboxEventByDedupeKey.mockResolvedValueOnce({
        id: "whd_existing_disp",
        sourceKind: "webhook",
        sourceId: "wh_sl_replay",
        status: "dispatched",
        createdAtMs: Date.now() - 5_000,
      })
      const dupRes = await ingestBotWebhook(
        new Request(`https://alook.ai/api/webhooks/bot/${validToken}`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-slack-request-timestamp": ts,
            "x-slack-signature": sig,
          },
          body: slackBody,
        }),
        mediaEnv,
        validToken,
      )
      expect(dupRes.status).toBe(200)
      await expect(dupRes.json()).resolves.toEqual({ ok: true, duplicate: true, deliveryId: "whd_existing_disp" })
      expect(fetchSpy).not.toHaveBeenCalled()
      expect(r2Put).not.toHaveBeenCalled()
      expect(mockCreateAttachment).not.toHaveBeenCalled()
      expect(mockCreateBotWebhookDelivery).not.toHaveBeenCalled()

      // 2) Existing pending delivery -> re-dispatch existing row with 0 duplicate media downloads/uploads.
      mockGetPrivateInboxEventByDedupeKey.mockResolvedValueOnce({
        id: "whd_existing_pend",
        sourceKind: "webhook",
        sourceId: "wh_sl_replay",
        status: "pending",
        createdAtMs: Date.now() - 60_000,
      })
      mockDispatchBotPrivateInboxEvent.mockResolvedValueOnce({
        outcome: "dispatched",
        event: { id: "whd_existing_pend", status: "dispatched", lastError: null },
      })
      const retryRes = await ingestBotWebhook(
        new Request(`https://alook.ai/api/webhooks/bot/${validToken}`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-slack-request-timestamp": ts,
            "x-slack-signature": sig,
          },
          body: slackBody,
        }),
        mediaEnv,
        validToken,
      )
      expect(retryRes.status).toBe(200)
      await expect(retryRes.json()).resolves.toMatchObject({ ok: true, delivered: true, deliveryId: "whd_existing_pend" })
      expect(fetchSpy).not.toHaveBeenCalled()
      expect(r2Put).not.toHaveBeenCalled()
      expect(mockCreateAttachment).not.toHaveBeenCalled()
      expect(mockCreateBotWebhookDelivery).not.toHaveBeenCalled()
    } finally {
      globalThis.fetch = origFetch
    }
  })
})
