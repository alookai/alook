import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type Sqlite from "better-sqlite3"
import { createMigratedDb } from "../helpers/migrated-db"
import { prepareNativeBatchStatement } from "../helpers/native-batch-prepare"
import type { Database } from "../../src/db"
import * as coreSchema from "../../src/db/schema"
import * as communitySchema from "../../src/db/community-schema"
import * as machineSchema from "../../src/db/community-machine-schema"
import * as communityAgentInbox from "../../src/db/queries/community/agent-inbox"
import * as communityAttachment from "../../src/db/queries/community/attachment"
import * as communityBot from "../../src/db/queries/community/bot"
import * as communityBotAuditLog from "../../src/db/queries/community/bot-audit-log"
import * as communityBotPrivateInbox from "../../src/db/queries/community/bot-private-inbox"
import * as communityBotWebhook from "../../src/db/queries/community/bot-webhook"
import * as communityPage from "../../src/db/queries/community/page"
import * as communitySchedule from "../../src/db/queries/community/schedule"
import * as docStorage from "../../src/community/doc-storage"
import {
  dispatchBotPrivateInboxEvent,
  dispatchBotPrivateInboxEventsBatch,
  resyncBotPrivateInboxForBots,
  type BotAuditWakeBroadcastEvent,
} from "../../src/community/bot-private-inbox-dispatch"
import { AuditLogWakeTriggerPayloadSchema } from "../../src/schemas"

