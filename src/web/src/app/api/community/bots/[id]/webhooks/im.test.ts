import { createHash, createHmac } from "node:crypto"
import { readFileSync, readdirSync } from "node:fs"
import { createRequire } from "node:module"
import { resolve } from "node:path"
import type { SQLInputValue } from "node:sqlite"
import { NextRequest } from "next/server"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createDb, queries, type Database } from "@alook/shared/db"

const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite")

function createInMemoryR2() {
  const store = new Map<string, { bytes: Uint8Array; sha256: Buffer; contentType?: string }>()
  return {
    async put(key: string, value: Blob | ArrayBuffer | Uint8Array | string, opts?: { sha256?: string }) {
      const bytes =
        value instanceof Uint8Array
          ? value
          : value instanceof ArrayBuffer
            ? new Uint8Array(value)
            : typeof value === "string"
              ? new TextEncoder().encode(value)
              : new Uint8Array(await value.arrayBuffer())
      const digest = createHash("sha256").update(bytes).digest()
      if (opts?.sha256 && digest.toString("hex") !== opts.sha256) {
        throw new Error("sha256 mismatch")
      }
      store.set(key, {
        bytes,
        sha256: digest,
        contentType: value instanceof Blob ? value.type : undefined,
      })
      return { size: bytes.byteLength, checksums: { sha256: digest } }
    },
    async head(key: string) {
      const item = store.get(key)
      if (!item) return null
      return { size: item.bytes.byteLength, checksums: { sha256: item.sha256 } }
    },
    async get(key: string) {
      const item = store.get(key)
      if (!item) return null
      return {
        size: item.bytes.byteLength,
        httpMetadata: item.contentType ? { contentType: item.contentType } : {},
        async arrayBuffer() {
          const copy = new Uint8Array(item.bytes.byteLength)
          copy.set(item.bytes)
          return copy.buffer
        },
      }
    },
  }
}

const mocks = vi.hoisted(() => ({
  db: null as unknown as Database,
  env: {
    ENCRYPTION_KEY: "test-im-encryption-key-secret",
    COMMUNITY_MEDIA: null as unknown as R2Bucket,
  } as unknown as Env,
  userId: "owner_1",
  actor: {
    kind: "bot" as "bot" | "human",
    userId: "bot_1",
    machineId: "mach_1",
    ownerUserId: "owner_1",
  } as Record<string, unknown>,
  machineId: "mach_1",
  pushBotEventToMachine: vi.fn(async () => ({ sent: 1 })),
  wsDoFetch: vi.fn(async () => new Response(JSON.stringify({ sent: 1, unsupported: 0 }), { status: 200 })),
}))

vi.mock("@/lib/db", () => ({
  getDb: () => mocks.db,
  getPrimaryDb: () => mocks.db,
}))

vi.mock("@/lib/rate-limit", () => ({
  checkRateLimit: vi.fn(async () => ({ allowed: true, retryAfterSec: 0 })),
}))

vi.mock("@/lib/broadcast", () => ({
  wsDoFetch: (...args: unknown[]) => (mocks.wsDoFetch as (...a: unknown[]) => unknown)(...args),
}))

vi.mock("@/lib/community/bots/bot-push", () => ({
  pushBotEventToMachine: (...args: unknown[]) =>
    (mocks.pushBotEventToMachine as (...a: unknown[]) => unknown)(...args),
}))

vi.mock("@/lib/middleware/env", () => ({
  withEnv: (handler: (req: NextRequest, ctx: any) => Promise<Response>) => {
    return (req: NextRequest, routeCtx?: { params?: Promise<Record<string, string>> }) =>
      Promise.resolve(routeCtx?.params).then((params) =>
        handler(req, { env: mocks.env, params: params ?? {} }),
      )
  },
}))

vi.mock("@/lib/middleware/auth-policy", () => ({
  withAuth: (_policy: unknown, handler: (req: NextRequest, ctx: any) => Promise<Response>) => {
    return (req: NextRequest, routeCtx?: { params?: Promise<Record<string, string>> }) =>
      Promise.resolve(routeCtx?.params).then((params) =>
        handler(req, {
          env: mocks.env,
          userId: mocks.userId,
          machineId: mocks.machineId,
          actor: mocks.actor,
          params: params ?? {},
        }),
      )
  },
}))

vi.mock("@/lib/middleware/community-actor", () => ({
  communityActorPolicy: () => ({}),
  requireBot: (actor: typeof mocks.actor) => ({ ok: true, bot: actor }),
}))

vi.mock("@/lib/middleware/community-daemon-auth", () => ({
  machineAuthPolicy: {},
}))

