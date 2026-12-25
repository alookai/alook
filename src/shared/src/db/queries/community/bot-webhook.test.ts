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
  enqueuePrivateInboxEvent,
  listPendingPrivateInboxEventsForBot,
  updatePrivateInboxEventStatus,
} from "./bot-private-inbox"
import {
  allowBotImTriggerSender,
  createBotWebhook,
  createBotWebhookDelivery,
  createEmailSendApprovalDmCard,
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

  beforeEach(() => {
    sqlite = createMigratedSqlite()
    db = drizzle(sqlite, { schema }) as unknown as Database
    const nowIso = "2026-11-27T00:00:00.000Z"
    sqlite.prepare(
      `INSERT INTO user (id, name, email, emailVerified, avatarVersion, createdAt, updatedAt, isBot, ownerUserId, discriminator)
       VALUES (?, ?, ?, 1, 0, ?, ?, ?, ?, ?)`,
    ).run("owner_1", "gus", "gus@test.local", nowIso, nowIso, 0, null, "1813")
    sqlite.prepare(
      `INSERT INTO user (id, name, email, emailVerified, avatarVersion, createdAt, updatedAt, isBot, ownerUserId, discriminator)
       VALUES (?, ?, ?, 1, 0, ?, ?, ?, ?, ?)`,
    ).run("bot_1", "Claudette", "bot1@test.local", nowIso, nowIso, 1, "owner_1", "5211")
    sqlite.prepare(
      `INSERT INTO user (id, name, email, emailVerified, avatarVersion, createdAt, updatedAt, isBot, ownerUserId, discriminator)
       VALUES (?, ?, ?, 1, 0, ?, ?, ?, ?, ?)`,
    ).run("owner_2", "other", "other@test.local", nowIso, nowIso, 0, null, "9999")
  })

  afterEach(() => sqlite.close())

  it("supports webhook CRUD, unified private inbox dedup/resync across webhook + schedule, retention pruning, and indexed pending plan", async () => {
    const baseMs = Date.parse("2026-11-27T08:00:00.000Z")
    const created = await createBotWebhook(db, {
      ownerUserId: "owner_1",
      botUserId: "bot_1",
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

    const d1 = await createBotWebhookDelivery(db, {
      webhookId: created.webhook.id,
      ownerUserId: "owner_1",
      botUserId: "bot_1",
      externalDeliveryId: "gh-1",
      eventType: "workflow_run.completed",
      summary: "CI Gate failure",
      promptText: "prompt 1",
      status: "pending",
      nowMs: baseMs + 1000,
    })
    expect(d1.inserted).toBe(true)

    const d1Dup = await createBotWebhookDelivery(db, {
      webhookId: created.webhook.id,
      ownerUserId: "owner_1",
      botUserId: "bot_1",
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
      await createBotWebhookDelivery(db, {
        webhookId: created.webhook.id,
        ownerUserId: "owner_1",
        botUserId: "bot_1",
        externalDeliveryId: null,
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
      `EXPLAIN QUERY PLAN DELETE FROM community_bot_private_inbox WHERE source_kind = (CASE WHEN EXISTS (SELECT 1 FROM community_bot_private_inbox WHERE id = ?) THEN 'webhook' ELSE NULL END) AND source_id = ? AND id NOT IN (SELECT id FROM community_bot_private_inbox WHERE source_kind = 'webhook' AND source_id = ? ORDER BY created_at_ms DESC, id DESC LIMIT 50)`,
    ).all("inb_probe", created.webhook.id, created.webhook.id) as Array<{ detail: string }>
    expect(prunePlan.every((row) => !row.detail.includes("TEMP B-TREE"))).toBe(true)
    expect(prunePlan.some((row) => row.detail.includes("COVERING INDEX idx_community_bot_private_inbox_source_created"))).toBe(true)

    // P1-5: dedupe conflict with retentionLimit must return inserted=false and never prune existing rows
    const dedupeFirst = await createBotWebhookDelivery(db, {
      webhookId: created.webhook.id,
      ownerUserId: "owner_1",
      botUserId: "bot_1",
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
      const res = await createBotWebhook(db, {
        ownerUserId: "owner_1",
        botUserId: "bot_1",
        name: `Hook ${i}`,
        provider: "generic",
        tokenHash: `h_${i}`,
        signingSecretEnc: null,
        eventFilter: null,
        instruction: "",
      })
      expect(res.ok).toBe(true)
    }

    const overflow = await createBotWebhook(db, {
      ownerUserId: "owner_1",
      botUserId: "bot_1",
      name: "Overflow",
      provider: "generic",
      tokenHash: "h_overflow",
      signingSecretEnc: null,
      eventFilter: null,
      instruction: "",
    })
    expect(overflow).toEqual({ ok: false, code: "limit_exceeded" })

    sqlite.prepare("DELETE FROM user WHERE id = ?").run("bot_1")
    const afterDelete = await listBotWebhooks(db, "owner_1", "bot_1")
    expect(afterDelete.webhooks).toEqual([])
  })

  it("supports IM trigger allow-sender, daemon_poll listing, status updates, and indexed reply-ref lookups", async () => {
    const baseMs = Date.parse("2026-11-28T09:00:00.000Z")
    const created = await createBotWebhook(db, {
      ownerUserId: "owner_1",
      botUserId: "bot_1",
      name: "My WeChat",
      provider: "wechat",
      tokenHash: "wx_tok_1",
      signingSecretEnc: null,
      eventFilter: null,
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
    sqlite.prepare(
      `INSERT INTO user (id, name, email, emailVerified, avatarVersion, createdAt, updatedAt, isBot, ownerUserId, discriminator)
       VALUES (?, ?, ?, 1, 0, ?, ?, 1, ?, ?)`,
    ).run("bot_105", "TailBot", "bot105@test.local", nowIso, nowIso, "owner_1", "5212")

    const t1 = await createBotWebhook(db, {
      ownerUserId: "owner_1",
      botUserId: "bot_1",
      name: "WeChat 1",
      provider: "wechat",
      tokenHash: "wx_chunk_1",
      signingSecretEnc: null,
      eventFilter: null,
      instruction: "",
      nowMs: baseMs,
    })
    const t2 = await createBotWebhook(db, {
      ownerUserId: "owner_1",
      botUserId: "bot_105",
      name: "WeChat 105",
      provider: "wechat",
      tokenHash: "wx_chunk_2",
      signingSecretEnc: null,
      eventFilter: null,
      instruction: "",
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

    const created = await createBotWebhook(db, {
      ownerUserId: "owner_1",
      botUserId: "bot_1",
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
    const allowOnWebhook = await allowBotImTriggerSender(
      db,
      "owner_1",
      "bot_1",
      created.webhook.id,
      "tg:999",
      baseMs + 500,
    )
    expect(allowOnWebhook).toEqual({ ok: false, code: "not_im" })
    const afterRejectedAllow = await getBotWebhookById(db, "owner_1", "bot_1", created.webhook.id)
    expect(afterRejectedAllow?.payloadFilter).toEqual(payloadFilter)
    expect(afterRejectedAllow?.coalesce).toEqual(coalesce)

    // Ignored delivery must NOT bump last_triggered_at_ms
    const ignoredDelivery = await createBotWebhookDelivery(db, {
      webhookId: created.webhook.id,
      ownerUserId: "owner_1",
      botUserId: "bot_1",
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
    const realDelivery = await createBotWebhookDelivery(db, {
      webhookId: created.webhook.id,
      ownerUserId: "owner_1",
      botUserId: "bot_1",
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
    const created = await createBotWebhook(db, {
      ownerUserId: "owner_1",
      botUserId: "bot_1",
      name: "Telegram Bot",
      provider: "telegram",
      tokenHash: "hash_soft_del",
      signingSecretEnc: "v1:aa:bb",
      eventFilter: null,
      instruction: "",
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
    const batchableDb = Object.assign(Object.create(Object.getPrototypeOf(db)), db, {
      batch: async (stmts: Array<Promise<unknown>>) => {
        const out: unknown[] = []
        for (const stmt of stmts) out.push(await stmt)
        return out
      },
    }) as Database
    expect(await softDeleteBot(batchableDb, "bot_1", "owner_1")).toBe(true)
    expect(await getBotWebhookByTokenHash(db, "hash_soft_del")).toBeNull()
    expect(await getBotWebhookById(db, "owner_1", "bot_1", created.webhook.id)).toBeNull()
    expect(await getBotImReplyRef(db, "bot_1", "ext_tg_softdel")).toBeNull()
  })

  it("creates and updates email send approval DM card embed status only when approvalId and digest match", async () => {
    const batchableDb = Object.assign(Object.create(Object.getPrototypeOf(db)), db, {
      batch: async (stmts: Array<Promise<unknown>>) => {
        const out: unknown[] = []
        for (const stmt of stmts) out.push(await stmt)
        return out
      },
    }) as Database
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
      await updateEmailSendApprovalDmCardStatus(batchableDb, "owner_1", "bot_1", createdCard.messageId, "emap_sql_1", "b".repeat(64), "approved"),
    ).toBe(false)

    // Matching approvalId + digest updates status and records sentMessageId
    expect(
      await updateEmailSendApprovalDmCardStatus(batchableDb, "owner_1", "bot_1", createdCard.messageId, "emap_sql_1", digest, "approved", "<m1@example.test>"),
    ).toBe(true)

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
    const wh1 = await createBotWebhook(db, {
      ownerUserId: "owner_1",
      botUserId: "bot_1",
      name: "Hook A",
      provider: "github",
      tokenHash: "h_batch_a",
      signingSecretEnc: null,
      eventFilter: null,
      instruction: "handle a",
      nowMs: baseMs,
    })
    const wh2 = await createBotWebhook(db, {
      ownerUserId: "owner_1",
      botUserId: "bot_1",
      name: "Hook B",
      provider: "github",
      tokenHash: "h_batch_b",
      signingSecretEnc: null,
      eventFilter: null,
      instruction: "handle b",
      nowMs: baseMs + 1,
    })
    expect(wh1.ok && wh2.ok).toBe(true)
    if (!wh1.ok || !wh2.ok) return
    await createBotWebhookDelivery(db, {
      webhookId: wh1.webhook.id,
      ownerUserId: "owner_1",
      botUserId: "bot_1",
      externalDeliveryId: "d-a-1",
      eventType: "push",
      summary: "older",
      promptText: "p1",
      status: "dispatched",
      nowMs: baseMs + 1000,
    })
    await createBotWebhookDelivery(db, {
      webhookId: wh1.webhook.id,
      ownerUserId: "owner_1",
      botUserId: "bot_1",
      externalDeliveryId: "d-a-2",
      eventType: "push",
      summary: "latest-a",
      promptText: "p2",
      status: "dispatched",
      nowMs: baseMs + 2000,
    })
    await createBotWebhookDelivery(db, {
      webhookId: wh2.webhook.id,
      ownerUserId: "owner_1",
      botUserId: "bot_1",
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
    const d1ShapedDb = Object.assign(Object.create(Object.getPrototypeOf(db)), db, {
      batch: batchSpy,
      $client: { batch: batchSpy },
    }) as Database
    const batched = await listBotWebhooks(d1ShapedDb, "owner_1", "bot_1")
    expect(batchSpy).toHaveBeenCalledTimes(1)
    expect(batchSpy.mock.calls[0]?.[0]).toHaveLength(withDelivery.webhooks.length)
    expect(batched.lastDeliveryByWebhookId[wh1.webhook.id]?.summary).toBe("latest-a")
    expect(batched.lastDeliveryByWebhookId[wh2.webhook.id]?.summary).toBe("latest-b")
  })
})