describe("dispatchBotPrivateInboxEvent — activity log wake_trigger audit", () => {
  const NOW_ISO = "2026-11-28T00:00:00.000Z"
  let sqlite: Sqlite.Database
  let db: Database

  const seedUser = (
    id: string,
    name: string,
    discriminator: string,
    email: string,
    opts: { isBot?: boolean; ownerUserId?: string | null } = {},
  ) => {
    db.insert(coreSchema.user).values({
      id,
      name,
      discriminator,
      email,
      emailVerified: true,
      isBot: opts.isBot ?? false,
      ownerUserId: opts.ownerUserId ?? null,
      createdAt: NOW_ISO,
      updatedAt: NOW_ISO,
    }).run()
  }

  const seedChannelWithMessage = (opts: {
    id: string
    type: string
    msgId: string
    seq: number
    content: string
    name?: string
    serverId?: string | null
    parentChannelId?: string | null
    parentMessageId?: string | null
    position?: number
    members?: string[]
    blockedPeer?: string
  }) => {
    db.insert(communitySchema.communityChannel).values({
      id: opts.id,
      serverId: opts.serverId ?? null,
      name: opts.name ?? "",
      type: opts.type,
      parentChannelId: opts.parentChannelId ?? null,
      parentMessageId: opts.parentMessageId ?? null,
      topic: "",
      isPrivate: false,
      position: opts.position ?? 0,
      archived: 0,
      messageCount: 1,
      creatorId: "owner_1",
      createdAt: NOW_ISO,
    }).run()
    if (opts.members?.length) {
      db.insert(communitySchema.communityChannelMember).values(
        opts.members.map((userId) => ({ id: `${opts.id}_${userId}`, channelId: opts.id, userId, relation: "access", addedAt: NOW_ISO })),
      ).run()
    }
    if (opts.blockedPeer) {
      db.insert(communitySchema.communityFriendship).values({
        id: `fr_block_${opts.id}`,
        requesterId: "owner_1",
        addresseeId: opts.blockedPeer,
        status: "blocked",
        createdAt: NOW_ISO,
        updatedAt: NOW_ISO,
      }).run()
    }
    db.insert(communitySchema.communityMessage).values({
      id: opts.msgId,
      channelId: opts.id,
      authorId: "owner_1",
      content: opts.content,
      type: "default",
      seq: opts.seq,
      createdAt: NOW_ISO,
    }).run()
  }

  type SpyBatchStmt = PromiseLike<unknown> & { toSQL?: () => { sql: string; params: unknown[] } }
  const withBatchSpy = async <T>(
    onBatch: (stmts: readonly SpyBatchStmt[], origBatch: (stmts: unknown[]) => Promise<unknown[]>) => Promise<unknown[]>,
    fn: () => Promise<T>,
  ): Promise<T> => {
    const dbAny = db as unknown as { batch: (stmts: unknown[]) => Promise<unknown[]> }
    const origBatch = dbAny.batch
    ;(sqlite as unknown as { batch?: unknown }).batch = () => {}
    dbAny.batch = (stmts) => onBatch(stmts as readonly SpyBatchStmt[], origBatch)
    try {
      return await fn()
    } finally {
      dbAny.batch = origBatch
      delete (sqlite as unknown as { batch?: unknown }).batch
    }
  }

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

    seedUser("owner_1", "gus", "1813", "gus@test.local")
    seedUser("bot_1", "Claudette", "5211", "bot1@test.local", { isBot: true, ownerUserId: "owner_1" })
    db.insert(machineSchema.communityMachine).values({
      id: "mach_1",
      userId: "owner_1",
      hostname: "macbook",
      displayName: "MacBook",
      status: "online",
      createdAt: NOW_ISO,
      updatedAt: NOW_ISO,
    }).run()
    db.insert(machineSchema.communityBotBinding).values({
      userId: "bot_1",
      machineId: "mach_1",
      runtime: "codex",
      isActive: true,
      createdAt: NOW_ISO,
    }).run()
    db.insert(communitySchema.communityServer).values({
      id: "srv_1",
      name: "Alook",
      discriminator: "5620",
      ownerId: "owner_1",
      createdAt: NOW_ISO,
    }).run()
    db.insert(communitySchema.communityServerMember).values([
      { serverId: "srv_1", userId: "owner_1", role: "owner", joinedAt: NOW_ISO },
      { serverId: "srv_1", userId: "bot_1", role: "member", joinedAt: NOW_ISO },
    ]).run()
    seedChannelWithMessage({
      id: "ch_1",
      serverId: "srv_1",
      name: "general",
      type: "text",
      msgId: "msg_1",
      seq: 42,
      content: "Check CI daily",
    })
  })

  afterEach(() => {
    sqlite.close()
  })

  const createWebhook = async (
    overrides: Partial<Parameters<typeof communityBotWebhook.createBotWebhook>[1]> & {
      name: string
      provider: string
      tokenHash: string
    },
  ) => {
    const created = await communityBotWebhook.createBotWebhook(db, {
      ownerUserId: "owner_1",
      botUserId: "bot_1",
      signingSecretEnc: null,
      eventFilter: null,
      instruction: "",
      nowMs: 1_700_000_000_000,
      ...overrides,
    })
    expect(created.ok).toBe(true)
    if (!created.ok) throw new Error("expected webhook creation to succeed")
    return created.webhook
  }

  const createDelivery = (
    webhookId: string,
    overrides: Partial<Parameters<typeof communityBotWebhook.createBotWebhookDelivery>[1]> & {
      externalDeliveryId: string
      eventType: string
      summary: string
      promptText: string
    },
  ) =>
    communityBotWebhook.createBotWebhookDelivery(db, {
      ownerUserId: "owner_1",
      botUserId: "bot_1",
      webhookId,
      status: "pending",
      nowMs: 1_700_000_001_000,
      ...overrides,
    })

  const createSchedule = async (
    overrides: Partial<Parameters<typeof communitySchedule.createScheduleEvent>[1]> & {
      title: string
    },
  ) => {
    const created = await communitySchedule.createScheduleEvent(db, {
      ownerUserId: "owner_1",
      createdByUserId: "bot_1",
      startAtMs: 1_700_000_000_000,
      timeZone: "UTC",
      recurrence: null,
      sourceMessageId: "msg_1",
      sourceChannelId: "ch_1",
      ...overrides,
    })
    expect(created.ok).toBe(true)
    if (!created.ok) throw new Error("expected schedule creation to succeed")
    return created.event
  }

  const listActivity = (limit = 10) =>
    communityBotAuditLog.listOwnedBotActivityEvents(db, {
      botId: "bot_1",
      ownerUserId: "owner_1",
      limit,
    })

  const listScheduleInbox = (sourceId: string) =>
    communityBotPrivateInbox.listPrivateInboxEventsForSource(
      db,
      "owner_1",
      "bot_1",
      "schedule",
      sourceId,
      5,
    )

  const seedSecondBot = (opts?: { machineId?: string; inServer?: boolean }) => {
    const machineId = opts?.machineId ?? "mach_1"
    sqlite
      .prepare(
        `INSERT OR IGNORE INTO user_product_plan (user_id, plan_id, assigned_at, updated_at) VALUES ('owner_1', 'house', ?, ?)`,
      )
      .run(NOW_ISO, NOW_ISO)
    seedUser("bot_2", "Maia", "6751", "bot2@test.local", { isBot: true, ownerUserId: "owner_1" })
    if (machineId !== "mach_1") {
      db.insert(machineSchema.communityMachine).values({
        id: machineId,
        userId: "owner_1",
        hostname: "mini",
        displayName: "Mac Mini",
        status: "online",
        createdAt: NOW_ISO,
        updatedAt: NOW_ISO,
      }).run()
    }
    db.insert(machineSchema.communityBotBinding).values({
      userId: "bot_2", machineId, runtime: "codex", isActive: true, createdAt: NOW_ISO,
    }).run()
    if (opts?.inServer !== false) {
      db.insert(communitySchema.communityServerMember).values({
        serverId: "srv_1", userId: "bot_2", role: "member", joinedAt: NOW_ISO,
      }).run()
    }
  }

  const seedDmChannel = (
    channelId: string,
    peerBotId: string,
    msgId: string,
    seq: number,
    opts?: { blocked?: boolean },
  ) =>
    seedChannelWithMessage({
      id: channelId,
      type: "dm",
      msgId,
      seq,
      content: `DM ${channelId}`,
      members: ["owner_1", peerBotId],
      blockedPeer: opts?.blocked ? peerBotId : undefined,
    })

  type EnqueueInput = Parameters<typeof communityBotPrivateInbox.enqueuePrivateInboxEvent>[1]
  const enqueueInbox = (
    overrides: Partial<EnqueueInput> & Pick<EnqueueInput, "sourceKind" | "sourceId" | "eventType" | "summary" | "promptText">,
  ) =>
    communityBotPrivateInbox.enqueuePrivateInboxEvent(db, {
      ownerUserId: "owner_1",
      botUserId: "bot_1",
      status: "pending",
      nowMs: 1_700_000_601_000,
      ...overrides,
    })

  it("records wake_trigger audit row and broadcasts when a webhook dispatches", async () => {
    const webhook = await createWebhook({ name: "GitHub alook", provider: "github", tokenHash: "tok_hash_1" })
    const delivery = await createDelivery(webhook.id, {
      externalDeliveryId: "ext_1",
      eventType: "workflow_run.completed",
      summary: "CI failed on PR #1513",
      promptText: "[External Webhook Notification]\nCI failed on PR #1513",
    })
    const broadcasts: BotAuditWakeBroadcastEvent[] = []
    const result = await dispatchBotPrivateInboxEvent(db, async () => ({ sent: 1 }), delivery.delivery, {
      broadcastBotAuditEvent: async (ev) => {
        broadcasts.push(ev)
      },
    })

    expect(result.outcome).toBe("dispatched")
    const rows = await listActivity()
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
    const webhook = await createWebhook({ name: "Linear", provider: "linear", tokenHash: "tok_hash_2" })
    const delivery = await createDelivery(webhook.id, {
      externalDeliveryId: "ext_2",
      eventType: "Issue.create",
      summary: "ENG-123 opened",
      promptText: "[External Webhook Notification]\nENG-123 opened",
    })

    const broadcasts: BotAuditWakeBroadcastEvent[] = []
    const captureBroadcast = async (ev: BotAuditWakeBroadcastEvent) => {
      broadcasts.push(ev)
    }
    const offline = await dispatchBotPrivateInboxEvent(db, async () => ({ sent: 0 }), delivery.delivery, {
      broadcastBotAuditEvent: captureBroadcast,
    })
    expect(offline.outcome).toBe("pending")
    expect(broadcasts).toHaveLength(0)
    expect(await listActivity()).toEqual([])

    // Simulate deleted webhook row while private inbox entry still exists.
    sqlite.prepare("DELETE FROM community_bot_webhook WHERE id = ?").run(webhook.id)
    const resync = await resyncBotPrivateInboxForBots(db, async () => ({ sent: 1 }), "owner_1", ["bot_1"], {
      broadcastBotAuditEvent: captureBroadcast,
    })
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
      const webhook = await createWebhook({ name: "Stripe", provider: "stripe", tokenHash: "tok_hash_3" })
      const delivery = await createDelivery(webhook.id, {
        externalDeliveryId: "ext_3",
        eventType: "invoice.paid",
        summary: "Invoice paid",
        promptText: "[External Webhook Notification]\nInvoice paid",
      })
      const result = await dispatchBotPrivateInboxEvent(db, async () => ({ sent: 1 }), delivery.delivery, {
        broadcastBotAuditEvent: async () => {
          throw new Error("ws-do down")
        },
      })
      expect(result.outcome).toBe("dispatched")
      expect(await listActivity()).toHaveLength(1)
    } finally {
      warnSpy.mockRestore()
    }
  })

  it("records wake_trigger audit row and broadcasts when a schedule run dispatches", async () => {
    const event = await createSchedule({ title: "Daily triage", description: "Check open issues" })
    const claimed = await communitySchedule.claimDueEventOccurrence(db, event, 1_700_000_005_000)
    expect(claimed?.status).toBe("pending")
    if (!claimed) return

    const pending = await communityBotPrivateInbox.listPendingPrivateInboxEventsForBot(db, "bot_1", 10)
    expect(pending).toHaveLength(1)

    const broadcasts: BotAuditWakeBroadcastEvent[] = []
    const result = await dispatchBotPrivateInboxEvent(db, async () => ({ sent: 1 }), pending[0]!, {
      broadcastBotAuditEvent: async (ev) => {
        broadcasts.push(ev)
      },
    })

    expect(result.outcome).toBe("dispatched")
    const rows = await listActivity()
    expect(rows).toHaveLength(1)
    expect(rows?.[0]?.kind).toBe("wake_trigger")
    expect(rows?.[0]?.launchId).toBe(`schrun_${claimed.id}`)
    const parsedPayload = AuditLogWakeTriggerPayloadSchema.parse(JSON.parse(rows![0]!.payload))
    expect(parsedPayload).toEqual({
      reason: "schedule",
      scheduleId: event.id,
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
    const webhook = await createWebhook({
      name: "My Telegram",
      provider: "telegram",
      tokenHash: "tg_tok_hash_1",
      signingSecretEnc: "v1:aa:bb",
      outboundCredsEnc: "v1:cc:dd",
    })
    const delivery = await createDelivery(webhook.id, {
      externalDeliveryId: "tg-update-1",
      direction: "inbound",
      senderId: "123456",
      senderLabel: "Alice",
      chatLabel: "Release Ops",
      eventType: "im.message",
      summary: "Check PR #1514",
      promptText: '{"kind":"im","platform":"telegram","ref":"ext_tg_1","text":"Check PR #1514"}',
    })

    const broadcasts: BotAuditWakeBroadcastEvent[] = []
    const result = await dispatchBotPrivateInboxEvent(db, async () => ({ sent: 1 }), delivery.delivery, {
      broadcastBotAuditEvent: async (ev) => {
        broadcasts.push(ev)
      },
    })

    expect(result.outcome).toBe("dispatched")
    const rows = await listActivity()
    expect(rows).toHaveLength(1)
    const parsedPayload = AuditLogWakeTriggerPayloadSchema.parse(JSON.parse(rows![0]!.payload))
    expect(parsedPayload).toEqual({
      reason: "im",
      triggerId: webhook.id,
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
    const webhook = await createWebhook({ name: "Linear", provider: "linear", tokenHash: "tok_hash_fifo" })
    for (let i = 1; i <= 3; i++) {
      await createDelivery(webhook.id, {
        externalDeliveryId: `ext_fifo_${i}`,
        eventType: "Issue.create",
        summary: `Issue ${i}`,
        promptText: `prompt-${i}`,
        nowMs: 1_700_000_000_000 + i * 1_000,
      })
    }

    const wakeCtxSpy = vi.spyOn(communityBot, "getBotWakeContext")
    const webhookSpy = vi.spyOn(communityBotWebhook, "getBotWebhooksByIds")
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
    seedDmChannel("ch_dm_sched", "bot_1", "msg_dm_sched", 1)

    // 1. DM schedule run with allowed DM surface -> dispatches, and when push fails -> marks pending error
    const dmEventObj = await createSchedule({
      title: "DM reminder",
      description: "ping owner",
      sourceMessageId: "msg_dm_sched",
      sourceChannelId: "ch_dm_sched",
    })
    const dmRun = await communitySchedule.claimDueEventOccurrence(db, dmEventObj, 1_700_000_005_000)
    expect(dmRun).not.toBeNull()
    const [dmEvent] = await communityBotPrivateInbox.listPendingPrivateInboxEventsForBot(db, "bot_1", 10)
    expect(dmEvent).toBeDefined()

    const retryRes = await dispatchBotPrivateInboxEvent(db, async () => ({ sent: 0 }), dmEvent!, {
      notifyScheduleChange: async () => {},
    })
    expect(retryRes.outcome).toBe("pending")

    // 2. Blocking the DM peer causes schedule dispatch to fail closed with blocked_access
    db.insert(communitySchema.communityFriendship).values({
      id: "fr_block_sched",
      requesterId: "owner_1",
      addresseeId: "bot_1",
      status: "blocked",
      createdAt: NOW_ISO,
      updatedAt: NOW_ISO,
    }).run()
    const blockedRes = await dispatchBotPrivateInboxEvent(db, async () => ({ sent: 1 }), dmEvent!, {
      notifyScheduleChange: async () => {},
    })
    expect(blockedRes.outcome).toBe("blocked_access")

    // 3. resyncBotPrivateInboxForBots backfills a pending schedule run whose private inbox row is missing
    const sched2Event = await createSchedule({
      title: "Backfill check",
      description: "test backfill",
      startAtMs: 1_700_000_010_000,
    })
    const run2 = await communitySchedule.claimDueEventOccurrence(db, sched2Event, 1_700_000_015_000)
    expect(run2).not.toBeNull()
    // Remove the inbox row for run2 so resync exercises backfillSchedulePrivateInboxEventsBatch
    sqlite.prepare("DELETE FROM community_bot_private_inbox WHERE source_ref_id = ?").run(run2!.id)

    const resynced = await resyncBotPrivateInboxForBots(db, async () => ({ sent: 1 }), "owner_1", ["bot_1"])
    expect(resynced.dispatched).toBe(1)
    expect(resynced.dispatchedBotIds).toEqual(["bot_1"])
  })

  it("never duplicates push or clobbers dispatched inbox row when resync dispatches first, and skips deleted/acked runs", async () => {
    const baseMs = 1_700_000_020_000
    const s1Event = await createSchedule({ title: "Race with resync", startAtMs: baseMs })
    const [c1] = await communitySchedule.claimDueEventOccurrences(db, [s1Event], baseMs)
    expect(c1?.inboxEvent).not.toBeNull()

    // (a) Concurrent /resync-bots dispatches s1 first
    let pushes = 0
    const pushCounter = async () => {
      pushes += 1
      return { sent: 1 }
    }
    const resync = await resyncBotPrivateInboxForBots(db, pushCounter, "owner_1", ["bot_1"])
    expect(resync.dispatched).toBe(1)
    expect(pushes).toBe(1)

    // Stale alarm() dispatch with claimed.inboxEvent must NOT push again AND must NOT clobber DB inbox row from "dispatched" -> "ignored"
    const staleResult = await dispatchBotPrivateInboxEvent(db, pushCounter, c1!.inboxEvent!, {
      prefetchedEvent: c1!.event,
    })
    expect(staleResult.outcome).toBe("ignored")
    expect(pushes).toBe(1)
    const inboxRowsS1 = await listScheduleInbox(s1Event.id)
    expect(inboxRowsS1).toHaveLength(1)
    expect(inboxRowsS1[0]?.status).toBe("dispatched")

    // (b) Mid-batch acked/completed schedule run skips push and emits no wake audit event
    const s2Event = await createSchedule({ title: "Acked before dispatch", startAtMs: baseMs + 60_000 })
    const [c2] = await communitySchedule.claimDueEventOccurrences(db, [s2Event], baseMs + 60_000)
    expect(c2?.inboxEvent).not.toBeNull()
    await communitySchedule.updateScheduleEvent(db, "owner_1", s2Event.id, { ack: true, nowMs: baseMs + 61_000 })

    const beforeAudit = await listActivity(20)
    const ackedResult = await dispatchBotPrivateInboxEvent(db, pushCounter, c2!.inboxEvent!, {
      prefetchedEvent: c2!.event,
    })
    expect(ackedResult.outcome).toBe("ignored")
    expect(pushes).toBe(1)
    expect(beforeAudit).not.toBeNull()
    expect((await listActivity(20))?.length).toBe(beforeAudit!.length)

    // (c) Concurrent resync dispatches while a racing dispatch enters markRunOutcome("pending", "machine_offline") -> DB inbox row stays "dispatched"
    const s3Event = await createSchedule({ title: "Concurrent markRunOutcome race", startAtMs: baseMs + 120_000 })
    const [c3] = await communitySchedule.claimDueEventOccurrences(db, [s3Event], baseMs + 120_000)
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
    const inboxRowsS3 = await listScheduleInbox(s3Event.id)
    expect(inboxRowsS3).toHaveLength(1)
    expect(inboxRowsS3[0]?.status).toBe("dispatched")
  })

  it("batches multi-bot resync (schedules on text + DM, webhooks, blocked DM, acked run) into 1 machine push, 1 audit broadcast, and 1 schedule notify", async () => {
    seedSecondBot()
    seedDmChannel("ch_dm_batch", "bot_1", "msg_dm_batch", 7)
    seedDmChannel("ch_dm_blocked", "bot_2", "msg_dm_blocked", 9, { blocked: true })

    const baseMs = 1_700_000_200_000
    const sText = await createSchedule({ title: "Text job", startAtMs: baseMs })
    const sDm = await createSchedule({
      title: "DM job",
      sourceMessageId: "msg_dm_batch",
      sourceChannelId: "ch_dm_batch",
      startAtMs: baseMs + 1_000,
    })
    const sBot2 = await createSchedule({
      createdByUserId: "bot_2",
      title: "Bot2 job",
      startAtMs: baseMs + 2_000,
    })
    const sBlockedDm = await createSchedule({
      createdByUserId: "bot_2",
      title: "Blocked DM job",
      sourceMessageId: "msg_dm_blocked",
      sourceChannelId: "ch_dm_blocked",
      startAtMs: baseMs + 2_500,
    })
    const sAcked = await createSchedule({
      createdByUserId: "bot_2",
      title: "Already acked job",
      startAtMs: baseMs + 3_000,
    })
    await communitySchedule.claimDueEventOccurrences(
      db,
      [sText, sDm, sBot2, sBlockedDm, sAcked],
      baseMs + 5_000,
    )
    await communitySchedule.updateScheduleEvent(db, "owner_1", sAcked.id, {
      ack: true,
      nowMs: baseMs + 6_000,
    })

    const wh1 = await createWebhook({ name: "GH", provider: "github", tokenHash: "tok_b_1" })
    const wh2 = await createWebhook({
      botUserId: "bot_2",
      name: "TG",
      provider: "telegram",
      category: "im",
      tokenHash: "tok_b_2",
    })
    await createDelivery(wh1.id, {
      externalDeliveryId: "ext_b_1",
      eventType: "push",
      summary: "Push 1",
      promptText: "p-wh-1",
      nowMs: baseMs + 10_000,
    })
    await createDelivery(wh2.id, {
      botUserId: "bot_2",
      externalDeliveryId: "ext_b_2",
      eventType: "im.message",
      summary: "TG 1",
      promptText: "p-im-2",
      nowMs: baseMs + 11_000,
    })

    const pushedBatches: Array<{ machineId: string; launchIds: string[] }> = []
    const auditBatches: BotAuditWakeBroadcastEvent[][] = []
    const scheduleBatches: Array<Array<{ ownerUserId: string; eventId: string; reason: "run_updated" }>> = []
    const bgTasks: Promise<unknown>[] = []

    const res = await resyncBotPrivateInboxForBots(
      db,
      async () => {
        throw new Error("should use pushAgentEventsBatch for multi-command machine batch")
      },
      "owner_1",
      ["bot_1", "bot_2"],
      {
        pushAgentEventsBatch: async (machineId, commands) => {
          pushedBatches.push({ machineId, launchIds: commands.map((c) => c.launchId) })
          return { sent: 1 }
        },
        broadcastBotAuditEventsBatch: async (events) => {
          auditBatches.push([...events])
        },
        notifyScheduleChangesBatch: async (changes) => {
          scheduleBatches.push([...changes])
        },
        waitUntil: (p) => {
          bgTasks.push(p)
        },
      },
    )
    await Promise.all(bgTasks)

    expect(res.attempted).toBe(6)
    expect(res.dispatched).toBe(5)
    expect(res.blocked).toBe(1)
    expect(res.dispatchedBotIds.sort()).toEqual(["bot_1", "bot_2"])
    expect(pushedBatches).toHaveLength(1)
    expect(pushedBatches[0]!.machineId).toBe("mach_1")
    expect(pushedBatches[0]!.launchIds).toHaveLength(5)
    expect(auditBatches).toHaveLength(1)
    expect(auditBatches[0]!).toHaveLength(5)
    expect(scheduleBatches).toHaveLength(1)
    expect(scheduleBatches[0]!.map((c) => c.eventId).sort()).toEqual(
      [sBlockedDm.id, sBot2.id, sDm.id, sText.id].sort(),
    )

    // Offline machine batch marks all pending without writing audit rows
    const whOffline = await createWebhook({ name: "Off", provider: "generic", tokenHash: "tok_b_off" })
    await createDelivery(whOffline.id, {
      externalDeliveryId: "ext_off_1",
      eventType: "ping",
      summary: "Off 1",
      promptText: "off-1",
      nowMs: baseMs + 20_000,
    })
    await createDelivery(whOffline.id, {
      externalDeliveryId: "ext_off_2",
      eventType: "ping",
      summary: "Off 2",
      promptText: "off-2",
      nowMs: baseMs + 21_000,
    })
    const offRes = await resyncBotPrivateInboxForBots(
      db,
      async () => ({ sent: 0 }),
      "owner_1",
      ["bot_1"],
      {
        pushAgentEventsBatch: async () => ({ sent: 0 }),
      },
    )
    expect(offRes).toEqual({ attempted: 2, dispatched: 0, blocked: 0, dispatchedBotIds: [] })
  })

  it("uses single-item pushAgentEvent (not pushAgentEventsBatch) when dispatching 1 event", async () => {
    const baseMs = 1_700_000_300_000
    const sched = await createSchedule({ title: "Single fast path", startAtMs: baseMs })
    const [claimed] = await communitySchedule.claimDueEventOccurrences(db, [sched], baseMs + 1_000)
    expect(claimed?.inboxEvent).not.toBeNull()

    let singlePush = 0
    let auditCount = 0
    let notifyCount = 0
    const res = await dispatchBotPrivateInboxEvent(
      db,
      async () => {
        singlePush += 1
        return { sent: 1 }
      },
      claimed!.inboxEvent!,
      {
        pushAgentEventsBatch: async () => {
          throw new Error("should not call pushAgentEventsBatch for 1 event")
        },
        broadcastBotAuditEvent: async () => {
          auditCount += 1
        },
        notifyScheduleChange: async () => {
          notifyCount += 1
        },
      },
    )

    expect(res.outcome).toBe("dispatched")
    expect(singlePush).toBe(1)
    expect(auditCount).toBe(1)
    expect(notifyCount).toBe(1)
  })

  it("falls back per-entry on rolling-upgrade unsupported /push-batch without duplicating already-delivered commands", async () => {
    const webhook = await createWebhook({ name: "Roll", provider: "github", tokenHash: "tok_roll" })
    const d1 = await createDelivery(webhook.id, {
      externalDeliveryId: "ext_roll_1",
      eventType: "push",
      summary: "Item 1",
      promptText: "roll-1",
      nowMs: 1_700_000_400_000,
    })
    const d2 = await createDelivery(webhook.id, {
      externalDeliveryId: "ext_roll_2",
      eventType: "push",
      summary: "Item 2",
      promptText: "roll-2",
      nowMs: 1_700_000_401_000,
    })
    const d3 = await createDelivery(webhook.id, {
      externalDeliveryId: "ext_roll_3",
      eventType: "push",
      summary: "Item 3",
      promptText: "roll-3",
      nowMs: 1_700_000_402_000,
    })

    let batchCalls = 0
    const singleLaunchIds: string[] = []
    const res = await dispatchBotPrivateInboxEventsBatch(
      db,
      async (_machineId, cmd) => {
        singleLaunchIds.push(cmd.launchId)
        // First delivery succeeds, then daemon disconnects for remaining commands
        return { sent: singleLaunchIds.length === 1 ? 1 : 0 }
      },
      [d1.delivery, d2.delivery, d3.delivery],
      {
        pushAgentEventsBatch: async () => {
          batchCalls += 1
          return { sent: 0, unsupported: true }
        },
      },
    )

    expect(batchCalls).toBe(1)
    expect(singleLaunchIds).toEqual([d1.delivery.id, d2.delivery.id, d3.delivery.id])
    expect(res).toEqual({ attempted: 3, dispatched: 1, blocked: 0, dispatchedBotIds: ["bot_1"] })

    const rows = await communityBotPrivateInbox.listPrivateInboxEventsForSource(
      db,
      "owner_1",
      "bot_1",
      "webhook",
      webhook.id,
      10,
    )
    const byId = new Map(rows.map((r) => [r.id, r]))
    expect(byId.get(d1.delivery.id)?.status).toBe("dispatched")
    expect(byId.get(d2.delivery.id)?.status).toBe("pending")
    expect(byId.get(d2.delivery.id)?.lastError).toBe("machine_offline")
    expect(byId.get(d3.delivery.id)?.status).toBe("pending")
    expect(await listActivity()).toHaveLength(1)
  })

  it("resolves thread (deduped needRefFallback) and group_dm channel refs and skips acked runs in batch", async () => {
    seedSecondBot()
    seedChannelWithMessage({
      id: "ch_thread_1", serverId: "srv_1", name: "Thread", type: "thread",
      parentChannelId: "ch_1", parentMessageId: "msg_1", position: 1,
      msgId: "msg_thread_1", seq: 5, content: "Thread",
    })
    seedChannelWithMessage({
      id: "grp_1", name: "Ops Group", type: "group_dm",
      members: ["owner_1", "bot_1"], msgId: "msg_grp_1", seq: 3, content: "Group",
    })

    const baseMs = 1_700_000_500_000
    const sThread1 = await createSchedule({ title: "Thread job 1", sourceMessageId: "msg_thread_1", sourceChannelId: "ch_thread_1", startAtMs: baseMs })
    const sThread2 = await createSchedule({ createdByUserId: "bot_2", title: "Thread job 2", sourceMessageId: "msg_thread_1", sourceChannelId: "ch_thread_1", startAtMs: baseMs + 1_000 })
    const sGroup = await createSchedule({ title: "Group job", sourceMessageId: "msg_grp_1", sourceChannelId: "grp_1", startAtMs: baseMs + 1_500 })
    const sAcked = await createSchedule({ title: "Already acked", startAtMs: baseMs + 2_000 })
    const claimed = await communitySchedule.claimDueEventOccurrences(
      db,
      [sThread1, sThread2, sGroup, sAcked],
      baseMs + 3_000,
    )
    await communitySchedule.updateScheduleEvent(db, "owner_1", sAcked.id, { ack: true, nowMs: baseMs + 4_000 })

    const resolveSpy = vi.spyOn(communityAgentInbox, "resolveUnreadNoticeChannel")
    const pushedPrompts: string[] = []
    const res = await dispatchBotPrivateInboxEventsBatch(
      db,
      async (_machineId, cmd) => {
        pushedPrompts.push(cmd.prompt)
        return { sent: 1 }
      },
      claimed.map((c) => c.inboxEvent!),
    )

    expect(res.dispatched).toBe(3)
    expect(res.attempted).toBe(3)
    expect(resolveSpy).toHaveBeenCalledTimes(1)
    expect(pushedPrompts.filter((p) => p.includes("/Alook#5620/general/#42"))).toHaveLength(2)
    expect(pushedPrompts.some((p) => p.includes("/.group/grp_1"))).toBe(true)
    resolveSpy.mockRestore()
  })

  it("enforces page access checks in batch (allowed + page_access_revoked) and preserves CAS on mid-batch concurrent ack", async () => {
    seedUser("reader_1", "Reader", "3333", "reader@test.local")
    db.insert(communitySchema.communityServerMember)
      .values({ serverId: "srv_1", userId: "reader_1", role: "member", joinedAt: NOW_ISO })
      .run()

    const archive = await communityAttachment.createAttachment(db, {
      uploaderId: "bot_1",
      r2Key: "attachments/pg_batch_1.zip",
      filename: "page.zip",
      contentType: "application/zip",
      size: 128,
    })
    const page = await communityPage.createPage(db, {
      id: "pg_batch_1",
      artifactId: "art_pg_batch_1",
      archiveAttachmentId: archive.id,
      ownerUserId: "owner_1",
      botId: "bot_1",
      type: "page",
      title: "Interactive batch page",
      createdAt: NOW_ISO,
    })
    db.insert(communitySchema.communityMessage).values({
      id: "msg_page_1", channelId: "ch_1", authorId: "bot_1", seq: 43, content: "Shared interactive page", createdAt: NOW_ISO,
    }).run()
    await communityPage.pageBindingStatement(db, { id: page.id, messageId: "msg_page_1", authorId: "bot_1" })

    const ownerPageEv = await enqueueInbox({
      sourceKind: "page",
      sourceId: page.id,
      senderId: "owner_1",
      senderLabel: "@gus#1813",
      chatLabel: "Interactive batch page",
      eventType: "page.send",
      summary: "Owner click",
      promptText: "owner-page-prompt",
      nowMs: 1_700_000_601_000,
    })
    const revokedPageEv = await enqueueInbox({
      sourceKind: "page",
      sourceId: page.id,
      sourceRefId: "msg_page_1",
      senderId: "reader_1",
      senderLabel: "@Reader#3333",
      chatLabel: "Interactive batch page",
      eventType: "page.send",
      summary: "Reader click",
      promptText: "reader-page-prompt",
      nowMs: 1_700_000_602_000,
    })
    // Revoke reader access by hiding owner's bots in the server before batch dispatch
    sqlite
      .prepare("UPDATE community_server_member SET hide_my_bots = 1 WHERE server_id = 'srv_1' AND user_id = 'owner_1'")
      .run()

    const sRace = await createSchedule({ title: "Mid-batch concurrent ack", startAtMs: 1_700_000_603_000 })
    const [cRace] = await communitySchedule.claimDueEventOccurrences(db, [sRace], 1_700_000_604_000)

    const pushedLaunchIds: string[] = []
    const res = await dispatchBotPrivateInboxEventsBatch(
      db,
      async (_machineId, cmd) => {
        pushedLaunchIds.push(cmd.launchId)
        return { sent: 1 }
      },
      [ownerPageEv.event, revokedPageEv.event, cRace!.inboxEvent!],
      {
        pushAgentEventsBatch: async (_machineId, cmds) => {
          pushedLaunchIds.push(...cmds.map((c) => c.launchId))
          // Simulate concurrent ack arriving between Wave 1 and Phase 3 commit
          await communitySchedule.updateScheduleEvent(db, "owner_1", sRace.id, {
            ack: true,
            nowMs: 1_700_000_605_000,
          })
          return { sent: 1 }
        },
      },
    )

    expect(res.blocked).toBe(1)
    expect(pushedLaunchIds).toEqual([ownerPageEv.event.id, `schrun_${cRace!.run.id}`])
    const revokedRow = sqlite
      .prepare("SELECT status, last_error FROM community_bot_private_inbox WHERE id = ?")
      .get(revokedPageEv.event.id) as { status: string; last_error: string }
    expect(revokedRow).toEqual({ status: "failed", last_error: "page_access_revoked" })
    // Concurrent ack won CAS on community_schedule_run (must stay completed, not overwritten to dispatched)
    const runAfter = await communitySchedule.getScheduleRunById(db, cRace!.run.id)
    expect(runAfter?.status).toBe("completed")
  })

  it("splits multi-machine batches across >64 commands, >512 KiB byte budgets, and >50 D1 status statements", async () => {
    seedSecondBot({ machineId: "mach_2", inServer: false })

    const wh1 = await createWebhook({ name: "Many", provider: "github", tokenHash: "tok_many" })
    const wh2 = await createWebhook({ botUserId: "bot_2", name: "Large", provider: "generic", tokenHash: "tok_large" })
    const events: communityBotPrivateInbox.StoredBotPrivateInboxEvent[] = []
    for (let i = 0; i < 66; i++) {
      const d = await createDelivery(wh1.id, {
        externalDeliveryId: `ext_many_${i}`, eventType: "push", summary: `M${i}`, promptText: `p-${i}`, nowMs: 1_700_000_700_000 + i,
      })
      events.push(d.delivery)
    }
    const bigPrompt = "A".repeat(300 * 1024)
    for (let i = 0; i < 2; i++) {
      const d = await createDelivery(wh2.id, {
        botUserId: "bot_2",
        externalDeliveryId: `ext_big_${i}`,
        eventType: "blob",
        summary: `Big ${i}`,
        promptText: bigPrompt,
        nowMs: 1_700_000_800_000 + i,
      })
      events.push(d.delivery)
    }

    const batchSizesByMachine: Array<{ machineId: string; count: number }> = []
    const singleByMachine: string[] = []
    const res = await dispatchBotPrivateInboxEventsBatch(
      db,
      async (machineId) => {
        singleByMachine.push(machineId)
        return { sent: machineId === "mach_1" ? 1 : 0 }
      },
      events,
      {
        pushAgentEventsBatch: async (machineId, cmds) => {
          batchSizesByMachine.push({ machineId, count: cmds.length })
          return { sent: machineId === "mach_1" ? 1 : 0 }
        },
      },
    )

    expect(res.attempted).toBe(68)
    expect(res.dispatched).toBe(66)
    expect(res.dispatchedBotIds).toEqual(["bot_1"])
    // mach_1's 66 events split into [64, 2] batch chunks; mach_2's two 300 KiB events exceed 512 KiB so split into 2 single pushes
    expect(batchSizesByMachine).toEqual([
      { machineId: "mach_1", count: 64 },
      { machineId: "mach_1", count: 2 },
    ])
    expect(singleByMachine).toEqual(["mach_2", "mach_2"])
  })

  it("isolates throwing machine push and page access errors so sibling machines and blocked/ignored status transitions still commit", async () => {
    seedSecondBot({ machineId: "mach_2" })
    seedDmChannel("ch_dm_err_iso", "bot_1", "msg_dm_err_iso", 12, { blocked: true })

    const wh1 = await createWebhook({ name: "M1", provider: "github", tokenHash: "tok_iso_1" })
    const wh2 = await createWebhook({ botUserId: "bot_2", name: "M2", provider: "github", tokenHash: "tok_iso_2" })
    const d1 = await createDelivery(wh1.id, {
      externalDeliveryId: "ext_iso_1",
      eventType: "push",
      summary: "M1 ok",
      promptText: "m1-ok",
      nowMs: 1_700_000_900_000,
    })
    const d2a = await createDelivery(wh2.id, {
      botUserId: "bot_2",
      externalDeliveryId: "ext_iso_2a",
      eventType: "push",
      summary: "M2 boom a",
      promptText: "m2-boom-a",
      nowMs: 1_700_000_901_000,
    })
    const d2b = await createDelivery(wh2.id, {
      botUserId: "bot_2",
      externalDeliveryId: "ext_iso_2b",
      eventType: "push",
      summary: "M2 boom b",
      promptText: "m2-boom-b",
      nowMs: 1_700_000_902_000,
    })
    const blockedSched = await createSchedule({
      title: "Blocked DM during throw",
      sourceMessageId: "msg_dm_err_iso",
      sourceChannelId: "ch_dm_err_iso",
      startAtMs: 1_700_000_903_000,
    })
    const [blockedClaimed] = await communitySchedule.claimDueEventOccurrences(db, [blockedSched], 1_700_000_904_000)
    const missingRunEv = await enqueueInbox({
      sourceKind: "schedule",
      sourceId: "sch_missing",
      sourceRefId: null,
      dedupeKey: "missing-run",
      eventType: "schedule.triggered",
      summary: "No run",
      promptText: "",
      nowMs: 1_700_000_905_000,
    })
    const throwingPageEv = await enqueueInbox({
      sourceKind: "page",
      sourceId: "pg_throw",
      senderId: "owner_1",
      senderLabel: "@gus#1813",
      chatLabel: "Throw page",
      eventType: "page.send",
      summary: "Page error",
      promptText: "page-err",
      nowMs: 1_700_000_906_000,
    })

    const pageSpy = vi
      .spyOn(docStorage, "resolvePageInteractiveAccess")
      .mockRejectedValueOnce(new Error("transient D1 page error"))
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    try {
      const res = await dispatchBotPrivateInboxEventsBatch(
        db,
        async (machineId) => {
          if (machineId === "mach_2") throw new Error("mach_2 single throw")
          return { sent: 1 }
        },
        [d1.delivery, d2a.delivery, d2b.delivery, blockedClaimed!.inboxEvent!, missingRunEv.event, throwingPageEv.event],
        {
          pushAgentEventsBatch: async (machineId) => {
            if (machineId === "mach_2") throw new Error("mach_2 batch throw")
            return { sent: 1 }
          },
        },
      )

      expect(res.dispatched).toBe(1)
      expect(res.blocked).toBe(1)
      expect(res.dispatchedBotIds).toEqual(["bot_1"])

      const statusOf = (id: string) =>
        sqlite
          .prepare("SELECT status, last_error FROM community_bot_private_inbox WHERE id = ?")
          .get(id) as { status: string; last_error: string | null }
      expect(statusOf(d1.delivery.id)).toEqual({ status: "dispatched", last_error: null })
      expect(statusOf(d2a.delivery.id)).toEqual({ status: "pending", last_error: "machine_offline" })
      expect(statusOf(d2b.delivery.id)).toEqual({ status: "pending", last_error: "machine_offline" })
      expect(statusOf(blockedClaimed!.inboxEvent!.id)).toEqual({ status: "failed", last_error: "source_message_inaccessible" })
      expect(statusOf(missingRunEv.event.id)).toEqual({ status: "ignored", last_error: "schedule_run_missing" })
      expect(statusOf(throwingPageEv.event.id)).toEqual({ status: "pending", last_error: "page_access_check_failed" })
      expect(await listActivity()).toHaveLength(1)
    } finally {
      pageSpy.mockRestore()
      warnSpy.mockRestore()
    }
  })

  it("keeps schedule (runUpdate, inboxUpdate) pairs atomic when chunking >50 status statements", async () => {
    const baseMs = 1_700_001_000_000
    const scheds = []
    for (let i = 0; i < 26; i++) {
      scheds.push(await createSchedule({ title: `Pair ${i}`, startAtMs: baseMs + i * 1_000 }))
    }
    const claimed = await communitySchedule.claimDueEventOccurrences(db, scheds, baseMs + 50_000)
    const batchSizes: number[] = []
    await withBatchSpy(
      (stmts, origBatch) => {
        batchSizes.push(stmts.length)
        return origBatch(stmts as unknown[])
      },
      async () => {
        const res = await dispatchBotPrivateInboxEventsBatch(
          db,
          async () => ({ sent: 1 }),
          claimed.map((c) => c.inboxEvent!),
          { pushAgentEventsBatch: async () => ({ sent: 1 }) },
        )
        expect(res.dispatched).toBe(26)
        // 26 schedule pairs = 52 statements; chunks into [50, 2] (both even — no pair ever split!)
        expect(batchSizes.filter((n) => n === 50 || n === 2)).toEqual([50, 2])
      },
    )
  })

  it("batches multi-owner schedule and webhook lookups in single db.batch waves while enforcing owner isolation", async () => {
    seedUser("owner_2", "bob", "2002", "bob@test.local")
    seedUser("bot_2", "Nova", "2022", "bot2@test.local", { isBot: true, ownerUserId: "owner_2" })
    db.insert(machineSchema.communityMachine).values({
      id: "mach_2", userId: "owner_2", hostname: "linux", displayName: "Linux", status: "online", createdAt: NOW_ISO, updatedAt: NOW_ISO,
    }).run()
    db.insert(machineSchema.communityBotBinding).values({
      userId: "bot_2", machineId: "mach_2", runtime: "codex", isActive: true, createdAt: NOW_ISO,
    }).run()
    db.insert(communitySchema.communityServerMember).values([
      { serverId: "srv_1", userId: "owner_2", role: "member", joinedAt: NOW_ISO },
      { serverId: "srv_1", userId: "bot_2", role: "member", joinedAt: NOW_ISO },
    ]).run()

    const baseMs = 1_700_002_000_000
    const sched1 = await createSchedule({ title: "Owner1 Standup", recurrence: { freq: "daily", interval: 1 }, startAtMs: baseMs })
    const sched1b = await createSchedule({ title: "Owner1 Extra", recurrence: { freq: "weekly", interval: 1 }, startAtMs: baseMs + 1_000 })
    const sched2 = await createSchedule({
      ownerUserId: "owner_2",
      createdByUserId: "bot_2",
      title: "Owner2 Sync",
      recurrence: { freq: "weekly", interval: 1 },
      startAtMs: baseMs,
    })
    const claimed = await communitySchedule.claimDueEventOccurrences(db, [sched1, sched2], baseMs + 5_000)

    const wh1 = await createWebhook({ name: "LinearProd", provider: "linear", tokenHash: "tok_mo_1" })
    const wh1b = await createWebhook({ name: "SlackAux", provider: "generic", tokenHash: "tok_mo_1b" })
    const wh2 = await createWebhook({
      ownerUserId: "owner_2",
      botUserId: "bot_2",
      name: "GitHubProd",
      provider: "github",
      tokenHash: "tok_mo_2",
    })
    const d1 = await createDelivery(wh1.id, {
      externalDeliveryId: "mo_1",
      eventType: "Issue.create",
      summary: "s1",
      promptText: "p1",
      nowMs: baseMs,
    })
    const d2 = await createDelivery(wh2.id, {
      ownerUserId: "owner_2",
      botUserId: "bot_2",
      externalDeliveryId: "mo_2",
      eventType: "push",
      summary: "s2",
      promptText: "p2",
      nowMs: baseMs,
    })

    const schedForOwnersSpy = vi.spyOn(communitySchedule, "getScheduleEventsForOwners")
    const whForOwnersSpy = vi.spyOn(communityBotWebhook, "getBotWebhooksForOwners")
    const dispatchedCmds: Array<{ agentId: string; prompt: string }> = []
    const broadcasts: BotAuditWakeBroadcastEvent[] = []
    try {
      const res = await dispatchBotPrivateInboxEventsBatch(
        db,
        async () => ({ sent: 1 }),
        [claimed[0]!.inboxEvent!, claimed[1]!.inboxEvent!, d1.delivery, d2.delivery],
        {
          pushAgentEventsBatch: async (_m, cmds) => {
            for (const c of cmds) dispatchedCmds.push({ agentId: c.agentId, prompt: c.prompt })
            return { sent: cmds.length }
          },
          broadcastBotAuditEventsBatch: async (evs) => { broadcasts.push(...evs) },
        },
      )
      expect(res.dispatched).toBe(4)
      expect(schedForOwnersSpy).toHaveBeenCalledTimes(1)
      expect(whForOwnersSpy).toHaveBeenCalledTimes(1)

      // Positive hydration assertions: hydrated schedule titles/recurrence & webhook names/providers appear in outputs
      expect(dispatchedCmds.find((c) => c.agentId === "bot_1" && c.prompt.includes("Owner1 Standup"))?.prompt).toContain("daily")
      expect(dispatchedCmds.find((c) => c.agentId === "bot_2" && c.prompt.includes("Owner2 Sync"))?.prompt).toContain("weekly")
      expect(broadcasts).toEqual(expect.arrayContaining([
        expect.objectContaining({
          botId: "bot_1",
          payload: expect.objectContaining({ reason: "webhook", triggerName: "LinearProd", provider: "linear" }),
        }),
        expect.objectContaining({
          botId: "bot_2",
          payload: expect.objectContaining({ reason: "webhook", triggerName: "GitHubProd", provider: "github" }),
        }),
      ]))

      // Direct positive multi-ID batching & db.batch wave count (1 native batch wave of 2 statements per helper)
      const waveSizes: number[] = []
      await withBatchSpy(
        (stmts) => {
          waveSizes.push(stmts.length)
          return Promise.all(stmts)
        },
        async () => {
          const multiSched = await communitySchedule.getScheduleEventsForOwners(
            db,
            new Map([["owner_1", [sched1.id, sched1b.id]], ["owner_2", [sched2.id]]]),
          )
          expect([...multiSched.keys()].sort()).toEqual([`owner_1\0${sched1.id}`, `owner_1\0${sched1b.id}`, `owner_2\0${sched2.id}`].sort())
          expect(multiSched.get(`owner_1\0${sched1.id}`)?.recurrence).toEqual({ freq: "daily", interval: 1 })
          expect(multiSched.get(`owner_2\0${sched2.id}`)?.title).toBe("Owner2 Sync")

          const multiWh = await communityBotWebhook.getBotWebhooksForOwners(
            db,
            new Map([["owner_1", [wh1.id, wh1b.id]], ["owner_2", [wh2.id]]]),
          )
          expect([...multiWh.keys()].sort()).toEqual([
            `owner_1\0bot_1\0${wh1.id}`,
            `owner_1\0bot_1\0${wh1b.id}`,
            `owner_2\0bot_2\0${wh2.id}`,
          ].sort())
          expect(multiWh.get(`owner_1\0bot_1\0${wh1.id}`)?.name).toBe("LinearProd")
          expect(multiWh.get(`owner_2\0bot_2\0${wh2.id}`)?.provider).toBe("github")
          expect(waveSizes).toEqual([2, 2])
        },
      )

      // Cross-owner isolation: owner_1 requesting owner_2's IDs returns empty
      const isolatedSched = await communitySchedule.getScheduleEventsForOwners(
        db,
        new Map([["owner_1", [sched2.id]], ["owner_2", [sched1.id]]]),
      )
      expect(isolatedSched.size).toBe(0)
      const isolatedWh = await communityBotWebhook.getBotWebhooksForOwners(
        db,
        new Map([["owner_1", [wh2.id]], ["owner_2", [wh1.id]]]),
      )
      expect(isolatedWh.size).toBe(0)

      // Error-fallback resilience: throwing webhook lookup falls back gracefully for both 1-owner and multi-owner batches
      const d1Err = await createDelivery(wh1.id, {
        externalDeliveryId: "mo_err_1",
        eventType: "e",
        summary: "s",
        promptText: "p",
        nowMs: baseMs + 2_000,
      })
      const d2Err = await createDelivery(wh2.id, {
        ownerUserId: "owner_2",
        botUserId: "bot_2",
        externalDeliveryId: "mo_err_2",
        eventType: "e",
        summary: "s",
        promptText: "p",
        nowMs: baseMs + 2_000,
      })
      const dSingleErr = await createDelivery(wh1.id, {
        externalDeliveryId: "mo_err_s",
        eventType: "e",
        summary: "s",
        promptText: "p",
        nowMs: baseMs + 3_000,
      })
      whForOwnersSpy.mockRejectedValueOnce(new Error("transient multi-owner D1 error"))
      const multiFallback = await dispatchBotPrivateInboxEventsBatch(
        db,
        async () => ({ sent: 1 }),
        [d1Err.delivery, d2Err.delivery],
        { pushAgentEventsBatch: async () => ({ sent: 1 }) },
      )
      expect(multiFallback.dispatched).toBe(2)

      const whSingleSpy = vi.spyOn(communityBotWebhook, "getBotWebhooksByIds")
        .mockRejectedValueOnce(new Error("transient single-owner D1 error"))
      try {
        const singleFallback = await dispatchBotPrivateInboxEventsBatch(
          db,
          async () => ({ sent: 1 }),
          [dSingleErr.delivery],
          { pushAgentEventsBatch: async () => ({ sent: 1 }) },
        )
        expect(singleFallback.dispatched).toBe(1)
      } finally {
        whSingleSpy.mockRestore()
      }
    } finally {
      schedForOwnersSpy.mockRestore()
      whForOwnersSpy.mockRestore()
    }
  })

  it("fails closed when a schedule targets a channel row with an unknown channel.type", async () => {
    seedChannelWithMessage({
      id: "ch_retired_sched", name: "retired-channel", type: "retired_surface",
      members: ["owner_1", "bot_1"], msgId: "msg_retired_sched", seq: 1, content: "retired channel reminder",
    })

    const scheduleEvent = await createSchedule({
      title: "Retired channel job",
      sourceMessageId: "msg_retired_sched",
      sourceChannelId: "ch_retired_sched",
      startAtMs: 1_700_000_300_000,
    })
    const claimed = await communitySchedule.claimDueEventOccurrence(db, scheduleEvent, 1_700_000_305_000)
    expect(claimed).not.toBeNull()
    const [pending] = await communityBotPrivateInbox.listPendingPrivateInboxEventsForBot(db, "bot_1", 10)
    expect(pending).toBeDefined()

    const pushes: unknown[] = []
    const result = await dispatchBotPrivateInboxEvent(
      db,
      async (_machineId, payload) => {
        pushes.push(payload)
        return { sent: 1 }
      },
      pending!,
      { notifyScheduleChange: async () => {} },
    )

    expect(result.outcome).toBe("blocked_access")
    expect(pushes).toHaveLength(0)
    expect(await listActivity()).toEqual([])
  })

  it("batches multi-bot multi-machine schedules (text, dm, group_dm), webhooks, and IM in one surface batch wave and one push per machine", async () => {
    seedSecondBot({ machineId: "mach_2" })
    seedDmChannel("ch_dm_baseline", "bot_1", "msg_dm_baseline", 3)
    seedChannelWithMessage({
      id: "ch_gdm_baseline", name: "Ops Group", type: "group_dm",
      members: ["owner_1", "bot_2"], msgId: "msg_gdm_baseline", seq: 5, content: "group check",
    })

    const baseMs = 1_700_000_400_000
    const sText = await createSchedule({ title: "Text check", startAtMs: baseMs })
    const sDm = await createSchedule({
      title: "DM check", sourceMessageId: "msg_dm_baseline", sourceChannelId: "ch_dm_baseline", startAtMs: baseMs + 1_000,
    })
    const sGroupDm = await createSchedule({
      createdByUserId: "bot_2",
      title: "Group DM check",
      sourceMessageId: "msg_gdm_baseline",
      sourceChannelId: "ch_gdm_baseline",
      startAtMs: baseMs + 2_000,
    })
    await communitySchedule.claimDueEventOccurrences(db, [sText, sDm, sGroupDm], baseMs + 5_000)

    const wh = await createWebhook({ name: "DeployHook", provider: "github", tokenHash: "tok_base_wh" })
    const im = await createWebhook({
      botUserId: "bot_2",
      name: "TelegramOps",
      provider: "telegram",
      category: "im",
      tokenHash: "tok_base_im",
    })
    await createDelivery(wh.id, {
      externalDeliveryId: "base_wh_1",
      eventType: "push",
      summary: "Deploy ready",
      promptText: "webhook-deploy",
      nowMs: baseMs + 6_000,
    })
    await createDelivery(im.id, {
      botUserId: "bot_2",
      externalDeliveryId: "base_im_1",
      eventType: "im.message",
      summary: "Inbound ping",
      promptText: "im-ping",
      nowMs: baseMs + 7_000,
    })

    const surfaceBatchWaves: number[] = []
    const pushedByMachine: Array<{ machineId: string; count: number }> = []
    await withBatchSpy(
      (stmts) => {
        if (stmts.length > 0 && stmts.every((s) => s.toSQL?.().sql.includes('"community_channel"'))) {
          surfaceBatchWaves.push(stmts.length)
        }
        return Promise.all(stmts)
      },
      async () => {
        const res = await resyncBotPrivateInboxForBots(
          db,
          async () => {
            throw new Error("expected batched push per machine")
          },
          "owner_1",
          ["bot_1", "bot_2"],
          {
            pushAgentEventsBatch: async (machineId, commands) => {
              pushedByMachine.push({ machineId, count: commands.length })
              return { sent: commands.length }
            },
          },
        )

        expect(res.attempted).toBe(5)
        expect(res.dispatched).toBe(5)
        expect(res.blocked).toBe(0)
        expect(surfaceBatchWaves).toEqual([3])
        expect(pushedByMachine.sort((a, b) => a.machineId.localeCompare(b.machineId))).toEqual([
          { machineId: "mach_1", count: 3 },
          { machineId: "mach_2", count: 2 },
        ])
      },
    )
  })

  it(
    "blocks schedule wakes on read-only, archived, unfriended DM, and muted surfaces without breaking webhooks",
    async () => {
      const setBotMode = (mode: "read_only" | "read_write") =>
        sqlite
          .prepare(
            "UPDATE community_server_member SET bot_access_mode = ?"
            + " WHERE server_id = 'srv_1' AND user_id = 'bot_1'",
          )
          .run(mode)
      sqlite.prepare("UPDATE community_server_member SET hide_my_bots = 0 WHERE server_id = 'srv_1'").run()
      seedUser("stranger_1", "Stranger", "3001", "stranger@test.local")
      seedUser("friend_1", "Friend", "3002", "friend@test.local")
      seedChannelWithMessage({
        id: "ch_ro_def", serverId: "srv_1", name: "ro-def", type: "text",
        msgId: "msg_ro_def", seq: 1, content: "ro def",
      })
      sqlite.prepare("UPDATE community_channel SET bot_default_permission = 'read' WHERE id = 'ch_ro_def'").run()
      seedChannelWithMessage({
        id: "ch_perm_read", serverId: "srv_1", name: "perm-read", type: "text",
        msgId: "msg_perm_read", seq: 1, content: "perm read",
      })
      sqlite
        .prepare(
          "INSERT INTO community_channel_member (id, channel_id, user_id, relation, added_at)"
          + " VALUES ('cm_pr_1', 'ch_perm_read', 'bot_1', 'perm_read', ?)",
        )
        .run(NOW_ISO)
      seedChannelWithMessage({
        id: "ch_admins", serverId: "srv_1", name: "admins", type: "text",
        msgId: "msg_admins", seq: 1, content: "admins",
      })
      sqlite.prepare("UPDATE community_channel SET posting_policy = 'admins_only' WHERE id = 'ch_admins'").run()
      seedChannelWithMessage({
        id: "ch_archived", serverId: "srv_1", name: "archived", type: "text",
        msgId: "msg_archived", seq: 1, content: "arch",
      })
      sqlite.prepare("UPDATE community_channel SET archived = 1 WHERE id = 'ch_archived'").run()
      seedChannelWithMessage({
        id: "ch_arch_parent", serverId: "srv_1", name: "arch-parent", type: "text",
        msgId: "msg_arch_parent", seq: 1, content: "arch parent",
      })
      sqlite.prepare("UPDATE community_channel SET archived = 1 WHERE id = 'ch_arch_parent'").run()
      seedChannelWithMessage({
        id: "th_arch_parent", serverId: "srv_1", name: "child", type: "thread",
        parentChannelId: "ch_arch_parent", parentMessageId: "msg_arch_parent",
        msgId: "msg_th_arch_parent", seq: 1, content: "child",
      })
      seedChannelWithMessage({
        id: "ch_def_none", serverId: "srv_1", name: "def-none", type: "text",
        msgId: "msg_def_none", seq: 1, content: "def none",
      })
      sqlite
        .prepare("UPDATE community_channel SET default_notification_level = 'nothing' WHERE id = 'ch_def_none'")
        .run()
      seedChannelWithMessage({
        id: "th_def_none", serverId: "srv_1", name: "child-none", type: "thread",
        parentChannelId: "ch_def_none", parentMessageId: "msg_def_none",
        msgId: "msg_th_def_none", seq: 1, content: "child under default nothing",
      })
      seedChannelWithMessage({
        id: "ch_dm_unfriended", type: "dm", members: ["bot_1", "stranger_1"],
        msgId: "msg_dm_unfriended", seq: 1, content: "stranger dm",
      })
      seedChannelWithMessage({
        id: "ch_dm_friend", type: "dm", members: ["bot_1", "friend_1"],
        msgId: "msg_dm_friend", seq: 1, content: "friend dm",
      })
      sqlite
        .prepare(
          "INSERT INTO community_friendship (id, requester_id, addressee_id, status, created_at, updated_at)"
          + " VALUES ('fr_ok_1', 'friend_1', 'bot_1', 'accepted', ?, ?)",
        )
        .run(NOW_ISO, NOW_ISO)

      const fireOnce = async (sourceChannelId: string, sourceMessageId: string, startAtMs: number) => {
        const ev = await createSchedule({
          title: `Check ${sourceChannelId}`,
          sourceChannelId,
          sourceMessageId,
          startAtMs,
        })
        const run = await communitySchedule.claimDueEventOccurrence(db, ev, startAtMs + 1_000)
        const pending = await communityBotPrivateInbox.listPendingPrivateInboxEventsForBot(db, "bot_1", 50)
        const inboxEv = pending.find((p) => p.sourceRefId === run!.id)!
        const pushed: unknown[] = []
        const res = await dispatchBotPrivateInboxEvent(db, async (_m, cmd) => {
          pushed.push(cmd)
          return { sent: 1 }
        }, inboxEv)
        return { res, pushed }
      }

      const baseMs = 1_700_000_500_000
      // Blocked: channel_read_only, perm_read, admins_only, archived, archived parent, default=nothing, unfriended DM
      const blockedCases: Array<[string, string]> = [
        ["ch_ro_def", "msg_ro_def"],
        ["ch_perm_read", "msg_perm_read"],
        ["ch_admins", "msg_admins"],
        ["ch_archived", "msg_archived"],
        ["th_arch_parent", "msg_th_arch_parent"],
        ["ch_def_none", "msg_def_none"],
        ["th_def_none", "msg_th_def_none"],
        ["ch_dm_unfriended", "msg_dm_unfriended"],
      ]
      for (let i = 0; i < blockedCases.length; i++) {
        const [chId, msgId] = blockedCases[i]!
        const { res, pushed } = await fireOnce(chId, msgId, baseMs + i * 1_000)
        expect(res.outcome, `expected blocked_access for ${chId}`).toBe("blocked_access")
        expect(pushed).toHaveLength(0)
      }

      // Positive control: accepted friend DM dispatches normally
      const friendRes = await fireOnce("ch_dm_friend", "msg_dm_friend", baseMs + 20_000)
      expect(friendRes.res.outcome).toBe("dispatched")
      expect(friendRes.pushed).toHaveLength(1)

      // server_read_only blocks schedule on writable ch_1, while non-schedule webhook STILL dispatches
      setBotMode("read_only")
      const roSched = await fireOnce("ch_1", "msg_1", baseMs + 30_000)
      expect(roSched.res.outcome).toBe("blocked_access")
      expect(roSched.pushed).toHaveLength(0)
      const wh = await createWebhook({ name: "RoHook", provider: "github", tokenHash: "tok_ro_wh" })
      const whDel = await createDelivery(wh.id, {
        externalDeliveryId: "ro_wh_1",
        eventType: "push",
        summary: "Hook under read_only",
        promptText: "hook-ok",
        nowMs: baseMs + 31_000,
      })
      const whRes = await dispatchBotPrivateInboxEvent(db, async () => ({ sent: 1 }), whDel.delivery)
      expect(whRes.outcome).toBe("dispatched")

      // Restore read_write, mute server ('nothing') -> blocked; channel 'mentions' overrides -> dispatched
      setBotMode("read_write")
      sqlite
        .prepare(
          "INSERT INTO community_notification_setting (id, user_id, server_id, channel_id, level)"
          + " VALUES ('ns_sched_srv', 'bot_1', 'srv_1', NULL, 'nothing')",
        )
        .run()
      const mutedSched = await fireOnce("ch_1", "msg_1", baseMs + 40_000)
      expect(mutedSched.res.outcome).toBe("blocked_access")
      expect(mutedSched.pushed).toHaveLength(0)
      sqlite
        .prepare(
          "INSERT INTO community_notification_setting (id, user_id, server_id, channel_id, level)"
          + " VALUES ('ns_sched_ch', 'bot_1', NULL, 'ch_1', 'mentions')",
        )
        .run()
      const unmutedSched = await fireOnce("ch_1", "msg_1", baseMs + 50_000)
      expect(unmutedSched.res.outcome).toBe("dispatched")
      expect(unmutedSched.pushed).toHaveLength(1)
    },
  )

  it(
    "re-verifies queued interactive page private-inbox events against read_only, muted, and archived",
    async () => {
      const setBotMode = (mode: "read_only" | "read_write") =>
        sqlite
          .prepare(
            "UPDATE community_server_member SET bot_access_mode = ?"
            + " WHERE server_id = 'srv_1' AND user_id = 'bot_1'",
          )
          .run(mode)
      seedUser("reader_1", "Reader", "3010", "reader@test.local")
      sqlite.prepare("UPDATE community_server_member SET hide_my_bots = 0 WHERE server_id = 'srv_1'").run()
      db.insert(communitySchema.communityServerMember).values({
        serverId: "srv_1", userId: "reader_1", role: "member", joinedAt: NOW_ISO,
      }).run()
      const att = await communityAttachment.createAttachment(db, {
        uploaderId: "bot_1",
        r2Key: "attachments/p-reverify.tar.gz",
        filename: "p.tar.gz",
        contentType: "application/gzip",
        size: 64,
      })
      await communityPage.createPage(db, {
        id: "pg_reverify", artifactId: "art_rv", archiveAttachmentId: att.id,
        ownerUserId: "owner_1", botId: "bot_1", type: "page", title: "Guard Page", createdAt: NOW_ISO,
      })
      await communityPage.pageBindingStatement(db, { id: "pg_reverify", messageId: "msg_1", authorId: "owner_1" })

      const enqueuePageEv = async (dedupeKey: string) =>
        (await communityBotPrivateInbox.enqueuePrivateInboxEvent(db, {
          ownerUserId: "owner_1",
          botUserId: "bot_1",
          sourceKind: "page",
          sourceId: "pg_reverify",
          sourceRefId: "msg_1",
          dedupeKey,
          senderId: "reader_1",
          senderLabel: "@Reader#3010",
          chatLabel: "Guard Page",
          eventType: "page.send",
          summary: "ping",
          promptText: "wake",
          status: "pending",
        })).event

      // Positive control: active writable channel dispatches the queued page event
      const okEv = await enqueuePageEv("pg-ok-1")
      expect((await dispatchBotPrivateInboxEvent(db, async () => ({ sent: 1 }), okEv)).outcome).toBe("dispatched")

      // server_read_only blocks queued page event
      setBotMode("read_only")
      const roEv = await enqueuePageEv("pg-ro-1")
      expect((await dispatchBotPrivateInboxEvent(db, async () => ({ sent: 1 }), roEv)).outcome).toBe("blocked_access")
      setBotMode("read_write")

      // level='nothing' blocks queued page event
      sqlite
        .prepare(
          "INSERT INTO community_notification_setting (id, user_id, server_id, channel_id, level)"
          + " VALUES ('ns_pg_1', 'bot_1', NULL, 'ch_1', 'nothing')",
        )
        .run()
      const mutedEv = await enqueuePageEv("pg-muted-1")
      const mutedRes = await dispatchBotPrivateInboxEvent(db, async () => ({ sent: 1 }), mutedEv)
      expect(mutedRes.outcome).toBe("blocked_access")
      sqlite.prepare("DELETE FROM community_notification_setting WHERE id = 'ns_pg_1'").run()

      // archived channel blocks queued page event
      sqlite.prepare("UPDATE community_channel SET archived = 1 WHERE id = 'ch_1'").run()
      const archEv = await enqueuePageEv("pg-arch-1")
      expect((await dispatchBotPrivateInboxEvent(db, async () => ({ sent: 1 }), archEv)).outcome).toBe("blocked_access")
    },
  )
})