import { GET as listTriggers, POST as createTrigger } from "./route"
import { DELETE as deleteTrigger, PATCH as updateTrigger } from "./[webhookId]/route"
import { POST as allowSender } from "./[webhookId]/allow-sender/route"
import { GET as getImQr, POST as startImQr } from "./[webhookId]/im-qr/route"
import { POST as ingestWebhook } from "@/app/api/webhooks/bot/[token]/route"
import { POST as externalSend } from "@/app/api/community/messages/external-send/route"
import { GET as getDaemonImTriggers } from "@/app/api/community/daemon/im-triggers/route"
import { POST as reportDaemonImDelivery } from "@/app/api/community/daemon/im-deliveries/route"

const migrationsDir = resolve(import.meta.dirname, "../../../../../../../migrations")

function createMigratedSqlite(): { sqlite: InstanceType<typeof DatabaseSync>; db: Database } {
  const sqlite = new DatabaseSync(":memory:")
  sqlite.exec("PRAGMA foreign_keys=ON")
  for (const file of readdirSync(migrationsDir).filter((f) => f.endsWith(".sql")).sort()) {
    sqlite.exec(readFileSync(resolve(migrationsDir, file), "utf8"))
  }
  const binding = {
    prepare(sql: string) {
      let values: SQLInputValue[] = []
      const execute = (arrays: boolean) => {
        const statement = sqlite.prepare(sql)
        statement.setReturnArrays(arrays)
        return statement.all(...values)
      }
      const prepared = {
        bind(...bindings: SQLInputValue[]) {
          values = bindings
          return prepared
        },
        async raw() {
          return execute(true)
        },
        async all() {
          return { success: true, results: execute(false) }
        },
        async run() {
          return { success: true, meta: sqlite.prepare(sql).run(...values) }
        },
      }
      return prepared
    },
  }
  return { sqlite, db: createDb(binding as unknown as D1Database) }
}

