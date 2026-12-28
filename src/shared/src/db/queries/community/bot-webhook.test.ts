import type Sqlite from "better-sqlite3"
import { drizzle } from "drizzle-orm/better-sqlite3"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import * as coreSchema from "../../schema"
import * as communitySchema from "../../community-schema"
import * as machineSchema from "../../community-machine-schema"
import * as privateInboxSchema from "../../community-bot-private-inbox-schema"
import * as webhookSchema from "../../community-bot-webhook-schema"
import type { Database } from "../.."
import { createMigratedSqlite } from "../../__tests__/test-harness"
import {
  MAX_PENDING_ROWS_PER_BOT,
  enqueuePrivateInboxEvent,
  listPendingPrivateInboxEventsForBot,
  updatePrivateInboxEventStatus,
} from "./bot-private-inbox"
import {
  allowBotImTriggerSender,
  createBotWebhook,
  createBotWebhookDelivery,
  createEmailSendApprovalDmCard,
  deleteBotImReplyRefsByTrigger,
  deleteBotWebhook,
  getBotImReplyRef,
  getBotWebhookById,
  getBotWebhookByTokenHash,
  listBotWebhookDeliveries,
  listBotWebhooks,
  listDaemonPollImTriggersForBots,
  updateBotImDaemonStatus,
  updateBotWebhook,
  updateEmailSendApprovalDmCardStatus,
  upsertBotImReplyRef,
} from "./bot-webhook"
import { softDeleteBot } from "./bot"
import { BOT_WEBHOOK_DELIVERY_RETENTION, BOT_WEBHOOK_MAX_PER_BOT } from "../../../community/bot-webhook"

const schema = {
  ...coreSchema,
  ...communitySchema,
  ...machineSchema,
  ...privateInboxSchema,
  ...webhookSchema,
}

