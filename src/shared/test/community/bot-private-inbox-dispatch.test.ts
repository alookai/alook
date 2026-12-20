import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type Sqlite from "better-sqlite3"
import { createMigratedDb } from "../helpers/migrated-db"
import { prepareNativeBatchStatement } from "../helpers/native-batch-prepare"
import type { Database } from "../../src/db"
import * as coreSchema from "../../src/db/schema"
import * as communitySchema from "../../src/db/community-schema"
import * as machineSchema from "../../src/db/community-machine-schema"
import * as communityBot from "../../src/db/queries/community/bot"
import * as communityBotAuditLog from "../../src/db/queries/community/bot-audit-log"
import * as communityBotPrivateInbox from "../../src/db/queries/community/bot-private-inbox"
import * as communityBotWebhook from "../../src/db/queries/community/bot-webhook"
import * as communitySchedule from "../../src/db/queries/community/schedule"
import {
  dispatchBotPrivateInboxEvent,
  resyncBotPrivateInboxForBots,
  type BotAuditWakeBroadcastEvent,
} from "../../src/community/bot-private-inbox-dispatch"
import { AuditLogWakeTriggerPayloadSchema } from "../../src/schemas"

describe("dispatchBotPrivateInboxEvent — activity log wake_trigger audit", () => {
  let sqlite: Sqlite.Database
  let db: Database

  beforeEach(() => {
    const migrated = createMigratedDb()
    sqlite = migrated.sqlite
    db = migrated.db
    ;(db as any).batch = (
      statements: Array<{ toSQL: () => { sql: string; params: unknown[] } }>,
    ) =>
      sqlite.transaction(() =>
        statements.map((statement) => {
          const query = statement.toSQL()
          const prepared = prepareNativeBatchStatement(sqlite, query)
          if (!prepared.reader) return prepared.run(...query.params)
          return prepared.all(...query.params).map((row: any) => {
            if (!("created_at" in row)) return row
            const { created_at: createdAt, ...rest } = row
            return { ...rest, createdAt }
          })
        }),
      )()

    const nowIso = "2026-11-28T00:00:00.000Z"
    db.insert(coreSchema.user)
      .values([
        {
          id: "owner_1",
          name: "gus",
          discriminator: "1813",
          email: "gus@test.local",
          emailVerified: true,
          isBot: false,
          ownerUserId: null,
          createdAt: nowIso,
          updatedAt: nowIso,
        },
        {
          id: "bot_1",
          name: "Claudette",
          discriminator: "5211",
          email: "bot1@test.local",
          emailVerified: true,
          isBot: true,
          ownerUserId: "owner_1",
          createdAt: nowIso,
          updatedAt: nowIso,
        },
      ])
      .run()
    db.insert(machineSchema.communityMachine)
      .values({
        id: "mach_1",
        userId: "owner_1",
        hostname: "macbook",
        displayName: "MacBook",
        status: "online",
        createdAt: nowIso,
        updatedAt: nowIso,
      })
      .run()
    db.insert(machineSchema.communityBotBinding)
      .values({
        userId: "bot_1",
        machineId: "mach_1",
        runtime: "codex",
        isActive: true,
        createdAt: nowIso,
      })
      .run()
    db.insert(communitySchema.communityServer)
      .values({
        id: "srv_1",
        name: "Alook",
        discriminator: "5620",
        ownerId: "owner_1",
        createdAt: nowIso,
      })
      .run()
    db.insert(communitySchema.communityServerMember)
      .values([
        { serverId: "srv_1", userId: "owner_1", role: "owner", joinedAt: nowIso },
        { serverId: "srv_1", userId: "bot_1", role: "member", joinedAt: nowIso },
      ])
      .run()
    db.insert(communitySchema.communityChannel)
      .values({
        id: "ch_1",
        serverId: "srv_1",
        name: "general",
        type: "text",
        isPrivate: false,
        position: 0,
        createdAt: nowIso,
      })
      .run()
    db.insert(communitySchema.communityMessage)
      .values({
        id: "msg_1",
        channelId: "ch_1",
        authorId: "owner_1",
        seq: 42,
        content: "Check CI daily",
        createdAt: nowIso,
      })
      .run()
  })

  afterEach(() => {
    sqlite.close()
  })

  it("records wake_trigger audit row and broadcasts when a webhook dispatches", async () => {
    const createdWebhook = await communityBotWebhook.createBotWebhook(db, {
      ownerUserId: "owner_1",
      botUserId: "bot_1",
      name: "GitHub alook",
      provider: "github",
      tokenHash: "tok_hash_1",
      signingSecretEnc: null,
      eventFilter: null,
      instruction: "",
      nowMs: 1_700_000_000_000,
    })
    expect(createdWebhook.ok).toBe(true)
    if (!createdWebhook.ok) return
    const webhook = createdWebhook.webhook
    const delivery = await communityBotWebhook.createBotWebhookDelivery(db, {
      ownerUserId: "owner_1",
      botUserId: "bot_1",
      webhookId: webhook.id,
      externalDeliveryId: "ext_1",
      eventType: "workflow_run.completed",
      summary: "CI failed on PR #1513",
      promptText: "[External Webhook Notification]\nCI failed on PR #1513",
      status: "pending",
      nowMs: 1_700_000_001_000,
    })
    const broadcasts: BotAuditWakeBroadcastEvent[] = []
    const result = await dispatchBotPrivateInboxEvent(
      db,
      async () => ({ sent: 1 }),
      delivery.delivery,
      {
        broadcastBotAuditEvent: async (ev) => {
          broadcasts.push(ev)
        },
      },
    )

    expect(result.outcome).toBe("dispatched")
    const rows = await communityBotAuditLog.listOwnedBotActivityEvents(db, {
      botId: "bot_1",
      ownerUserId: "owner_1",
      limit: 10,
    })
    expect(rows).toHaveLength(1)
    expect(rows?.[0]?.kind).toBe("wake_trigger")
    expect(rows?.[0]?.launchId).toBe(delivery.delivery.id)
    const parsedPayload = AuditLogWakeTriggerPayloadSchema.parse(JSON.parse(rows![0]!.payload))
    expect(parsedPayload).toEqual({
      reason: "webhook",
      triggerId: webhook.id,
      triggerName: "GitHub alook",
      provider: "github",
      eventType: "workflow_run.completed",
      summary: "CI failed on PR #1513",
    })

    expect(broadcasts).toEqual([
      {
        botId: "bot_1",
        ownerUserId: "owner_1",
        id: rows![0]!.id,
        kind: "wake_trigger",
        payload: parsedPayload,
        createdAt: rows![0]!.createdAt,
        launchId: delivery.delivery.id,
      },
    ])
  })

  it("does not write an audit row when machine is offline, and falls back gracefully if trigger was deleted before resync", async () => {
    const createdWebhook = await communityBotWebhook.createBotWebhook(db, {
      ownerUserId: "owner_1",
      botUserId: "bot_1",
      name: "Linear",
      provider: "linear",
      tokenHash: "tok_hash_2",
      signingSecretEnc: null,
      eventFilter: null,
      instruction: "",
      nowMs: 1_700_000_000_000,
    })
    expect(createdWebhook.ok).toBe(true)
    if (!createdWebhook.ok) return
    const webhook = createdWebhook.webhook
    const delivery = await communityBotWebhook.createBotWebhookDelivery(db, {
      ownerUserId: "owner_1",
      botUserId: "bot_1",
      webhookId: webhook.id,
      externalDeliveryId: "ext_2",
      eventType: "Issue.create",
      summary: "ENG-123 opened",
      promptText: "[External Webhook Notification]\nENG-123 opened",
      status: "pending",
      nowMs: 1_700_000_001_000,
    })

    const broadcasts: BotAuditWakeBroadcastEvent[] = []
    const offline = await dispatchBotPrivateInboxEvent(
      db,
      async () => ({ sent: 0 }),
      delivery.delivery,
      {
        broadcastBotAuditEvent: async (ev) => {
          broadcasts.push(ev)
        },
      },
    )
    expect(offline.outcome).toBe("pending")
    expect(broadcasts).toHaveLength(0)
    expect(
      await communityBotAuditLog.listOwnedBotActivityEvents(db, {
        botId: "bot_1",
        ownerUserId: "owner_1",
        limit: 10,
      }),
    ).toEqual([])

    // Simulate deleted webhook row while private inbox entry still exists.
    sqlite.prepare("DELETE FROM community_bot_webhook WHERE id = ?").run(webhook.id)
    const resync = await resyncBotPrivateInboxForBots(
      db,
      async () => ({ sent: 1 }),
      "owner_1",
      ["bot_1"],
      {
        broadcastBotAuditEvent: async (ev) => {
          broadcasts.push(ev)
        },
      },
    )
    expect(resync).toEqual({ attempted: 1, dispatched: 1, blocked: 0, dispatchedBotIds: ["bot_1"] })
    expect(broadcasts).toHaveLength(1)
    expect(broadcasts[0]?.payload).toEqual({
      reason: "webhook",
      triggerId: webhook.id,
      triggerName: "Trigger",
      provider: "generic",
      eventType: "Issue.create",
      summary: "ENG-123 opened",
    })
  })

  it("keeps webhook dispatch successful even when broadcast throws", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    try {
      const createdWebhook = await communityBotWebhook.createBotWebhook(db, {
        ownerUserId: "owner_1",
        botUserId: "bot_1",
        name: "Stripe",
        provider: "stripe",
        tokenHash: "tok_hash_3",
        signingSecretEnc: null,
        eventFilter: null,
        instruction: "",
        nowMs: 1_700_000_000_000,
      })
      expect(createdWebhook.ok).toBe(true)
      if (!createdWebhook.ok) return
      const webhook = createdWebhook.webhook
      const delivery = await communityBotWebhook.createBotWebhookDelivery(db, {
        ownerUserId: "owner_1",
        botUserId: "bot_1",
        webhookId: webhook.id,
        externalDeliveryId: "ext_3",
        eventType: "invoice.paid",
        summary: "Invoice paid",
        promptText: "[External Webhook Notification]\nInvoice paid",
        status: "pending",
        nowMs: 1_700_000_001_000,
      })
      const result = await dispatchBotPrivateInboxEvent(
        db,
        async () => ({ sent: 1 }),
        delivery.delivery,
        {
          broadcastBotAuditEvent: async () => {
            throw new Error("ws-do down")
          },
        },
      )
      expect(result.outcome).toBe("dispatched")
      const rows = await communityBotAuditLog.listOwnedBotActivityEvents(db, {
        botId: "bot_1",
        ownerUserId: "owner_1",
        limit: 10,
      })
      expect(rows).toHaveLength(1)
    } finally {
      warnSpy.mockRestore()
    }
  })

  it("records wake_trigger audit row and broadcasts when a schedule run dispatches", async () => {
    const created = await communitySchedule.createScheduleEvent(db, {
      ownerUserId: "owner_1",
      createdByUserId: "bot_1",
      title: "Daily triage",
      description: "Check open issues",
      startAtMs: 1_700_000_000_000,
      timeZone: "UTC",
      recurrence: null,
      sourceMessageId: "msg_1",
      sourceChannelId: "ch_1",
    })
    expect(created.ok).toBe(true)
    if (!created.ok) return

    const claimed = await communitySchedule.claimDueEventOccurrence(
      db,
      created.event,
      1_700_000_005_000,
    )
    expect(claimed?.status).toBe("pending")
    if (!claimed) return

    const pending = await communityBotPrivateInbox.listPendingPrivateInboxEventsForBot(db, "bot_1", 10)
    expect(pending).toHaveLength(1)

    const broadcasts: BotAuditWakeBroadcastEvent[] = []
    const result = await dispatchBotPrivateInboxEvent(
      db,
      async () => ({ sent: 1 }),
      pending[0]!,
      {
        broadcastBotAuditEvent: async (ev) => {
          broadcasts.push(ev)
        },
      },
    )

    expect(result.outcome).toBe("dispatched")
    const rows = await communityBotAuditLog.listOwnedBotActivityEvents(db, {
      botId: "bot_1",
      ownerUserId: "owner_1",
      limit: 10,
    })
    expect(rows).toHaveLength(1)
    expect(rows?.[0]?.kind).toBe("wake_trigger")
    expect(rows?.[0]?.launchId).toBe(`schrun_${claimed.id}`)
    const parsedPayload = AuditLogWakeTriggerPayloadSchema.parse(JSON.parse(rows![0]!.payload))
    expect(parsedPayload).toEqual({
      reason: "schedule",
      scheduleId: created.event.id,
      runId: claimed.id,
      title: "Daily triage",
      channel: "/Alook#5620/general",
      seq: 42,
    })
    expect(broadcasts).toEqual([
      {
        botId: "bot_1",
        ownerUserId: "owner_1",
        id: rows![0]!.id,
        kind: "wake_trigger",
        payload: parsedPayload,
        createdAt: rows![0]!.createdAt,
        launchId: `schrun_${claimed.id}`,
      },
    ])
  })

  it("records wake_trigger audit row with reason=im when an IM trigger dispatches", async () => {
    const createdIm = await communityBotWebhook.createBotWebhook(db, {
      ownerUserId: "owner_1",
      botUserId: "bot_1",
      name: "My Telegram",
      provider: "telegram",
      tokenHash: "tg_tok_hash_1",
      signingSecretEnc: "v1:aa:bb",
      outboundCredsEnc: "v1:cc:dd",
      eventFilter: null,
      instruction: "",
      nowMs: 1_700_000_000_000,
    })
    expect(createdIm.ok).toBe(true)
    if (!createdIm.ok) return

    const delivery = await communityBotWebhook.createBotWebhookDelivery(db, {
      ownerUserId: "owner_1",
      botUserId: "bot_1",
      webhookId: createdIm.webhook.id,
      externalDeliveryId: "tg-update-1",
      direction: "inbound",
      senderId: "123456",
      senderLabel: "Alice",
      chatLabel: "Release Ops",
      eventType: "im.message",
      summary: "Check PR #1514",
      promptText: '{"kind":"im","platform":"telegram","ref":"ext_tg_1","text":"Check PR #1514"}',
      status: "pending",
      nowMs: 1_700_000_001_000,
    })

    const broadcasts: BotAuditWakeBroadcastEvent[] = []
    const result = await dispatchBotPrivateInboxEvent(
      db,
      async () => ({ sent: 1 }),
      delivery.delivery,
      {
        broadcastBotAuditEvent: async (ev) => {
          broadcasts.push(ev)
        },
      },
    )

    expect(result.outcome).toBe("dispatched")
    const rows = await communityBotAuditLog.listOwnedBotActivityEvents(db, {
      botId: "bot_1",
      ownerUserId: "owner_1",
      limit: 10,
    })
    expect(rows).toHaveLength(1)
    const parsedPayload = AuditLogWakeTriggerPayloadSchema.parse(JSON.parse(rows![0]!.payload))
    expect(parsedPayload).toEqual({
      reason: "im",
      triggerId: createdIm.webhook.id,
      triggerName: "My Telegram",
      platform: "telegram",
      senderLabel: "Alice",
      chatLabel: "Release Ops",
      summary: "Check PR #1514",
    })
    expect(broadcasts).toHaveLength(1)
    expect(broadcasts[0]?.payload).toEqual(parsedPayload)
  })

  it("A3: resyncBotPrivateInboxForBots caches getBotWakeContext per bot, skips existing backfill, and preserves per-bot FIFO", async () => {
    const createdWebhook = await communityBotWebhook.createBotWebhook(db, {
      ownerUserId: "owner_1",
      botUserId: "bot_1",
      name: "Linear",
      provider: "linear",
      tokenHash: "tok_hash_fifo",
      signingSecretEnc: null,
      eventFilter: null,
      instruction: "",
      nowMs: 1_700_000_000_000,
    })
    expect(createdWebhook.ok).toBe(true)
    if (!createdWebhook.ok) return

    for (let i = 1; i <= 3; i++) {
      await communityBotWebhook.createBotWebhookDelivery(db, {
        ownerUserId: "owner_1",
        botUserId: "bot_1",
        webhookId: createdWebhook.webhook.id,
        externalDeliveryId: `ext_fifo_${i}`,
        eventType: "Issue.create",
        summary: `Issue ${i}`,
        promptText: `prompt-${i}`,
        status: "pending",
        nowMs: 1_700_000_000_000 + i * 1_000,
      })
    }

    const wakeCtxSpy = vi.spyOn(communityBot, "getBotWakeContext")
    const webhookSpy = vi.spyOn(communityBotWebhook, "getBotWebhookById")
    const dispatchedSummaries: string[] = []

    const resync = await resyncBotPrivateInboxForBots(
      db,
      async (_machineId, payload) => {
        dispatchedSummaries.push(String((payload as { prompt?: string }).prompt ?? ""))
        return { sent: 1 }
      },
      "owner_1",
      ["bot_1"],
    )

    expect(resync).toEqual({ attempted: 3, dispatched: 3, blocked: 0, dispatchedBotIds: ["bot_1"] })
    expect(dispatchedSummaries).toEqual(["prompt-1", "prompt-2", "prompt-3"])
    expect(wakeCtxSpy).toHaveBeenCalledTimes(1)
    expect(webhookSpy).toHaveBeenCalledTimes(1)
    wakeCtxSpy.mockRestore()
    webhookSpy.mockRestore()
  })

  it("handles DM schedule surface checks (allowed vs blocked), pending push retry, and resync schedule backfill", async () => {
    const nowIso = "2026-11-28T00:00:00.000Z"
    db.insert(communitySchema.communityChannel)
      .values({
        id: "ch_dm_sched",
        serverId: null,
        name: "",
        type: "dm",
        topic: "",
        position: 0,
        archived: 0,
        messageCount: 1,
        creatorId: "owner_1",
        createdAt: nowIso,
      })
      .run()
    db.insert(communitySchema.communityChannelMember)
      .values([
        { id: "dm_cm_1", channelId: "ch_dm_sched", userId: "owner_1", relation: "access", addedAt: nowIso },
        { id: "dm_cm_2", channelId: "ch_dm_sched", userId: "bot_1", relation: "access", addedAt: nowIso },
      ])
      .run()
    db.insert(communitySchema.communityMessage)
      .values({
        id: "msg_dm_sched",
        channelId: "ch_dm_sched",
        authorId: "owner_1",
        content: "remind me in DM",
        type: "default",
        seq: 1,
        createdAt: nowIso,
      })
      .run()

    // 1. DM schedule run with allowed DM surface -> dispatches, and when push fails -> marks pending error
    const dmSched = await communitySchedule.createScheduleEvent(db, {
      ownerUserId: "owner_1",
      createdByUserId: "bot_1",
      title: "DM reminder",
      description: "ping owner",
      startAtMs: 1_700_000_000_000,
      timeZone: "UTC",
      recurrence: null,
      sourceMessageId: "msg_dm_sched",
      sourceChannelId: "ch_dm_sched",
    })
    expect(dmSched.ok).toBe(true)
    if (!dmSched.ok) return
    const dmRun = await communitySchedule.claimDueEventOccurrence(db, dmSched.event, 1_700_000_005_000)
    expect(dmRun).not.toBeNull()
    const [dmEvent] = await communityBotPrivateInbox.listPendingPrivateInboxEventsForBot(db, "bot_1", 10)
    expect(dmEvent).toBeDefined()

    const retryRes = await dispatchBotPrivateInboxEvent(
      db,
      async () => ({ sent: 0 }),
      dmEvent!,
      { notifyScheduleChange: async () => {} },
    )
    expect(retryRes.outcome).toBe("pending")

    // 2. Blocking the DM peer causes schedule dispatch to fail closed with blocked_access
    db.insert(communitySchema.communityFriendship)
      .values({
        id: "fr_block_sched",
        requesterId: "owner_1",
        addresseeId: "bot_1",
        status: "blocked",
        createdAt: nowIso,
        updatedAt: nowIso,
      })
      .run()
    const blockedRes = await dispatchBotPrivateInboxEvent(
      db,
      async () => ({ sent: 1 }),
      dmEvent!,
      { notifyScheduleChange: async () => {} },
    )
    expect(blockedRes.outcome).toBe("blocked_access")

    // 3. resyncBotPrivateInboxForBots backfills a pending schedule run whose private inbox row is missing
    const sched2 = await communitySchedule.createScheduleEvent(db, {
      ownerUserId: "owner_1",
      createdByUserId: "bot_1",
      title: "Backfill check",
      description: "test backfill",
      startAtMs: 1_700_000_010_000,
      timeZone: "UTC",
      recurrence: null,
      sourceMessageId: "msg_1",
      sourceChannelId: "ch_1",
    })
    expect(sched2.ok).toBe(true)
    if (!sched2.ok) return
    const run2 = await communitySchedule.claimDueEventOccurrence(db, sched2.event, 1_700_000_015_000)
    expect(run2).not.toBeNull()
    // Remove the inbox row for run2 so resync exercises backfillSchedulePrivateInboxEventsBatch
    sqlite.prepare("DELETE FROM community_bot_private_inbox WHERE source_ref_id = ?").run(run2!.id)

    const resynced = await resyncBotPrivateInboxForBots(
      db,
      async () => ({ sent: 1 }),
      "owner_1",
      ["bot_1"],
    )
    expect(resynced.dispatched).toBe(1)
    expect(resynced.dispatchedBotIds).toEqual(["bot_1"])
  })

  it("never duplicates push or clobbers dispatched inbox row when resync dispatches first, and skips deleted/acked runs", async () => {
    const baseMs = 1_700_000_020_000
    const s1 = await communitySchedule.createScheduleEvent(db, {
      ownerUserId: "owner_1",
      createdByUserId: "bot_1",
      title: "Race with resync",
      startAtMs: baseMs,
      timeZone: "UTC",
      recurrence: null,
      sourceMessageId: "msg_1",
      sourceChannelId: "ch_1",
    })
    expect(s1.ok).toBe(true)
    if (!s1.ok) return

    const [c1] = await communitySchedule.claimDueEventOccurrences(db, [s1.event], baseMs)
    expect(c1?.inboxEvent).not.toBeNull()

    // (a) Concurrent /resync-bots dispatches s1 first
    let pushes = 0
    const resync = await resyncBotPrivateInboxForBots(
      db,
      async () => {
        pushes += 1
        return { sent: 1 }
      },
      "owner_1",
      ["bot_1"],
    )
    expect(resync.dispatched).toBe(1)
    expect(pushes).toBe(1)

    // Stale alarm() dispatch with claimed.inboxEvent must NOT push again AND must NOT clobber DB inbox row from "dispatched" -> "ignored"
    const staleResult = await dispatchBotPrivateInboxEvent(
      db,
      async () => {
        pushes += 1
        return { sent: 1 }
      },
      c1!.inboxEvent!,
      { prefetchedEvent: c1!.event },
    )
    expect(staleResult.outcome).toBe("ignored")
    expect(pushes).toBe(1)
    const inboxRowsS1 = await communityBotPrivateInbox.listPrivateInboxEventsForSource(
      db,
      "owner_1",
      "bot_1",
      "schedule",
      s1.event.id,
      5,
    )
    expect(inboxRowsS1).toHaveLength(1)
    expect(inboxRowsS1[0]?.status).toBe("dispatched")

    // (b) Mid-batch acked/completed schedule run skips push and emits no wake audit event
    const s2 = await communitySchedule.createScheduleEvent(db, {
      ownerUserId: "owner_1",
      createdByUserId: "bot_1",
      title: "Acked before dispatch",
      startAtMs: baseMs + 60_000,
      timeZone: "UTC",
      recurrence: null,
      sourceMessageId: "msg_1",
      sourceChannelId: "ch_1",
    })
    expect(s2.ok).toBe(true)
    if (!s2.ok) return
    const [c2] = await communitySchedule.claimDueEventOccurrences(db, [s2.event], baseMs + 60_000)
    expect(c2?.inboxEvent).not.toBeNull()
    await communitySchedule.updateScheduleEvent(db, "owner_1", s2.event.id, { ack: true, nowMs: baseMs + 61_000 })

    const beforeAudit = await communityBotAuditLog.listOwnedBotActivityEvents(db, {
      botId: "bot_1",
      ownerUserId: "owner_1",
      limit: 20,
    })
    const ackedResult = await dispatchBotPrivateInboxEvent(
      db,
      async () => {
        pushes += 1
        return { sent: 1 }
      },
      c2!.inboxEvent!,
      { prefetchedEvent: c2!.event },
    )
    expect(ackedResult.outcome).toBe("ignored")
    expect(pushes).toBe(1)
    const afterAudit = await communityBotAuditLog.listOwnedBotActivityEvents(db, {
      botId: "bot_1",
      ownerUserId: "owner_1",
      limit: 20,
    })
    expect(afterAudit.length).toBe(beforeAudit.length)

    // (c) Concurrent resync dispatches while a racing dispatch enters markRunOutcome("pending", "machine_offline") -> DB inbox row stays "dispatched"
    const s3 = await communitySchedule.createScheduleEvent(db, {
      ownerUserId: "owner_1",
      createdByUserId: "bot_1",
      title: "Concurrent markRunOutcome race",
      startAtMs: baseMs + 120_000,
      timeZone: "UTC",
      recurrence: null,
      sourceMessageId: "msg_1",
      sourceChannelId: "ch_1",
    })
    expect(s3.ok).toBe(true)
    if (!s3.ok) return
    const [c3] = await communitySchedule.claimDueEventOccurrences(db, [s3.event], baseMs + 120_000)
    expect(c3?.inboxEvent).not.toBeNull()

    await dispatchBotPrivateInboxEvent(
      db,
      async () => {
        // Simulate concurrent /resync-bots winning dispatch before this push returns { sent: 0 }
        await resyncBotPrivateInboxForBots(db, async () => ({ sent: 1 }), "owner_1", ["bot_1"])
        return { sent: 0 }
      },
      c3!.inboxEvent!,
      { prefetchedEvent: c3!.event },
    )
    const inboxRowsS3 = await communityBotPrivateInbox.listPrivateInboxEventsForSource(
      db,
      "owner_1",
      "bot_1",
      "schedule",
      s3.event.id,
      5,
    )
    expect(inboxRowsS3).toHaveLength(1)
    expect(inboxRowsS3[0]?.status).toBe("dispatched")
  })
})