describe("IM Triggers end-to-end backend routes", () => {
  let sqlite: InstanceType<typeof DatabaseSync>
  const originalFetch = globalThis.fetch

  beforeEach(() => {
    const created = createMigratedSqlite()
    sqlite = created.sqlite
    mocks.db = created.db
    ;(mocks.env as unknown as { COMMUNITY_MEDIA: unknown }).COMMUNITY_MEDIA = createInMemoryR2()
    mocks.userId = "owner_1"
    mocks.machineId = "mach_1"
    mocks.pushBotEventToMachine.mockClear()
    mocks.wsDoFetch.mockReset()
    mocks.wsDoFetch.mockImplementation(
      async () => new Response(JSON.stringify({ sent: 1, unsupported: 0 }), { status: 200 }),
    )

    const nowIso = "2026-11-28T00:00:00.000Z"
    sqlite
      .prepare(
        `INSERT INTO user (id, name, email, emailVerified, avatarVersion, createdAt, updatedAt, isBot, ownerUserId, discriminator)
         VALUES (?, ?, ?, 1, 0, ?, ?, ?, ?, ?)`,
      )
      .run("owner_1", "gus", "gus@test.local", nowIso, nowIso, 0, null, "1813")
    sqlite
      .prepare(
        `INSERT INTO user (id, name, email, emailVerified, avatarVersion, createdAt, updatedAt, isBot, ownerUserId, discriminator)
         VALUES (?, ?, ?, 1, 0, ?, ?, ?, ?, ?)`,
      )
      .run("bot_1", "Claudette", "bot1@test.local", nowIso, nowIso, 1, "owner_1", "5211")
    sqlite
      .prepare(
        `INSERT INTO community_machine (id, user_id, hostname, display_name, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run("mach_1", "owner_1", "mbp", "MacBook Pro", "online", nowIso, nowIso)
    sqlite
      .prepare(
        `INSERT INTO community_bot_binding (user_id, machine_id, runtime, is_active, created_at)
         VALUES (?, ?, ?, 1, ?)`,
      )
      .run("bot_1", "mach_1", "codex", nowIso)
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
    sqlite.close()
  })

  it("handles Telegram auto-registration, allowlist block -> one-click allow -> NDJSON wake -> external-send reply -> deleteWebhook", async () => {
    let registeredSecret = ""
    let sentTelegramBody: Record<string, unknown> | null = null
    let deletedWebhookCalled = false

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.endsWith("/getMe")) {
        return new Response(JSON.stringify({ ok: true, result: { username: "claudette_tg_bot" } }))
      }
      if (url.endsWith("/setWebhook")) {
        const body = JSON.parse(String(init?.body)) as { secret_token: string }
        registeredSecret = body.secret_token
        return new Response(JSON.stringify({ ok: true, result: true }))
      }
      if (url.endsWith("/sendMessage")) {
        sentTelegramBody = JSON.parse(String(init?.body))
        return new Response(JSON.stringify({ ok: true, result: { message_id: 777 } }))
      }
      if (url.endsWith("/deleteWebhook")) {
        deletedWebhookCalled = true
        return new Response(JSON.stringify({ ok: true, result: true }))
      }
      return new Response("not found", { status: 404 })
    }) as typeof fetch

    const createRes = await createTrigger(
      new NextRequest("https://alook.ai/api/community/bots/bot_1/webhooks", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: "My Telegram",
          provider: "telegram",
          botToken: "123456:AA_TEST_TOKEN",
        }),
      }),
      { params: Promise.resolve({ id: "bot_1" }) },
    )
    expect(createRes.status).toBe(201)
    const created = (await createRes.json()) as any
    expect(created.webhook.category).toBe("im")
    expect(created.webhook.transport).toBe("cloud_webhook")
    expect(created.webhook.connectionStatus).toBe("pairing_required")
    expect(created.webhook.pairingCode).toMatch(/^\d{6}$/)
    expect(created.webhook.pairingExpiresAt).toBeTruthy()
    expect(created.webhook.botUsername).toBe("claudette_tg_bot")
    expect(registeredSecret).toMatch(/^tg_/)
    const token = created.webhookUrl.split("/api/webhooks/bot/")[1]
    const pairingCode: string = created.webhook.pairingCode

    // 1a) Wrong code and substring containing code are NOT accepted for pairing (blocked).
    const wrongCodeRes = await ingestWebhook(
      new NextRequest(`https://alook.ai/api/webhooks/bot/${token}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-telegram-bot-api-secret-token": registeredSecret,
        },
        body: JSON.stringify({
          update_id: 1000,
          message: {
            message_id: 41,
            date: 1764329990,
            chat: { id: 9001, type: "private" },
            from: { id: 555, is_bot: false, first_name: "Alice", username: "alice_tg" },
            text: `my order number is ${pairingCode}`,
          },
        }),
      }),
      { params: Promise.resolve({ token }) },
    )
    expect(wrongCodeRes.status).toBe(200)
    expect(await wrongCodeRes.json()).toEqual({ ok: true, blocked: "sender_not_allowed" })
    expect(mocks.pushBotEventToMachine).not.toHaveBeenCalled()

    // 1b) Telegram `/start <CODE>` pairs sender automatically, replies confirmation, and does NOT wake Bot AI.
    const pairRes = await ingestWebhook(
      new NextRequest(`https://alook.ai/api/webhooks/bot/${token}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-telegram-bot-api-secret-token": registeredSecret,
        },
        body: JSON.stringify({
          update_id: 1001,
          message: {
            message_id: 42,
            date: 1764330000,
            chat: { id: 9001, type: "private" },
            from: { id: 555, is_bot: false, first_name: "Alice", username: "alice_tg" },
            text: `/START ${pairingCode}`,
          },
        }),
      }),
      { params: Promise.resolve({ token }) },
    )
    expect(pairRes.status).toBe(200)
    expect(await pairRes.json()).toEqual({ ok: true, paired: true, senderId: "555" })
    expect(mocks.pushBotEventToMachine).not.toHaveBeenCalled()
    expect(sentTelegramBody).toEqual({
      chat_id: "9001",
      text: "Connected to Alook! You're verified and can chat with this bot now.",
      reply_to_message_id: 42,
      allow_sending_without_reply: true,
    })

    // 1c) Pairing code is single-use: another sender replaying the same code is blocked.
    const replayRes = await ingestWebhook(
      new NextRequest(`https://alook.ai/api/webhooks/bot/${token}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-telegram-bot-api-secret-token": registeredSecret,
        },
        body: JSON.stringify({
          update_id: 10011,
          message: {
            message_id: 421,
            date: 1764330002,
            chat: { id: 9002, type: "private" },
            from: { id: 777, is_bot: false, first_name: "Bob", username: "bob_tg" },
            text: pairingCode,
          },
        }),
      }),
      { params: Promise.resolve({ token }) },
    )
    expect(replayRes.status).toBe(200)
    expect(await replayRes.json()).toEqual({ ok: true, blocked: "sender_not_allowed" })

    // 2) Owner can still click Allow in History to add a second sender ("777").
    const allowRes = await allowSender(
      new NextRequest(`https://alook.ai/api/community/bots/bot_1/webhooks/${created.webhook.id}/allow-sender`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ senderId: "777" }),
      }),
      { params: Promise.resolve({ id: "bot_1", webhookId: created.webhook.id }) },
    )
    expect(allowRes.status).toBe(200)
    expect((await allowRes.json() as any).added).toBe(true)

    // 2b) Regenerate pairing code & verify expired code is rejected with pairing_code_expired.
    const regenRes = await updateTrigger(
      new NextRequest(`https://alook.ai/api/community/bots/bot_1/webhooks/${created.webhook.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ allowedSenders: [], regeneratePairingCode: true }),
      }),
      { params: Promise.resolve({ id: "bot_1", webhookId: created.webhook.id }) },
    )
    expect(regenRes.status).toBe(200)
    const regened = (await regenRes.json()) as any
    expect(regened.webhook.connectionStatus).toBe("pairing_required")
    expect(regened.webhook.pairingCode).toMatch(/^\d{6}$/)

    // Force-expire the pairing code in DB and verify expired submission is blocked.
    await queries.communityBotWebhook.updateBotWebhook(
      mocks.db,
      "owner_1",
      "bot_1",
      created.webhook.id,
      {
        config: {
          accessPolicy: "allowlist",
          allowedSenders: ["555"],
          requireMentionInGroups: true,
          botUsername: "claudette_tg_bot",
          pairingCode: "654321",
          pairingExpiresAtMs: Date.now() - 1_000,
        },
        hasConfig: true,
      },
    )
    const expiredRes = await ingestWebhook(
      new NextRequest(`https://alook.ai/api/webhooks/bot/${token}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-telegram-bot-api-secret-token": registeredSecret,
        },
        body: JSON.stringify({
          update_id: 10012,
          message: {
            message_id: 422,
            date: 1764330005,
            chat: { id: 9003, type: "private" },
            from: { id: 888, is_bot: false, first_name: "Eve" },
            text: "654321",
          },
        }),
      }),
      { params: Promise.resolve({ token }) },
    )
    expect(expiredRes.status).toBe(200)
    expect(await expiredRes.json()).toEqual({ ok: true, blocked: "pairing_code_expired" })

    // 3) Next message from Alice wakes bot with compact single-line JSON + ext_tg_* ref.
    const okRes = await ingestWebhook(
      new NextRequest(`https://alook.ai/api/webhooks/bot/${token}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-telegram-bot-api-secret-token": registeredSecret,
        },
        body: JSON.stringify({
          update_id: 1002,
          message: {
            message_id: 43,
            date: 1764330010,
            chat: { id: 9001, type: "private" },
            from: { id: 555, is_bot: false, first_name: "Alice", username: "alice_tg" },
            text: "check PR #1514",
          },
        }),
      }),
      { params: Promise.resolve({ token }) },
    )
    expect(okRes.status).toBe(200)
    expect(mocks.pushBotEventToMachine).toHaveBeenCalledTimes(1)
    const wakeCmd = (mocks.pushBotEventToMachine.mock.calls[0] as unknown[])[2] as { prompt: string }
    expect(wakeCmd.prompt).not.toContain("\n")
    const imJson = JSON.parse(wakeCmd.prompt)
    expect(imJson.kind).toBe("im")
    expect(imJson.platform).toBe("telegram")
    expect(imJson.ref).toMatch(/^ext_tg_/)

    // 4) Bot replies via external-send using opaque ref.
    const replyRes = await externalSend(
      new NextRequest("https://alook.ai/api/community/messages/external-send", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ externalRef: imJson.ref, text: "PR #1514 is merged." }),
      }),
    )
    expect(replyRes.status).toBe(200)
    expect(await replyRes.json()).toEqual({
      state: "sent",
      externalRef: imJson.ref,
      platform: "telegram",
      messageId: "777",
    })
    expect(sentTelegramBody).toEqual({
      chat_id: "9001",
      text: "PR #1514 is merged.",
      reply_to_message_id: 43,
      allow_sending_without_reply: true,
    })

    // 5) Delete cleans up Telegram webhook.
    const delRes = await deleteTrigger(
      new NextRequest(`https://alook.ai/api/community/bots/bot_1/webhooks/${created.webhook.id}`, {
        method: "DELETE",
      }),
      { params: Promise.resolve({ id: "bot_1", webhookId: created.webhook.id }) },
    )
    expect(delRes.status).toBe(200)
    expect(deletedWebhookCalled).toBe(true)
  })

  it("enforces bidirectional Slack creation (requires xoxb- token), supports Feishu url_verification + WeChat daemon_poll QR & sync", async () => {
    // Slack without botToken is rejected (no inbound_only mode).
    const badSlack = await createTrigger(
      new NextRequest("https://alook.ai/api/community/bots/bot_1/webhooks", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: "Slack",
          provider: "slack",
          signingSecret: "slack_signing_secret_1234",
        }),
      }),
      { params: Promise.resolve({ id: "bot_1" }) },
    )
    expect(badSlack.status).toBe(400)

    // WeChat trigger has no webhookUrl and syncs to daemon.
    const wxRes = await createTrigger(
      new NextRequest("https://alook.ai/api/community/bots/bot_1/webhooks", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "My WeChat", provider: "wechat" }),
      }),
      { params: Promise.resolve({ id: "bot_1" }) },
    )
    expect(wxRes.status).toBe(201)
    const wxCreated = (await wxRes.json()) as any
    expect(wxCreated.webhookUrl).toBeUndefined()
    expect(wxCreated.webhook.transport).toBe("daemon_poll")
    expect(wxCreated.webhook.accessPolicy).toBe("anyone")
    expect(wxCreated.webhook.connectionStatus).toBe("scan_required")
    expect(wxCreated.webhook.machineName).toBe("MacBook Pro")
    expect(wxCreated.webhook.machineOnline).toBe(true)

    // Daemon polls its daemon_poll triggers.
    const daemonTriggersRes = await getDaemonImTriggers(
      new NextRequest("https://alook.ai/api/community/daemon/im-triggers"),
    )
    expect(daemonTriggersRes.status).toBe(200)
    const daemonTriggers = (await daemonTriggersRes.json()) as { triggers: Array<{ triggerId: string }> }
    expect(daemonTriggers.triggers.map((t) => t.triggerId)).toEqual([wxCreated.webhook.id])

    // Start QR login proxies through ws-do.
    mocks.wsDoFetch.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          ok: true,
          frame: {
            type: "im_status",
            requestId: "r1",
            botId: "bot_1",
            triggerId: wxCreated.webhook.id,
            provider: "wechat",
            status: "pending",
            sessionId: "qr_1",
            qrUrl: "https://ilinkai.weixin.qq.com/qr/1",
            expiresAt: "2030-01-01T00:05:00.000Z",
          },
        }),
        { status: 200 },
      ),
    )
    const qrRes = await startImQr(
      new NextRequest(`https://alook.ai/api/community/bots/bot_1/webhooks/${wxCreated.webhook.id}/im-qr`, {
        method: "POST",
      }),
      { params: Promise.resolve({ id: "bot_1", webhookId: wxCreated.webhook.id }) },
    )
    expect(qrRes.status).toBe(200)
    expect((await qrRes.json() as any).qrUrl).toBe("https://ilinkai.weixin.qq.com/qr/1")

    // GET QR status works for bot self (id=me) and human owner (id=bot_1).
    mocks.wsDoFetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ state: null }), { status: 200 }),
    )
    const botQrStatusRes = await getImQr(
      new NextRequest(`https://alook.ai/api/community/bots/me/webhooks/${wxCreated.webhook.id}/im-qr`),
      { params: Promise.resolve({ id: "me", webhookId: wxCreated.webhook.id }) },
    )
    expect(botQrStatusRes.status).toBe(200)
    expect((await botQrStatusRes.json() as any).connectionStatus).toBe("scan_required")

    const prevActor = mocks.actor
    mocks.actor = { kind: "human", userId: mocks.userId, email: "owner@example.com", isBot: false }
    mocks.wsDoFetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ state: null }), { status: 200 }),
    )
    const qrStatusRes = await getImQr(
      new NextRequest(`https://alook.ai/api/community/bots/bot_1/webhooks/${wxCreated.webhook.id}/im-qr`),
      { params: Promise.resolve({ id: "bot_1", webhookId: wxCreated.webhook.id }) },
    )
    mocks.actor = prevActor
    expect(qrStatusRes.status).toBe(200)
    expect((await qrStatusRes.json() as any).connectionStatus).toBe("scan_required")

    // Daemon reports blocked WeChat message to History.
    const reportRes = await reportDaemonImDelivery(
      new NextRequest("https://alook.ai/api/community/daemon/im-deliveries", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          triggerId: wxCreated.webhook.id,
          botId: "bot_1",
          direction: "inbound",
          status: "blocked",
          eventType: "im.message",
          summary: "hi from stranger",
          senderId: "wx_stranger_1",
          senderLabel: "wx_stranger_1",
          chatLabel: "DM",
        }),
      }),
    )
    expect(reportRes.status).toBe(200)
    const deliveries = await queries.communityBotWebhook.listBotWebhookDeliveries(
      mocks.db,
      "owner_1",
      "bot_1",
      wxCreated.webhook.id,
    )
    expect(deliveries[0]?.status).toBe("blocked")
    expect(deliveries[0]?.senderId).toBe("wx_stranger_1")

    // List triggers returns machineName + lastDelivery (human owner).
    const prevListActor = mocks.actor
    mocks.actor = { kind: "human", userId: mocks.userId, email: "owner@example.com", isBot: false }
    const listRes = await listTriggers(
      new NextRequest("https://alook.ai/api/community/bots/bot_1/webhooks"),
      { params: Promise.resolve({ id: "bot_1" }) },
    )
    mocks.actor = prevListActor
    expect(listRes.status).toBe(200)
    const listed = (await listRes.json()) as { webhooks: Array<{ id: string; enabled: boolean }> }
    expect(listed.webhooks).toHaveLength(1)

    // Update WeChat trigger pauses it and syncs to daemon.
    const patchRes = await updateTrigger(
      new NextRequest(`https://alook.ai/api/community/bots/bot_1/webhooks/${wxCreated.webhook.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ enabled: false }),
      }),
      { params: Promise.resolve({ id: "bot_1", webhookId: wxCreated.webhook.id }) },
    )
    expect(patchRes.status).toBe(200)
    expect((await patchRes.json() as any).webhook.connectionStatus).toBe("paused")
  })

  it("handles inbound & outbound media attachments across Telegram, Feishu, and Slack (with SSRF guard)", async () => {
    const sampleImage = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4])
    const samplePdf = new TextEncoder().encode("%PDF-1.7 test report")
    const calls: Array<{ url: string; method: string; contentType: string | null }> = []
    let registeredTgSecret = ""

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method ?? "GET"
      const headers = new Headers(init?.headers)
      calls.push({ url, method, contentType: headers.get("content-type") })

      // Telegram mocks
      if (url.endsWith("/getMe")) {
        return new Response(JSON.stringify({ ok: true, result: { username: "media_tg_bot" } }))
      }
      if (url.endsWith("/setWebhook")) {
        registeredTgSecret = (JSON.parse(String(init?.body)) as { secret_token: string }).secret_token
        return new Response(JSON.stringify({ ok: true, result: true }))
      }
      if (url.includes("/getFile?file_id=tg_file_photo")) {
        return new Response(JSON.stringify({ ok: true, result: { file_path: "photos/shot.jpg", file_size: sampleImage.byteLength } }))
      }
      if (url.endsWith("/file/bot123%3ATG_MEDIA/photos/shot.jpg")) {
        return new Response(sampleImage, { status: 200, headers: { "content-type": "image/jpeg" } })
      }
      if (url.endsWith("/sendPhoto") || url.endsWith("/sendDocument")) {
        return new Response(JSON.stringify({ ok: true, result: { message_id: 901 } }))
      }

      // Feishu mocks
      if (url.endsWith("/open-apis/auth/v3/tenant_access_token/internal")) {
        return new Response(JSON.stringify({ code: 0, tenant_access_token: "tat_media_1", expire: 7200 }))
      }
      if (url.includes("/open-apis/im/v1/messages/om_fs_1/resources/file_key_in_1?type=file")) {
        return new Response(samplePdf, { status: 200, headers: { "content-type": "application/pdf" } })
      }
      if (url.endsWith("/open-apis/im/v1/images")) {
        return new Response(JSON.stringify({ code: 0, data: { image_key: "img_key_out_1" } }))
      }
      if (url.endsWith("/open-apis/im/v1/files")) {
        return new Response(JSON.stringify({ code: 0, data: { file_key: "file_key_out_1" } }))
      }
      if (url.includes("/open-apis/im/v1/messages/om_fs_1/reply")) {
        return new Response(JSON.stringify({ code: 0, data: { message_id: "om_fs_reply_1" } }))
      }

      // Slack mocks
      if (url === "https://files.slack.com/files-pri/T1-F1/download/spec.pdf") {
        expect(headers.get("authorization")).toBe("Bearer xoxb-slack-media")
        return new Response(samplePdf, { status: 200, headers: { "content-type": "application/pdf" } })
      }
      if (url === "https://slack.com/api/files.getUploadURLExternal") {
        return new Response(JSON.stringify({ ok: true, upload_url: "https://files.slack.com/upload/v1/abc", file_id: "F_SL_OUT_1" }))
      }
      if (url === "https://files.slack.com/upload/v1/abc") {
        return new Response("OK", { status: 200 })
      }
      if (url === "https://slack.com/api/files.completeUploadExternal") {
        return new Response(JSON.stringify({ ok: true, files: [{ id: "F_SL_OUT_1" }] }))
      }

      return new Response(`unexpected ${url}`, { status: 404 })
    }) as typeof fetch

    // --- 1) Telegram inbound photo -> R2 attachment -> outbound photo + document ---
    const tgCreateRes = await createTrigger(
      new NextRequest("https://alook.ai/api/community/bots/bot_1/webhooks", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: "TG Media",
          provider: "telegram",
          botToken: "123:TG_MEDIA",
          accessPolicy: "anyone",
        }),
      }),
      { params: Promise.resolve({ id: "bot_1" }) },
    )
    expect(tgCreateRes.status).toBe(201)
    const tgToken = ((await tgCreateRes.json()) as any).webhookUrl.split("/api/webhooks/bot/")[1]

    const tgInRes = await ingestWebhook(
      new NextRequest(`https://alook.ai/api/webhooks/bot/${tgToken}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-telegram-bot-api-secret-token": registeredTgSecret,
        },
        body: JSON.stringify({
          update_id: 2001,
          message: {
            message_id: 55,
            date: 1764331000,
            chat: { id: 9001, type: "private" },
            from: { id: 555, is_bot: false, first_name: "Alice" },
            caption: "Look at this",
            photo: [{ file_id: "tg_file_photo", file_size: sampleImage.byteLength }],
          },
        }),
      }),
      { params: Promise.resolve({ token: tgToken }) },
    )
    expect(tgInRes.status).toBe(200)
    const tgWake = JSON.parse(((mocks.pushBotEventToMachine.mock.calls[0] as unknown[])[2] as { prompt: string }).prompt)
    expect(tgWake.text).toBe("Look at this")
    expect(tgWake.attachments).toHaveLength(1)
    expect(tgWake.attachments[0]).toMatchObject({
      filename: "shot.jpg",
      contentType: "image/jpeg",
      size: sampleImage.byteLength,
    })
    const tgPhotoAttId: string = tgWake.attachments[0].id

    const tgOutRes = await externalSend(
      new NextRequest("https://alook.ai/api/community/messages/external-send", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          externalRef: tgWake.ref,
          text: "Annotated image",
          attachments: [tgPhotoAttId],
        }),
      }),
    )
    expect(tgOutRes.status).toBe(200)
    expect(await tgOutRes.json()).toMatchObject({
      state: "sent",
      platform: "telegram",
      attachmentCount: 1,
    })
    expect(calls.some((c) => c.url.endsWith("/sendPhoto"))).toBe(true)

    // --- 2) Feishu inbound file -> R2 attachment -> outbound image + file ---
    const fsCreateRes = await createTrigger(
      new NextRequest("https://alook.ai/api/community/bots/bot_1/webhooks", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: "Feishu Media",
          provider: "feishu",
          feishuRegion: "cn",
          feishuAppId: "cli_fs_media",
          feishuAppSecret: "sec_fs_media",
          accessPolicy: "anyone",
        }),
      }),
      { params: Promise.resolve({ id: "bot_1" }) },
    )
    expect(fsCreateRes.status).toBe(201)
    const fsToken = ((await fsCreateRes.json()) as any).webhookUrl.split("/api/webhooks/bot/")[1]

    const fsInRes = await ingestWebhook(
      new NextRequest(`https://alook.ai/api/webhooks/bot/${fsToken}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          header: { event_id: "ev_fs_media_1", event_type: "im.message.receive_v1" },
          event: {
            sender: { sender_type: "user", sender_id: { open_id: "ou_fs_1" } },
            message: {
              message_id: "om_fs_1",
              chat_id: "oc_fs_1",
              chat_type: "p2p",
              message_type: "file",
              content: JSON.stringify({ file_key: "file_key_in_1", file_name: "report.pdf" }),
            },
          },
        }),
      }),
      { params: Promise.resolve({ token: fsToken }) },
    )
    expect(fsInRes.status).toBe(200)
    const fsWake = JSON.parse(((mocks.pushBotEventToMachine.mock.calls[1] as unknown[])[2] as { prompt: string }).prompt)
    expect(fsWake.text).toBe("")
    expect(fsWake.attachments).toHaveLength(1)
    expect(fsWake.attachments[0]).toMatchObject({
      filename: "report.pdf",
      contentType: "application/pdf",
      size: samplePdf.byteLength,
    })
    const fsPdfAttId: string = fsWake.attachments[0].id

    const fsOutRes = await externalSend(
      new NextRequest("https://alook.ai/api/community/messages/external-send", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          externalRef: fsWake.ref,
          attachments: [tgPhotoAttId, fsPdfAttId],
        }),
      }),
    )
    expect(fsOutRes.status).toBe(200)
    expect(await fsOutRes.json()).toMatchObject({
      state: "sent",
      platform: "feishu",
      attachmentCount: 2,
    })
    expect(calls.some((c) => c.url.endsWith("/open-apis/im/v1/images"))).toBe(true)
    expect(calls.some((c) => c.url.endsWith("/open-apis/im/v1/files"))).toBe(true)

    // --- 3) Slack inbound file (ignores non-Slack SSRF URL) -> outbound v2 external upload ---
    const slackSecret = "slack_media_signing_secret_123"
    const slCreateRes = await createTrigger(
      new NextRequest("https://alook.ai/api/community/bots/bot_1/webhooks", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: "Slack Media",
          provider: "slack",
          signingSecret: slackSecret,
          botToken: "xoxb-slack-media",
          accessPolicy: "anyone",
        }),
      }),
      { params: Promise.resolve({ id: "bot_1" }) },
    )
    expect(slCreateRes.status).toBe(201)
    const slToken = ((await slCreateRes.json()) as any).webhookUrl.split("/api/webhooks/bot/")[1]

    const slTs = String(Math.floor(Date.now() / 1000))
    const slBody = JSON.stringify({
      type: "event_callback",
      event_id: "Ev_sl_media_1",
      event: {
        type: "message",
        subtype: "file_share",
        channel_type: "im",
        channel: "D_SL_1",
        user: "U_SL_1",
        text: "",
        ts: `${slTs}.000100`,
        files: [
          {
            name: "evil.txt",
            mimetype: "text/plain",
            url_private_download: "https://evil.example.com/secret.txt",
          },
          {
            name: "spec.pdf",
            mimetype: "application/pdf",
            url_private_download: "https://files.slack.com/files-pri/T1-F1/download/spec.pdf",
          },
        ],
      },
    })
    const slSig = `v0=${createHmac("sha256", slackSecret).update(`v0:${slTs}:${slBody}`).digest("hex")}`
    const slInRes = await ingestWebhook(
      new NextRequest(`https://alook.ai/api/webhooks/bot/${slToken}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-slack-request-timestamp": slTs,
          "x-slack-signature": slSig,
        },
        body: slBody,
      }),
      { params: Promise.resolve({ token: slToken }) },
    )
    expect(slInRes.status).toBe(200)
    const slWake = JSON.parse(((mocks.pushBotEventToMachine.mock.calls[2] as unknown[])[2] as { prompt: string }).prompt)
    // Evil SSRF URL was blocked; only valid files.slack.com attachment stored.
    expect(slWake.attachments).toHaveLength(1)
    expect(slWake.attachments[0]).toMatchObject({
      filename: "spec.pdf",
      contentType: "application/pdf",
      size: samplePdf.byteLength,
    })
    expect(calls.some((c) => c.url.includes("evil.example.com"))).toBe(false)

    const slOutRes = await externalSend(
      new NextRequest("https://alook.ai/api/community/messages/external-send", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          externalRef: slWake.ref,
          text: "Updated spec attached",
          attachments: [slWake.attachments[0].id],
        }),
      }),
    )
    expect(slOutRes.status).toBe(200)
    expect(await slOutRes.json()).toMatchObject({
      state: "sent",
      platform: "slack",
      attachmentCount: 1,
    })
    expect(calls.some((c) => c.url === "https://slack.com/api/files.getUploadURLExternal")).toBe(true)
    expect(calls.some((c) => c.url === "https://slack.com/api/files.completeUploadExternal")).toBe(true)
  })

  it("supports Lark as a first-class IM provider routed through open.larksuite.com with ext_lk_ reply refs", async () => {
    const fetchCalls: string[] = []
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input.toString()
        fetchCalls.push(url)
        if (url.endsWith("/open-apis/auth/v3/tenant_access_token/internal")) {
          return new Response(
            JSON.stringify({ code: 0, tenant_access_token: "t_lark_1", expire: 7200 }),
            { status: 200, headers: { "content-type": "application/json" } },
          )
        }
        if (url.includes("/open-apis/im/v1/messages")) {
          return new Response(
            JSON.stringify({ code: 0, data: { message_id: "om_lark_reply_1" } }),
            { status: 200, headers: { "content-type": "application/json" } },
          )
        }
        return new Response("not found", { status: 404 })
      }),
    )

    const createRes = await createTrigger(
      new NextRequest("https://alook.ai/api/community/bots/bot_1/webhooks", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: "Lark Global",
          provider: "lark",
          feishuAppId: "cli_lark_global_1",
          feishuAppSecret: "sec_lark_global_1",
          accessPolicy: "anyone",
        }),
      }),
      { params: Promise.resolve({ id: "bot_1" }) },
    )
    expect(createRes.status).toBe(201)
    const created = (await createRes.json()) as {
      webhook: { id: string; provider: string; region: string | null }
      webhookUrl: string
    }
    expect(created.webhook.provider).toBe("lark")
    expect(created.webhook.region).toBe("global")
    const larkToken = created.webhookUrl.split("/api/webhooks/bot/")[1]!

    const verifyRes = await ingestWebhook(
      new NextRequest(`https://alook.ai/api/webhooks/bot/${larkToken}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ type: "url_verification", challenge: "chal_lark_1" }),
      }),
      { params: Promise.resolve({ token: larkToken }) },
    )
    expect(verifyRes.status).toBe(200)
    expect(await verifyRes.json()).toEqual({ challenge: "chal_lark_1" })

    const inRes = await ingestWebhook(
      new NextRequest(`https://alook.ai/api/webhooks/bot/${larkToken}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          header: { event_id: "ev_lark_1", event_type: "im.message.receive_v1" },
          event: {
            sender: { sender_type: "user", sender_id: { open_id: "ou_lark_user_1" } },
            message: {
              message_id: "om_lark_in_1",
              chat_id: "oc_lark_chat_1",
              chat_type: "p2p",
              message_type: "text",
              content: JSON.stringify({ text: "Hello from Lark" }),
            },
          },
        }),
      }),
      { params: Promise.resolve({ token: larkToken }) },
    )
    expect(inRes.status).toBe(200)
    const larkWake = JSON.parse(
      ((mocks.pushBotEventToMachine.mock.calls.at(-1) as unknown[])[2] as { prompt: string }).prompt,
    )
    expect(larkWake.platform).toBe("lark")
    expect(larkWake.ref).toMatch(/^ext_lk_/)

    const outRes = await externalSend(
      new NextRequest("https://alook.ai/api/community/messages/external-send", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          externalRef: larkWake.ref,
          text: "Reply via Lark",
        }),
      }),
    )
    expect(outRes.status).toBe(200)
    expect(await outRes.json()).toMatchObject({
      state: "sent",
      platform: "lark",
      messageId: "om_lark_reply_1",
    })
    expect(fetchCalls.some((url) => url.startsWith("https://open.larksuite.com/open-apis/auth/v3/tenant_access_token/internal"))).toBe(true)
    expect(fetchCalls.some((url) => url.startsWith("https://open.larksuite.com/open-apis/im/v1/messages"))).toBe(true)
  })
})