describe("community bot private inbox & webhook D1 queries", () => {
  let sqlite: Sqlite.Database
  let db: Database

  const seedUser = (
    id: string,
    name: string,
    email: string,
    opts: { nowIso?: string; isBot?: number; ownerUserId?: string | null; discriminator: string },
  ) => {
    const ts = opts.nowIso ?? "2026-11-27T00:00:00.000Z"
    sqlite.prepare(
      `INSERT INTO user (id, name, email, emailVerified, avatarVersion, createdAt, updatedAt, isBot, ownerUserId, discriminator)
       VALUES (?, ?, ?, 1, 0, ?, ?, ?, ?, ?)`,
    ).run(id, name, email, ts, ts, opts.isBot ?? 0, opts.ownerUserId ?? null, opts.discriminator)
  }

  type WebhookInput = Parameters<typeof createBotWebhook>[1]
  type DeliveryInput = Parameters<typeof createBotWebhookDelivery>[1]

  const makeWebhook = (
    overrides: Partial<WebhookInput> & Pick<WebhookInput, "name" | "provider" | "tokenHash">,
  ) => createBotWebhook(db, {
    ownerUserId: "owner_1",
    botUserId: "bot_1",
    signingSecretEnc: null,
    eventFilter: null,
    instruction: "",
    ...overrides,
  })

  const makeDelivery = (
    webhookId: string,
    overrides: Partial<DeliveryInput> & Pick<DeliveryInput, "eventType" | "summary" | "promptText" | "status" | "nowMs">,
  ) => createBotWebhookDelivery(db, {
    webhookId,
    ownerUserId: "owner_1",
    botUserId: "bot_1",
    externalDeliveryId: null,
    ...overrides,
  })

  const makeBatchableDb = (
    batchFn: (stmts: Array<Promise<unknown>>) => Promise<unknown[]> = async (stmts) => {
      const out: unknown[] = []
      for (const stmt of stmts) out.push(await stmt)
      return out
    },
    withClient = false,
  ) => Object.assign(Object.create(Object.getPrototypeOf(db)), db, {
    batch: batchFn,
    ...(withClient ? { $client: { batch: batchFn } } : {}),
  }) as Database

  beforeEach(() => {
    sqlite = createMigratedSqlite()
    db = drizzle(sqlite, { schema }) as unknown as Database
    seedUser("owner_1", "gus", "gus@test.local", { discriminator: "1813" })
    seedUser("bot_1", "Claudette", "bot1@test.local", { isBot: 1, ownerUserId: "owner_1", discriminator: "5211" })
    seedUser("owner_2", "other", "other@test.local", { discriminator: "9999" })
  })

  afterEach(() => sqlite.close())

  it("supports webhook CRUD, unified private inbox dedup/resync across webhook + schedule, retention pruning, and indexed pending plan", async () => {
    const baseMs = Date.parse("2026-11-27T08:00:00.000Z")
    const created = await makeWebhook({
      name: "GitHub CI",
      provider: "github",
      tokenHash: "hash_1",
      signingSecretEnc: "v1:aa:bb",
      eventFilter: ["workflow_run", "pull_request"],
      instruction: "Investigate failures",
      nowMs: baseMs,
    })
    expect(created.ok).toBe(true)
    if (!created.ok) return

    expect(await getBotWebhookById(db, "owner_2", "bot_1", created.webhook.id)).toBeNull()
    expect(await deleteBotWebhook(db, "owner_2", "bot_1", created.webhook.id)).toBe(false)
    expect((await getBotWebhookByTokenHash(db, "hash_1"))?.id).toBe(created.webhook.id)

    const d1 = await makeDelivery(created.webhook.id, {
      externalDeliveryId: "gh-1",
      eventType: "workflow_run.completed",
      summary: "CI Gate failure",
      promptText: "prompt 1",
      status: "pending",
      nowMs: baseMs + 1000,
    })
    expect(d1.inserted).toBe(true)

    const d1Dup = await makeDelivery(created.webhook.id, {
      externalDeliveryId: "gh-1",
      eventType: "workflow_run.completed",
      summary: "CI Gate failure",
      promptText: "prompt 1",
      status: "pending",
      nowMs: baseMs + 2000,
    })
    expect(d1Dup.inserted).toBe(false)
    expect(d1Dup.delivery.id).toBe(d1.delivery.id)

    const s1 = await enqueuePrivateInboxEvent(db, {
      ownerUserId: "owner_1",
      botUserId: "bot_1",
      sourceKind: "schedule",
      sourceId: "sch_1",
      sourceRefId: "srun_1",
      dedupeKey: String(baseMs + 1500),
      eventType: "schedule.triggered",
      summary: "Daily standup",
      promptText: "run standup",
      status: "pending",
      nowMs: baseMs + 1500,
    })
    expect(s1.inserted).toBe(true)

    const pending = await listPendingPrivateInboxEventsForBot(db, "bot_1", 20)
    expect(pending.map((row) => [row.sourceKind, row.id])).toEqual([
      ["webhook", d1.delivery.id],
      ["schedule", s1.event.id],
    ])

    const dispatched = await updatePrivateInboxEventStatus(db, d1.delivery.id, {
      status: "dispatched",
      lastError: null,
      dispatchedAtMs: baseMs + 3000,
    })
    expect(dispatched?.status).toBe("dispatched")
    expect((await listPendingPrivateInboxEventsForBot(db, "bot_1", 20)).map((r) => r.id)).toEqual([
      s1.event.id,
    ])

    const listed = await listBotWebhooks(db, "owner_1", "bot_1")
    expect(listed.webhooks).toHaveLength(1)
    expect(listed.lastDeliveryByWebhookId[created.webhook.id]?.status).toBe("dispatched")

    const updated = await updateBotWebhook(db, "owner_1", "bot_1", created.webhook.id, {
      enabled: false,
      tokenHash: "hash_2",
      nowMs: baseMs + 4000,
    })
    expect(updated?.enabled).toBe(false)
    expect(await getBotWebhookByTokenHash(db, "hash_1")).toBeNull()
    expect((await getBotWebhookByTokenHash(db, "hash_2"))?.id).toBe(created.webhook.id)

    for (let i = 0; i < BOT_WEBHOOK_DELIVERY_RETENTION + 5; i++) {
      await makeDelivery(created.webhook.id, {
        eventType: "generic",
        summary: `delivery ${i}`,
        promptText: `body ${i}`,
        status: "dispatched",
        nowMs: baseMs + 10_000 + i,
      })
    }
    const recent = await listBotWebhookDeliveries(db, "owner_1", "bot_1", created.webhook.id, 100)
    expect(recent).toHaveLength(BOT_WEBHOOK_DELIVERY_RETENTION)
    expect(recent[0]?.summary).toBe(`delivery ${BOT_WEBHOOK_DELIVERY_RETENTION + 4}`)

    const pendingPlan = sqlite.prepare(
      `EXPLAIN QUERY PLAN SELECT * FROM community_bot_private_inbox WHERE bot_user_id = ? AND status = 'pending' ORDER BY created_at_ms ASC LIMIT 20`,
    ).all("bot_1") as Array<{ detail: string }>
    expect(pendingPlan.some((row) => row.detail.includes("idx_community_bot_private_inbox_bot_pending"))).toBe(true)

    const latestPlan = sqlite.prepare(
      `EXPLAIN QUERY PLAN SELECT id, source_id, event_type, summary, status, last_error, created_at_ms FROM community_bot_private_inbox WHERE source_kind = 'webhook' AND source_id = ? ORDER BY created_at_ms DESC, id DESC LIMIT 1`,
    ).all(created.webhook.id) as Array<{ detail: string }>
    expect(latestPlan.some((row) => row.detail.includes("idx_community_bot_private_inbox_source_created"))).toBe(true)
    expect(latestPlan.some((row) => row.detail.includes("TEMP B-TREE"))).toBe(false)

    const prunePlan = sqlite.prepare(
      `EXPLAIN QUERY PLAN DELETE FROM community_bot_private_inbox
       WHERE id IN (
         SELECT id FROM (
           SELECT id, ROW_NUMBER() OVER (ORDER BY created_at_ms DESC, id DESC) AS rn
           FROM community_bot_private_inbox
           WHERE source_kind = CASE WHEN EXISTS (
               SELECT 1 FROM community_bot_private_inbox WHERE id = ?
             ) THEN 'webhook' ELSE NULL END
             AND source_id = ?
             AND status != 'pending'
             AND status NOT IN ('pending', 'blocked', 'ignored')
         ) WHERE rn > 50
       )`,
    ).all("inb_probe", created.webhook.id) as Array<{ detail: string }>
    expect(prunePlan.every((row) => !row.detail.includes("TEMP B-TREE"))).toBe(true)
    expect(prunePlan.every((row) => !row.detail.includes("MATERIALIZE"))).toBe(true)
    expect(
      prunePlan.filter((row) => row.detail.includes("idx_community_bot_private_inbox_source_created")),
    ).toHaveLength(1)

    // P1-5: dedupe conflict with retentionLimit must return inserted=false and never prune existing rows
    const dedupeFirst = await makeDelivery(created.webhook.id, {
      externalDeliveryId: "dup-ret-1",
      eventType: "generic",
      summary: "dup first",
      promptText: "body",
      status: "dispatched",
      nowMs: baseMs + 50_000,
    })
    expect(dedupeFirst.inserted).toBe(true)
    const countBeforeDup = (
      sqlite.prepare(`SELECT COUNT(*) AS cnt FROM community_bot_private_inbox WHERE source_kind = 'webhook' AND source_id = ?`).get(created.webhook.id) as { cnt: number }
    ).cnt
    const dedupeSecond = await enqueuePrivateInboxEvent(db, {
      ownerUserId: "owner_1",
      botUserId: "bot_1",
      sourceKind: "webhook",
      sourceId: created.webhook.id,
      dedupeKey: "dup-ret-1",
      eventType: "generic",
      summary: "dup retry",
      promptText: "body",
      status: "dispatched",
      nowMs: baseMs + 51_000,
      retentionLimit: 1,
    })
    expect(dedupeSecond.inserted).toBe(false)
    expect(dedupeSecond.event.id).toBe(dedupeFirst.delivery.id)
    const countAfterDup = (
      sqlite.prepare(`SELECT COUNT(*) AS cnt FROM community_bot_private_inbox WHERE source_kind = 'webhook' AND source_id = ?`).get(created.webhook.id) as { cnt: number }
    ).cnt
    expect(countAfterDup).toBe(countBeforeDup)

    expect(await deleteBotWebhook(db, "owner_1", "bot_1", created.webhook.id)).toBe(true)
    expect(await listBotWebhookDeliveries(db, "owner_1", "bot_1", created.webhook.id, 10)).toEqual([])
    expect((await listPendingPrivateInboxEventsForBot(db, "bot_1", 20)).map((r) => r.id)).toEqual([
      s1.event.id,
    ])
  })

  it("enforces per-bot limit and cascades on bot deletion", async () => {
    for (let i = 0; i < BOT_WEBHOOK_MAX_PER_BOT; i++) {
      const res = await makeWebhook({ name: `Hook ${i}`, provider: "generic", tokenHash: `h_${i}` })
      expect(res.ok).toBe(true)
    }

    const overflow = await makeWebhook({ name: "Overflow", provider: "generic", tokenHash: "h_overflow" })
    expect(overflow).toEqual({ ok: false, code: "limit_exceeded" })

    sqlite.prepare("DELETE FROM user WHERE id = ?").run("bot_1")
    const afterDelete = await listBotWebhooks(db, "owner_1", "bot_1")
    expect(afterDelete.webhooks).toEqual([])
  })

  it("supports IM trigger allow-sender, daemon_poll listing, status updates, and indexed reply-ref lookups", async () => {
    const baseMs = Date.parse("2026-11-28T09:00:00.000Z")
    const created = await makeWebhook({
      name: "My WeChat",
      provider: "wechat",
      tokenHash: "wx_tok_1",
      instruction: "Be brief",
      nowMs: baseMs,
    })
    expect(created.ok).toBe(true)
    if (!created.ok) return
    expect(created.webhook.category).toBe("im")
    expect(created.webhook.transport).toBe("daemon_poll")

    const daemonTriggers = await listDaemonPollImTriggersForBots(db, "owner_1", ["bot_1"])
    expect(daemonTriggers.map((t) => t.id)).toEqual([created.webhook.id])

    const allow1 = await allowBotImTriggerSender(db, "owner_1", "bot_1", created.webhook.id, "wx_user_1", baseMs + 100)
    expect(allow1.ok).toBe(true)
    if (allow1.ok) {
      expect(allow1.added).toBe(true)
      expect(allow1.webhook.config.allowedSenders).toEqual(["wx_user_1"])
    }
    const allowDup = await allowBotImTriggerSender(db, "owner_1", "bot_1", created.webhook.id, "wx_user_1", baseMs + 200)
    expect(allowDup.ok && allowDup.added).toBe(false)

    const statusUpdated = await updateBotImDaemonStatus(db, "owner_1", "bot_1", created.webhook.id, {
      daemonStatus: "connected",
      botAccountLabel: "wx_bot@im.bot",
      daemonLastError: null,
      nowMs: baseMs + 300,
    })
    expect(statusUpdated?.config.daemonStatus).toBe("connected")
    expect(statusUpdated?.config.botAccountLabel).toBe("wx_bot@im.bot")

    await upsertBotImReplyRef(db, {
      botUserId: "bot_1",
      ref: "ext_tg_test123",
      ownerUserId: "owner_1",
      triggerId: created.webhook.id,
      platform: "telegram",
      targetJson: JSON.stringify({ chatId: "12345", replyToMessageId: 99 }),
      nowMs: baseMs + 400,
    })
    const refRow = await getBotImReplyRef(db, "bot_1", "ext_tg_test123")
    expect(refRow?.platform).toBe("telegram")
    expect(await getBotImReplyRef(db, "bot_other", "ext_tg_test123")).toBeNull()

    const refPlan = sqlite.prepare(
      `EXPLAIN QUERY PLAN SELECT * FROM community_bot_im_reply_ref WHERE bot_user_id = ? AND ref = ? LIMIT 1`,
    ).all("bot_1", "ext_tg_test123") as Array<{ detail: string }>
    expect(refPlan.some((row) => row.detail.includes("PRIMARY KEY") || row.detail.includes("sqlite_autoindex"))).toBe(true)
  })

  it("chunks listDaemonPollImTriggersForBots within D1's 100-bind limit across >90 bot IDs", async () => {
    const nowIso = "2026-11-28T09:00:00.000Z"
    const baseMs = Date.parse(nowIso)
    seedUser("bot_105", "TailBot", "bot105@test.local", { nowIso, isBot: 1, ownerUserId: "owner_1", discriminator: "5212" })

    const t1 = await makeWebhook({ name: "WeChat 1", provider: "wechat", tokenHash: "wx_chunk_1", nowMs: baseMs })
    const t2 = await makeWebhook({
      botUserId: "bot_105",
      name: "WeChat 105",
      provider: "wechat",
      tokenHash: "wx_chunk_2",
      nowMs: baseMs + 1000,
    })
    expect(t1.ok && t2.ok).toBe(true)
    if (!t1.ok || !t2.ok) return

    const observedBindCounts: number[] = []
    const origPrepare = sqlite.prepare.bind(sqlite)
    sqlite.prepare = ((sql: string) => {
      const stmt = origPrepare(sql)
      if (sql.includes("community_bot_webhook")) {
        observedBindCounts.push((sql.match(/\?/g) ?? []).length)
      }
      return stmt
    }) as typeof sqlite.prepare

    const botIds = ["bot_1", ...Array.from({ length: 103 }, (_, i) => `bot_pad_${i}`), "bot_105"]
    const triggers = await listDaemonPollImTriggersForBots(db, "owner_1", botIds)
    expect(triggers.map((t) => t.id)).toEqual([t2.webhook.id, t1.webhook.id])
    expect(observedBindCounts.length).toBe(2)
    expect(Math.max(...observedBindCounts)).toBeLessThanOrEqual(100)
  })

  it("persists payloadFilter and coalesce in config_json for webhooks and skips last_triggered_at_ms bump on ignored deliveries", async () => {
    const baseMs = Date.parse("2026-12-17T08:00:00.000Z")
    const payloadFilter = {
      match: "all" as const,
      rules: [
        { path: "workflow_run.conclusion", op: "eq" as const, value: "failure" },
        { path: "workflow_run.name", op: "neq" as const, value: "Cache Cleanup" },
      ],
    }
    const coalesce = { windowSec: 60, keyPath: "workflow_run.name" }

    const created = await makeWebhook({
      name: "Filtered GitHub",
      provider: "github",
      tokenHash: "hash_pf_1",
      signingSecretEnc: "v1:aa:bb",
      eventFilter: ["workflow_run.completed"],
      payloadFilter,
      coalesce,
      instruction: "Investigate real failures",
      nowMs: baseMs,
    })
    expect(created.ok).toBe(true)
    if (!created.ok) return
    expect(created.webhook.payloadFilter).toEqual(payloadFilter)
    expect(created.webhook.coalesce).toEqual(coalesce)

    const fetched = await getBotWebhookByTokenHash(db, "hash_pf_1")
    expect(fetched?.payloadFilter).toEqual(payloadFilter)
    expect(fetched?.coalesce).toEqual(coalesce)

    // allowBotImTriggerSender MUST reject non-IM webhook triggers without touching config_json
    const allowOnWebhook = await allowBotImTriggerSender(db, "owner_1", "bot_1", created.webhook.id, "tg:999", baseMs + 500)
    expect(allowOnWebhook).toEqual({ ok: false, code: "not_im" })
    const afterRejectedAllow = await getBotWebhookById(db, "owner_1", "bot_1", created.webhook.id)
    expect(afterRejectedAllow?.payloadFilter).toEqual(payloadFilter)
    expect(afterRejectedAllow?.coalesce).toEqual(coalesce)

    // Ignored delivery must NOT bump last_triggered_at_ms
    const ignoredDelivery = await makeDelivery(created.webhook.id, {
      externalDeliveryId: "gh-ignored-1",
      eventType: "workflow_run.completed",
      summary: "Cache Cleanup skipped",
      promptText: "",
      status: "ignored",
      lastError: "payload_filtered",
      nowMs: baseMs + 1_000,
    })
    expect(ignoredDelivery.inserted).toBe(true)
    expect((await getBotWebhookById(db, "owner_1", "bot_1", created.webhook.id))?.lastTriggeredAtMs).toBeNull()

    // Dispatched/pending delivery DOES bump last_triggered_at_ms
    const realDelivery = await makeDelivery(created.webhook.id, {
      externalDeliveryId: "gh-real-1",
      eventType: "workflow_run.completed",
      summary: "CI Gate failure",
      promptText: "prompt",
      status: "pending",
      nowMs: baseMs + 2_000,
    })
    expect(realDelivery.inserted).toBe(true)
    expect((await getBotWebhookById(db, "owner_1", "bot_1", created.webhook.id))?.lastTriggeredAtMs).toBe(baseMs + 2_000)

    // Updating only coalesce preserves payloadFilter; clearing both sets config_json = NULL
    const updatedCoalesce = await updateBotWebhook(db, "owner_1", "bot_1", created.webhook.id, {
      runtimeConfig: { payloadFilter, coalesce: { windowSec: 120, keyPath: null } },
      hasRuntimeConfig: true,
      nowMs: baseMs + 3_000,
    })
    expect(updatedCoalesce?.payloadFilter).toEqual(payloadFilter)
    expect(updatedCoalesce?.coalesce).toEqual({ windowSec: 120, keyPath: null })

    const cleared = await updateBotWebhook(db, "owner_1", "bot_1", created.webhook.id, {
      runtimeConfig: { payloadFilter: null, coalesce: null },
      hasRuntimeConfig: true,
      nowMs: baseMs + 4_000,
    })
    expect(cleared?.payloadFilter).toBeNull()
    expect(cleared?.coalesce).toBeNull()
    const rawRow = sqlite
      .prepare("SELECT config_json FROM community_bot_webhook WHERE id = ?")
      .get(created.webhook.id) as { config_json: string | null }
    expect(rawRow.config_json).toBeNull()
  })

  it("hides webhooks for soft-deleted bots/owners and deletes webhooks + IM reply refs inside softDeleteBot (RedTeam P2-1)", async () => {
    const baseMs = Date.parse("2026-12-19T00:00:00.000Z")
    const created = await makeWebhook({
      name: "Telegram Bot",
      provider: "telegram",
      tokenHash: "hash_soft_del",
      signingSecretEnc: "v1:aa:bb",
      nowMs: baseMs,
    })
    expect(created.ok).toBe(true)
    if (!created.ok) return
    await upsertBotImReplyRef(db, {
      botUserId: "bot_1",
      ref: "ext_tg_softdel",
      ownerUserId: "owner_1",
      triggerId: created.webhook.id,
      platform: "telegram",
      targetJson: JSON.stringify({ chatId: "99" }),
      nowMs: baseMs,
    })
    expect((await getBotWebhookByTokenHash(db, "hash_soft_del"))?.id).toBe(created.webhook.id)

    // Soft-deleted owner immediately hides webhook on token-hash lookup.
    sqlite.prepare("UPDATE user SET deletedAt = ? WHERE id = ?").run("2026-12-19T01:00:00.000Z", "owner_1")
    expect(await getBotWebhookByTokenHash(db, "hash_soft_del")).toBeNull()
    sqlite.prepare("UPDATE user SET deletedAt = NULL WHERE id = ?").run("owner_1")
    expect((await getBotWebhookByTokenHash(db, "hash_soft_del"))?.id).toBe(created.webhook.id)

    // Soft-deleted bot hides webhook even if row still existed, and softDeleteBot removes webhook + reply ref rows.
    sqlite.prepare("UPDATE user SET deletedAt = ? WHERE id = ?").run("2026-12-19T01:00:00.000Z", "bot_1")
    expect(await getBotWebhookByTokenHash(db, "hash_soft_del")).toBeNull()
    sqlite.prepare("UPDATE user SET deletedAt = NULL WHERE id = ?").run("bot_1")

    // Shim D1 db.batch on better-sqlite3 drizzle instance to exercise real softDeleteBot batch.
    const batchableDb = makeBatchableDb()
    expect(await softDeleteBot(batchableDb, "bot_1", "owner_1")).toBe(true)
    expect(await getBotWebhookByTokenHash(db, "hash_soft_del")).toBeNull()
    expect(await getBotWebhookById(db, "owner_1", "bot_1", created.webhook.id)).toBeNull()
    expect(await getBotImReplyRef(db, "bot_1", "ext_tg_softdel")).toBeNull()
  })

  it("creates and updates email send approval DM card embed status only when approvalId and digest match", async () => {
    const batchableDb = makeBatchableDb()
    const digest = "a".repeat(64)
    const embed = {
      kind: "email_send_approval" as const,
      approvalId: "emap_sql_1",
      botId: "bot_1",
      triggerId: "bwh_gm_1",
      accountEmail: "owner@example.test",
      digest,
      expiresAt: "2026-12-22T00:15:00.000Z",
      status: "pending" as const,
      summary: {
        to: ["bob@example.test"],
        cc: [],
        bcc: [],
        subject: "Launch update",
        attachmentCount: 0,
        attachments: [],
        snippet: "Ready to ship.",
        bodyTruncated: false,
        bodyCharLength: 14,
      },
    }
    const createdCard = await createEmailSendApprovalDmCard(batchableDb, "owner_1", "bot_1", embed)

    // Wrong digest leaves row unchanged
    expect(
      await updateEmailSendApprovalDmCardStatus(
        batchableDb,
        "owner_1",
        "bot_1",
        createdCard.messageId,
        "emap_sql_1",
        "b".repeat(64),
        "approved",
      ),
    ).toBeNull()

    // Matching approvalId + digest updates status and records sentMessageId
    const updatedCard = await updateEmailSendApprovalDmCardStatus(
      batchableDb,
      "owner_1",
      "bot_1",
      createdCard.messageId,
      "emap_sql_1",
      digest,
      "approved",
      "<m1@example.test>",
    )
    expect(updatedCard).toMatchObject({
      channelId: createdCard.channelId,
      embed: {
        approvalId: "emap_sql_1",
        status: "approved",
        sentMessageId: "<m1@example.test>",
      },
    })

    const updatedRow = sqlite
      .prepare("SELECT embeds FROM community_message WHERE id = ?")
      .get(createdCard.messageId) as { embeds: string }
    const parsedEmbeds = JSON.parse(updatedRow.embeds) as Array<{ status: string; sentMessageId?: string; decidedAt?: string }>
    expect(parsedEmbeds[0]?.status).toBe("approved")
    expect(parsedEmbeds[0]?.sentMessageId).toBe("<m1@example.test>")
    expect(parsedEmbeds[0]?.decidedAt).toBeTruthy()
  })

  it("batches getLatestPrivateInboxEventsBySources via runBatchDynamic and supports includeLastDelivery: false", async () => {
    const baseMs = 1_760_000_000_000
    const wh1 = await makeWebhook({
      name: "Hook A",
      provider: "github",
      tokenHash: "h_batch_a",
      instruction: "handle a",
      nowMs: baseMs,
    })
    const wh2 = await makeWebhook({
      name: "Hook B",
      provider: "github",
      tokenHash: "h_batch_b",
      instruction: "handle b",
      nowMs: baseMs + 1,
    })
    expect(wh1.ok && wh2.ok).toBe(true)
    if (!wh1.ok || !wh2.ok) return
    await makeDelivery(wh1.webhook.id, {
      externalDeliveryId: "d-a-1",
      eventType: "push",
      summary: "older",
      promptText: "p1",
      status: "dispatched",
      nowMs: baseMs + 1000,
    })
    await makeDelivery(wh1.webhook.id, {
      externalDeliveryId: "d-a-2",
      eventType: "push",
      summary: "latest-a",
      promptText: "p2",
      status: "dispatched",
      nowMs: baseMs + 2000,
    })
    await makeDelivery(wh2.webhook.id, {
      externalDeliveryId: "d-b-1",
      eventType: "issues",
      summary: "latest-b",
      promptText: "p3",
      status: "dispatched",
      nowMs: baseMs + 3000,
    })

    const withDelivery = await listBotWebhooks(db, "owner_1", "bot_1")
    expect(withDelivery.webhooks.map((w) => w.id)).toContain(wh1.webhook.id)
    expect(withDelivery.lastDeliveryByWebhookId[wh1.webhook.id]?.summary).toBe("latest-a")
    expect(withDelivery.lastDeliveryByWebhookId[wh2.webhook.id]?.summary).toBe("latest-b")

    const withoutDelivery = await listBotWebhooks(db, "owner_1", "bot_1", { includeLastDelivery: false })
    expect(withoutDelivery.webhooks).toHaveLength(withDelivery.webhooks.length)
    expect(withoutDelivery.lastDeliveryByWebhookId).toEqual({})

    // Verify native-batch D1-shaped adapter invokes db.batch once for multiple sources
    const batchSpy = vi.fn(async (stmts: Array<Promise<unknown>>) => {
      const out: unknown[] = []
      for (const stmt of stmts) out.push(await stmt)
      return out
    })
    const d1ShapedDb = makeBatchableDb(batchSpy, true)
    const batched = await listBotWebhooks(d1ShapedDb, "owner_1", "bot_1")
    expect(batchSpy).toHaveBeenCalledTimes(1)
    expect(batchSpy.mock.calls[0]?.[0]).toHaveLength(withDelivery.webhooks.length)
    expect(batched.lastDeliveryByWebhookId[wh1.webhook.id]?.summary).toBe("latest-a")
    expect(batched.lastDeliveryByWebhookId[wh2.webhook.id]?.summary).toBe("latest-b")
  })

  it("never prunes pending deliveries and isolates blocked/ignored traffic from dispatched dedupe keys", async () => {
    const baseMs = Date.parse("2026-12-26T00:00:00.000Z")
    const created = await makeWebhook({
      name: "Signed IM Hook",
      provider: "telegram",
      tokenHash: "hash_sec_prune",
      nowMs: baseMs,
    })
    expect(created.ok).toBe(true)
    if (!created.ok) return

    const offlinePending = await makeDelivery(created.webhook.id, {
      externalDeliveryId: "pending-offline-1",
      eventType: "im.message",
      summary: "queued while bot offline",
      promptText: "offline prompt",
      status: "pending",
      nowMs: baseMs + 100,
    })
    expect(offlinePending.inserted).toBe(true)

    const dispatchedSigned = await makeDelivery(created.webhook.id, {
      externalDeliveryId: "signed-replay-key-1",
      eventType: "im.message",
      summary: "already dispatched",
      promptText: "dispatched prompt",
      status: "dispatched",
      nowMs: baseMs + 200,
    })
    expect(dispatchedSigned.inserted).toBe(true)

    // Flood with >50 blocked and ignored rows from unallowlisted strangers.
    for (let i = 0; i < BOT_WEBHOOK_DELIVERY_RETENTION + 10; i++) {
      await makeDelivery(created.webhook.id, {
        externalDeliveryId: `stranger-noise-${i}`,
        eventType: "im.message",
        summary: `noise ${i}`,
        promptText: "",
        status: i % 2 === 0 ? "blocked" : "ignored",
        lastError: i % 2 === 0 ? "sender_not_allowed" : "mention_required",
        nowMs: baseMs + 10_000 + i,
      })
    }

    // Pending offline delivery must NEVER be evicted.
    const pendingRows = await listPendingPrivateInboxEventsForBot(db, "bot_1", 20)
    expect(pendingRows.map((r) => r.id)).toContain(offlinePending.delivery.id)

    // Dispatched dedupe key must NEVER be evicted by blocked/ignored flood (replay stays blocked).
    const replay = await makeDelivery(created.webhook.id, {
      externalDeliveryId: "signed-replay-key-1",
      eventType: "im.message",
      summary: "replayed message",
      promptText: "replayed prompt",
      status: "pending",
      nowMs: baseMs + 90_000,
    })
    expect(replay.inserted).toBe(false)
    expect(replay.delivery.id).toBe(dispatchedSigned.delivery.id)

    // Even a burst of >50 dispatched rows must NEVER evict an older pending delivery.
    for (let i = 0; i < BOT_WEBHOOK_DELIVERY_RETENTION + 5; i++) {
      await makeDelivery(created.webhook.id, {
        externalDeliveryId: `valid-disp-${i}`,
        eventType: "im.message",
        summary: `valid ${i}`,
        promptText: `body ${i}`,
        status: "dispatched",
        nowMs: baseMs + 100_000 + i,
      })
    }
    const pendingAfterDispatchedFlood = await listPendingPrivateInboxEventsForBot(db, "bot_1", 20)
    expect(pendingAfterDispatchedFlood.map((r) => r.id)).toContain(offlinePending.delivery.id)

    // Blocked/ignored bucket itself stays capped at BOT_WEBHOOK_DELIVERY_RETENTION.
    const noiseCount = (
      sqlite
        .prepare(
          `SELECT COUNT(*) AS cnt FROM community_bot_private_inbox
           WHERE source_kind = 'webhook' AND source_id = ? AND status IN ('blocked', 'ignored')`,
        )
        .get(created.webhook.id) as { cnt: number }
    ).cnt
    expect(noiseCount).toBe(BOT_WEBHOOK_DELIVERY_RETENTION)

    // Pending rows per bot are capped at MAX_PENDING_ROWS_PER_BOT (keeping newest 500),
    // isolated from blocked/ignored and dispatched caps.
    const seedPending = sqlite.prepare(
      `INSERT INTO community_bot_private_inbox
       (id, owner_user_id, bot_user_id, source_kind, source_id, event_type, summary, prompt_text, status, created_at_ms)
       VALUES (?, 'owner_1', 'bot_1', 'webhook', ?, 'im.message', ?, '', 'pending', ?)`,
    )
    const seedMany = sqlite.transaction(() => {
      for (let i = 0; i < MAX_PENDING_ROWS_PER_BOT - 1; i++) {
        seedPending.run(`bpi_seed_${i}`, created.webhook.id, `seed ${i}`, baseMs + 200_000 + i)
      }
    })
    seedMany()

    const newest1 = await makeDelivery(created.webhook.id, {
      externalDeliveryId: "pending-newest-1",
      eventType: "im.message",
      summary: "newest pending 1",
      promptText: "p1",
      status: "pending",
      nowMs: baseMs + 300_000,
    })
    const newest2 = await makeDelivery(created.webhook.id, {
      externalDeliveryId: "pending-newest-2",
      eventType: "im.message",
      summary: "newest pending 2",
      promptText: "p2",
      status: "pending",
      nowMs: baseMs + 300_001,
    })
    expect(newest1.inserted && newest2.inserted).toBe(true)

    const pendingTotal = (
      sqlite
        .prepare(`SELECT COUNT(*) AS cnt FROM community_bot_private_inbox WHERE bot_user_id = 'bot_1' AND status = 'pending'`)
        .get() as { cnt: number }
    ).cnt
    expect(pendingTotal).toBe(MAX_PENDING_ROWS_PER_BOT)

    // Oldest offlinePending and bpi_seed_0 were evicted; newest pending rows remain.
    const remainingIds = (
      sqlite
        .prepare(`SELECT id FROM community_bot_private_inbox WHERE bot_user_id = 'bot_1' AND status = 'pending'`)
        .all() as Array<{ id: string }>
    ).map((r) => r.id)
    expect(remainingIds).not.toContain(offlinePending.delivery.id)
    expect(remainingIds).not.toContain("bpi_seed_0")
    expect(remainingIds).toContain(newest1.delivery.id)
    expect(remainingIds).toContain(newest2.delivery.id)

    // Pending prune uses idx_community_bot_private_inbox_bot_pending with 0 TEMP B-TREE / 0 MATERIALIZE.
    const pendingPrunePlan = sqlite.prepare(
      `EXPLAIN QUERY PLAN DELETE FROM community_bot_private_inbox
       WHERE id IN (
         SELECT id FROM (
           SELECT id, ROW_NUMBER() OVER (ORDER BY created_at_ms DESC) AS rn
           FROM community_bot_private_inbox
           WHERE bot_user_id = CASE WHEN EXISTS (
               SELECT 1 FROM community_bot_private_inbox WHERE id = ?
             ) THEN 'bot_1' ELSE NULL END
             AND status = 'pending'
         ) WHERE rn > 500
       )`,
    ).all("bpi_probe") as Array<{ detail: string }>
    expect(pendingPrunePlan.every((row) => !row.detail.includes("TEMP B-TREE"))).toBe(true)
    expect(pendingPrunePlan.every((row) => !row.detail.includes("MATERIALIZE"))).toBe(true)
    expect(
      pendingPrunePlan.filter((row) =>
        row.detail.includes("idx_community_bot_private_inbox_bot_pending"),
      ),
    ).toHaveLength(1)

    // P2-4: pending insert with retentionLimit only emits the pending prune (never scans dispatched/failed).
    const loggedPendingSql: string[] = []
    const loggedSqlite = createMigratedSqlite()
    try {
      const loggedDb = drizzle(loggedSqlite, {
        schema,
        logger: { logQuery: (q) => loggedPendingSql.push(q) },
      }) as unknown as Database
      loggedSqlite.exec(`
        INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt, discriminator, isBot, ownerUserId)
        VALUES
          ('o_p', 'Owner', 'op@test', 1, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', '0001', 0, NULL),
          ('b_p', 'Bot', 'bp@test', 1, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', '0002', 1, 'o_p');
      `)
      loggedPendingSql.length = 0
      await enqueuePrivateInboxEvent(loggedDb, {
        ownerUserId: "o_p",
        botUserId: "b_p",
        sourceKind: "webhook",
        sourceId: "wh_p",
        eventType: "generic",
        summary: "pending only",
        promptText: "p",
        status: "pending",
        nowMs: 1_700_000_001_000,
        retentionLimit: 50,
      })
      const deletes = loggedPendingSql.filter((q) =>
        /^\s*delete\s+from\s+"community_bot_private_inbox"/i.test(q),
      )
      expect(deletes).toHaveLength(1)
      expect(deletes[0]).toContain("status = 'pending'")
      expect(deletes[0]).not.toContain("NOT IN ('pending', 'blocked', 'ignored')")
    } finally {
      loggedSqlite.close()
    }
  })

  it("revokes only target trigger replyRefs via deleteBotImReplyRefsByTrigger using trigger index", async () => {
    const nowMs = 1_700_000_000_000
    const wh1 = await createBotWebhook(db, {
      ownerUserId: "owner_1",
      botUserId: "bot_1",
      name: "Slack A",
      provider: "slack",
      category: "im",
      transport: "cloud_webhook",
      tokenHash: "hash_sl_a",
      signingSecretEnc: null,
      eventFilter: null,
      instruction: "",
      nowMs,
    })
    const wh2 = await createBotWebhook(db, {
      ownerUserId: "owner_1",
      botUserId: "bot_1",
      name: "Slack B",
      provider: "slack",
      category: "im",
      transport: "cloud_webhook",
      tokenHash: "hash_sl_b",
      signingSecretEnc: null,
      eventFilter: null,
      instruction: "",
      nowMs,
    })
    expect(wh1.ok && wh2.ok).toBe(true)
    if (!wh1.ok || !wh2.ok) return

    await upsertBotImReplyRef(db, {
      botUserId: "bot_1",
      ref: "ext_sl_a1",
      ownerUserId: "owner_1",
      triggerId: wh1.webhook.id,
      platform: "slack",
      targetJson: JSON.stringify({ platform: "slack", channel: "D1", senderId: "U1" }),
      nowMs,
    })
    await upsertBotImReplyRef(db, {
      botUserId: "bot_1",
      ref: "ext_sl_b1",
      ownerUserId: "owner_1",
      triggerId: wh2.webhook.id,
      platform: "slack",
      targetJson: JSON.stringify({ platform: "slack", channel: "D2", senderId: "U2" }),
      nowMs,
    })

    await deleteBotImReplyRefsByTrigger(db, wh1.webhook.id)
    expect(await getBotImReplyRef(db, "bot_1", "ext_sl_a1")).toBeNull()
    expect((await getBotImReplyRef(db, "bot_1", "ext_sl_b1"))?.triggerId).toBe(wh2.webhook.id)

    const plan = sqlite.prepare(
      `EXPLAIN QUERY PLAN DELETE FROM community_bot_im_reply_ref WHERE trigger_id = ?`,
    ).all(wh1.webhook.id) as Array<{ detail: string }>
    expect(plan.some((r) => r.detail.includes("idx_community_bot_im_reply_ref_trigger"))).toBe(true)
  })
})
