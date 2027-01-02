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
  const pushOk = async () => ({ sent: 1 })
  const pushOffline = async () => ({ sent: 0 })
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

  const seedBotInfra = (
    userId: string,
    machineId: string,
    opts: {
      machineOwnerId?: string
      hostname?: string
      displayName?: string
      inServer?: boolean
    } = {},
  ) => {
    if (opts.hostname) {
      db.insert(machineSchema.communityMachine).values({
        id: machineId,
        userId: opts.machineOwnerId ?? "owner_1",
        hostname: opts.hostname,
        displayName: opts.displayName ?? opts.hostname,
        status: "online",
        createdAt: NOW_ISO,
        updatedAt: NOW_ISO,
      }).run()
    }
    db.insert(machineSchema.communityBotBinding).values({
      userId,
      machineId,
      runtime: "codex",
      isActive: true,
      createdAt: NOW_ISO,
    }).run()
    if (opts.inServer !== false) {
      db.insert(communitySchema.communityServerMember).values({
        serverId: "srv_1",
        userId,
        role: "member",
        joinedAt: NOW_ISO,
      }).run()
    }
  }

  const setBotMode = (mode: "read_only" | "read_write") =>
    sqlite
      .prepare(
        "UPDATE community_server_member SET bot_access_mode = ?"
        + " WHERE server_id = 'srv_1' AND user_id = 'bot_1'",
      )
      .run(mode)

  const setNotifSetting = (id: string, serverId: string | null, channelId: string | null, level: string) =>
    sqlite
      .prepare(
        "INSERT INTO community_notification_setting (id, user_id, server_id, channel_id, level)"
        + " VALUES (?, 'bot_1', ?, ?, ?)",
      )
      .run(id, serverId, channelId, level)

  const getInboxStatus = (id: string) =>
    sqlite
      .prepare("SELECT status, last_error FROM community_bot_private_inbox WHERE id = ?")
      .get(id) as { status: string; last_error: string | null }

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
    archived?: number
    members?: string[]
    blockedPeer?: string
    channelUpdates?: Record<string, string>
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
      archived: opts.archived ?? 0,
      messageCount: 1,
      creatorId: "owner_1",
      createdAt: NOW_ISO,
    }).run()
    for (const [col, val] of Object.entries(opts.channelUpdates ?? {})) {
      sqlite.prepare(`UPDATE community_channel SET ${col} = ? WHERE id = ?`).run(val, opts.id)
    }
    if (opts.members?.length) {
      db.insert(communitySchema.communityChannelMember).values(
        opts.members.map((userId) => ({
          id: `${opts.id}_${userId}`,
          channelId: opts.id,
          userId,
          relation: "access",
          addedAt: NOW_ISO,
        })),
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

  const seedInteractivePage = async (
    id: string,
    title: string,
    messageId: string,
    authorId: string,
    r2Key = `attachments/${id}.zip`,
  ) => {
    const archive = await communityAttachment.createAttachment(db, {
      uploaderId: "bot_1",
      r2Key,
      filename: r2Key.split("/").pop()!,
      contentType: r2Key.endsWith(".gz") ? "application/gzip" : "application/zip",
      size: 128,
    })
    const page = await communityPage.createPage(db, {
      id,
      artifactId: `art_${id}`,
      archiveAttachmentId: archive.id,
      ownerUserId: "owner_1",
      botId: "bot_1",
      type: "page",
      title,
      createdAt: NOW_ISO,
    })
    await communityPage.pageBindingStatement(db, { id: page.id, messageId, authorId })
    return page
  }

  const createBroadcastCapture = () => {
    const broadcasts: BotAuditWakeBroadcastEvent[] = []
    return {
      broadcasts,
      broadcastBotAuditEvent: async (ev: BotAuditWakeBroadcastEvent) => {
        broadcasts.push(ev)
      },
    }
  }

  const expectSingleWakeAudit = async (
    launchId: string,
    expectedPayload: Record<string, unknown>,
    broadcasts: BotAuditWakeBroadcastEvent[],
  ) => {
    const rows = await listActivity()
    expect(rows).toHaveLength(1)
    expect(rows?.[0]?.kind).toBe("wake_trigger")
    expect(rows?.[0]?.launchId).toBe(launchId)
    const parsedPayload = AuditLogWakeTriggerPayloadSchema.parse(JSON.parse(rows![0]!.payload))
    expect(parsedPayload).toEqual(expectedPayload)
    expect(broadcasts).toEqual([{
      botId: "bot_1",
      ownerUserId: "owner_1",
      id: rows![0]!.id,
      kind: "wake_trigger",
      payload: parsedPayload,
      createdAt: rows![0]!.createdAt,
      launchId,
    }])
  }

  type SpyBatchStmt = PromiseLike<unknown> & { toSQL?: () => { sql: string; params: unknown[] } }
  const withBatchSpy = async <T>(
    onBatch: (
      stmts: readonly SpyBatchStmt[],
      origBatch: (stmts: unknown[]) => Promise<unknown[]>,
    ) => Promise<unknown[]>,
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
    db.insert(communitySchema.communityServer).values({
      id: "srv_1",
      name: "Alook",
      discriminator: "5620",
      ownerId: "owner_1",
      createdAt: NOW_ISO,
    }).run()
    db.insert(communitySchema.communityServerMember).values({
      serverId: "srv_1",
      userId: "owner_1",
      role: "owner",
      joinedAt: NOW_ISO,
    }).run()
    seedBotInfra("bot_1", "mach_1", { hostname: "macbook", displayName: "MacBook" })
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
    name: string,
    provider: Parameters<typeof communityBotWebhook.createBotWebhook>[1]["provider"],
    tokenHash: string,
    overrides: Partial<Parameters<typeof communityBotWebhook.createBotWebhook>[1]> = {},
  ) => {
    const created = await communityBotWebhook.createBotWebhook(db, {
      ownerUserId: "owner_1",
      botUserId: "bot_1",
      name,
      provider,
      tokenHash,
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
    externalDeliveryId: string,
    eventType: string,
    summary: string,
    promptText: string,
    overrides: Partial<Parameters<typeof communityBotWebhook.createBotWebhookDelivery>[1]> = {},
  ) =>
    communityBotWebhook.createBotWebhookDelivery(db, {
      ownerUserId: "owner_1",
      botUserId: "bot_1",
      webhookId,
      externalDeliveryId,
      eventType,
      summary,
      promptText,
      status: "pending",
      nowMs: 1_700_000_001_000,
      ...overrides,
    })

  const createSchedule = async (
    title: string,
    overrides: Partial<Parameters<typeof communitySchedule.createScheduleEvent>[1]> = {},
  ) => {
    const created = await communitySchedule.createScheduleEvent(db, {
      ownerUserId: "owner_1",
      createdByUserId: "bot_1",
      title,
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
        "INSERT OR IGNORE INTO user_product_plan (user_id, plan_id, assigned_at, updated_at)"
        + " VALUES ('owner_1', 'house', ?, ?)",
      )
      .run(NOW_ISO, NOW_ISO)
    seedUser("bot_2", "Maia", "6751", "bot2@test.local", { isBot: true, ownerUserId: "owner_1" })
    seedBotInfra("bot_2", machineId, {
      hostname: machineId !== "mach_1" ? "mini" : undefined,
      displayName: "Mac Mini",
      inServer: opts?.inServer,
    })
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
    overrides: Partial<EnqueueInput>
      & Pick<EnqueueInput, "sourceKind" | "sourceId" | "eventType" | "summary" | "promptText">,
  ) =>
    communityBotPrivateInbox.enqueuePrivateInboxEvent(db, {
      ownerUserId: "owner_1",
      botUserId: "bot_1",
      status: "pending",
      nowMs: 1_700_000_601_000,
      ...overrides,
    })

  const enqueuePageEvent = (
    sourceId: string,
    senderId: string,
    senderLabel: string,
    chatLabel: string,
    summary: string,
    promptText: string,
    extra: Partial<EnqueueInput> = {},
  ) =>
    enqueueInbox({
      sourceKind: "page",
      sourceId,
      senderId,
      senderLabel,
      chatLabel,
      eventType: "page.send",
      summary,
      promptText,
      ...extra,
    })

  it("records wake_trigger audit row and broadcasts when a webhook dispatches", async () => {
    const webhook = await createWebhook("GitHub alook", "github", "tok_hash_1")
    const delivery = await createDelivery(
      webhook.id,
      "ext_1",
      "workflow_run.completed",
      "CI failed on PR #1513",
      "[External Webhook Notification]\nCI failed on PR #1513",
    )
    const { broadcasts, broadcastBotAuditEvent } = createBroadcastCapture()
    const result = await dispatchBotPrivateInboxEvent(db, pushOk, delivery.delivery, { broadcastBotAuditEvent })

    expect(result.outcome).toBe("dispatched")
    await expectSingleWakeAudit(
      delivery.delivery.id,
      {
        reason: "webhook",
        triggerId: webhook.id,
        triggerName: "GitHub alook",
        provider: "github",
        eventType: "workflow_run.completed",
        summary: "CI failed on PR #1513",
      },
      broadcasts,
    )
  })

  it("does not write an audit row when machine is offline, and falls back gracefully if trigger was deleted before resync", async () => {
    const webhook = await createWebhook("Linear", "linear", "tok_hash_2")
    const delivery = await createDelivery(
      webhook.id,
      "ext_2",
      "Issue.create",
      "ENG-123 opened",
      "[External Webhook Notification]\nENG-123 opened",
    )
    const { broadcasts, broadcastBotAuditEvent } = createBroadcastCapture()
    const offline = await dispatchBotPrivateInboxEvent(db, pushOffline, delivery.delivery, { broadcastBotAuditEvent })
    expect(offline.outcome).toBe("pending")
    expect(broadcasts).toHaveLength(0)
    expect(await listActivity()).toEqual([])

    // Simulate deleted webhook row while private inbox entry still exists.
    sqlite.prepare("DELETE FROM community_bot_webhook WHERE id = ?").run(webhook.id)
    const resync = await resyncBotPrivateInboxForBots(db, pushOk, "owner_1", ["bot_1"], { broadcastBotAuditEvent })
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
      const webhook = await createWebhook("Stripe", "stripe", "tok_hash_3")
      const delivery = await createDelivery(
        webhook.id,
        "ext_3",
        "invoice.paid",
        "Invoice paid",
        "[External Webhook Notification]\nInvoice paid",
      )
      const result = await dispatchBotPrivateInboxEvent(db, pushOk, delivery.delivery, {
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
    const event = await createSchedule("Daily triage", { description: "Check open issues" })
    const claimed = await communitySchedule.claimDueEventOccurrence(db, event, 1_700_000_005_000)
    expect(claimed?.status).toBe("pending")
    if (!claimed) return

    const pending = await communityBotPrivateInbox.listPendingPrivateInboxEventsForBot(db, "bot_1", 10)
    expect(pending).toHaveLength(1)

    const { broadcasts, broadcastBotAuditEvent } = createBroadcastCapture()
    const result = await dispatchBotPrivateInboxEvent(db, pushOk, pending[0]!, { broadcastBotAuditEvent })

    expect(result.outcome).toBe("dispatched")
    await expectSingleWakeAudit(
      `schrun_${claimed.id}`,
      {
        reason: "schedule",
        scheduleId: event.id,
        runId: claimed.id,
        title: "Daily triage",
        channel: "/Alook#5620/general",
        seq: 42,
      },
      broadcasts,
    )
  })

  it("records wake_trigger audit row with reason=im when an IM trigger dispatches", async () => {
    const webhook = await createWebhook("My Telegram", "telegram", "tg_tok_hash_1", {
      signingSecretEnc: "v1:aa:bb",
      outboundCredsEnc: "v1:cc:dd",
    })
    const delivery = await createDelivery(
      webhook.id,
      "tg-update-1",
      "im.message",
      "Check PR #1514",
      '{"kind":"im","platform":"telegram","ref":"ext_tg_1","text":"Check PR #1514"}',
      {
        direction: "inbound",
        senderId: "123456",
        senderLabel: "Alice",
        chatLabel: "Release Ops",
      },
    )

    const { broadcasts, broadcastBotAuditEvent } = createBroadcastCapture()
    const result = await dispatchBotPrivateInboxEvent(db, pushOk, delivery.delivery, { broadcastBotAuditEvent })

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
    const webhook = await createWebhook("Linear", "linear", "tok_hash_fifo")
    for (let i = 1; i <= 3; i++) {
      await createDelivery(webhook.id, `ext_fifo_${i}`, "Issue.create", `Issue ${i}`, `prompt-${i}`, {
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
    const dmEventObj = await createSchedule("DM reminder", {
      description: "ping owner",
      sourceMessageId: "msg_dm_sched",
      sourceChannelId: "ch_dm_sched",
    })
    const dmRun = await communitySchedule.claimDueEventOccurrence(db, dmEventObj, 1_700_000_005_000)
    expect(dmRun).not.toBeNull()
    const [dmEvent] = await communityBotPrivateInbox.listPendingPrivateInboxEventsForBot(db, "bot_1", 10)
    expect(dmEvent).toBeDefined()

    const retryRes = await dispatchBotPrivateInboxEvent(db, pushOffline, dmEvent!, {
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
    const blockedRes = await dispatchBotPrivateInboxEvent(db, pushOk, dmEvent!, {
      notifyScheduleChange: async () => {},
    })
    expect(blockedRes.outcome).toBe("blocked_access")

    // 3. resyncBotPrivateInboxForBots backfills a pending schedule run whose private inbox row is missing
    const sched2Event = await createSchedule("Backfill check", {
      description: "test backfill",
      startAtMs: 1_700_000_010_000,
    })
    const run2 = await communitySchedule.claimDueEventOccurrence(db, sched2Event, 1_700_000_015_000)
    expect(run2).not.toBeNull()
    // Remove the inbox row for run2 so resync exercises backfillSchedulePrivateInboxEventsBatch
    sqlite.prepare("DELETE FROM community_bot_private_inbox WHERE source_ref_id = ?").run(run2!.id)

    const resynced = await resyncBotPrivateInboxForBots(db, pushOk, "owner_1", ["bot_1"])
    expect(resynced.dispatched).toBe(1)
    expect(resynced.dispatchedBotIds).toEqual(["bot_1"])
  })

  it("never duplicates push or clobbers dispatched inbox row when resync dispatches first, and skips deleted/acked runs", async () => {
    const baseMs = 1_700_000_020_000
    const s1Event = await createSchedule("Race with resync", { startAtMs: baseMs })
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
    const s2Event = await createSchedule("Acked before dispatch", { startAtMs: baseMs + 60_000 })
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
    const s3Event = await createSchedule("Concurrent markRunOutcome race", { startAtMs: baseMs + 120_000 })
    const [c3] = await communitySchedule.claimDueEventOccurrences(db, [s3Event], baseMs + 120_000)
    expect(c3?.inboxEvent).not.toBeNull()

    await dispatchBotPrivateInboxEvent(
      db,
      async () => {
        // Simulate concurrent /resync-bots winning dispatch before this push returns { sent: 0 }
        await resyncBotPrivateInboxForBots(db, pushOk, "owner_1", ["bot_1"])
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
    const sText = await createSchedule("Text job", { startAtMs: baseMs })
    const sDm = await createSchedule("DM job", {
      sourceMessageId: "msg_dm_batch",
      sourceChannelId: "ch_dm_batch",
      startAtMs: baseMs + 1_000,
    })
    const sBot2 = await createSchedule("Bot2 job", {
      createdByUserId: "bot_2",
      startAtMs: baseMs + 2_000,
    })
    const sBlockedDm = await createSchedule("Blocked DM job", {
      createdByUserId: "bot_2",
      sourceMessageId: "msg_dm_blocked",
      sourceChannelId: "ch_dm_blocked",
      startAtMs: baseMs + 2_500,
    })
    const sAcked = await createSchedule("Already acked job", {
      createdByUserId: "bot_2",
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

    const wh1 = await createWebhook("GH", "github", "tok_b_1")
    const wh2 = await createWebhook("TG", "telegram", "tok_b_2", {
      botUserId: "bot_2",
      category: "im",
    })
    await createDelivery(wh1.id, "ext_b_1", "push", "Push 1", "p-wh-1", { nowMs: baseMs + 10_000 })
    await createDelivery(wh2.id, "ext_b_2", "im.message", "TG 1", "p-im-2", {
      botUserId: "bot_2",
      nowMs: baseMs + 11_000,
    })

    const pushedBatches: Array<{ machineId: string; launchIds: string[] }> = []
    const auditBatches: BotAuditWakeBroadcastEvent[][] = []
    const scheduleBatches: Array<
      Array<{ ownerUserId: string; eventId: string; reason: "run_updated" | "updated" }>
    > = []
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
    const whOffline = await createWebhook("Off", "generic", "tok_b_off")
    await createDelivery(whOffline.id, "ext_off_1", "ping", "Off 1", "off-1", { nowMs: baseMs + 20_000 })
    await createDelivery(whOffline.id, "ext_off_2", "ping", "Off 2", "off-2", { nowMs: baseMs + 21_000 })
    const offRes = await resyncBotPrivateInboxForBots(db, pushOffline, "owner_1", ["bot_1"], {
      pushAgentEventsBatch: pushOffline,
    })
    expect(offRes).toEqual({ attempted: 2, dispatched: 0, blocked: 0, dispatchedBotIds: [] })
  })

  it("uses single-item pushAgentEvent (not pushAgentEventsBatch) when dispatching 1 event", async () => {
    const baseMs = 1_700_000_300_000
    const sched = await createSchedule("Single fast path", { startAtMs: baseMs })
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
    const webhook = await createWebhook("Roll", "github", "tok_roll")
    const deliveries = []
    for (let i = 1; i <= 3; i++) {
      const created = await createDelivery(webhook.id, `ext_roll_${i}`, "push", `Item ${i}`, `roll-${i}`, {
        nowMs: 1_700_000_399_000 + i * 1_000,
      })
      deliveries.push(created.delivery)
    }

    let batchCalls = 0
    const singleLaunchIds: string[] = []
    const res = await dispatchBotPrivateInboxEventsBatch(
      db,
      async (_machineId, cmd) => {
        singleLaunchIds.push(cmd.launchId)
        // First delivery succeeds, then daemon disconnects for remaining commands
        return { sent: singleLaunchIds.length === 1 ? 1 : 0 }
      },
      deliveries,
      {
        pushAgentEventsBatch: async () => {
          batchCalls += 1
          return { sent: 0, unsupported: true }
        },
      },
    )

    expect(batchCalls).toBe(1)
    expect(singleLaunchIds).toEqual(deliveries.map((d) => d.id))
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
    expect(byId.get(deliveries[0]!.id)?.status).toBe("dispatched")
    expect(byId.get(deliveries[1]!.id)?.status).toBe("pending")
    expect(byId.get(deliveries[1]!.id)?.lastError).toBe("machine_offline")
    expect(byId.get(deliveries[2]!.id)?.status).toBe("pending")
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
    const sThread1 = await createSchedule("Thread job 1", {
      sourceMessageId: "msg_thread_1", sourceChannelId: "ch_thread_1", startAtMs: baseMs,
    })
    const sThread2 = await createSchedule("Thread job 2", {
      createdByUserId: "bot_2", sourceMessageId: "msg_thread_1", sourceChannelId: "ch_thread_1",
      startAtMs: baseMs + 1_000,
    })
    const sGroup = await createSchedule("Group job", {
      sourceMessageId: "msg_grp_1", sourceChannelId: "grp_1", startAtMs: baseMs + 1_500,
    })
    const sAcked = await createSchedule("Already acked", { startAtMs: baseMs + 2_000 })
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
    db.insert(communitySchema.communityMessage).values({
      id: "msg_page_1", channelId: "ch_1", authorId: "bot_1", seq: 43,
      content: "Shared interactive page", createdAt: NOW_ISO,
    }).run()
    const page = await seedInteractivePage("pg_batch_1", "Interactive batch page", "msg_page_1", "bot_1")

    const ownerPageEv = await enqueuePageEvent(
      page.id, "owner_1", "@gus#1813", "Interactive batch page", "Owner click", "owner-page-prompt",
    )
    const revokedPageEv = await enqueuePageEvent(
      page.id, "reader_1", "@Reader#3333", "Interactive batch page", "Reader click", "reader-page-prompt",
      {
        sourceRefId: "msg_page_1",
        nowMs: 1_700_000_602_000,
      },
    )
    // Revoke reader access by hiding owner's bots in the server before batch dispatch
    sqlite
      .prepare("UPDATE community_server_member SET hide_my_bots = 1 WHERE server_id = 'srv_1' AND user_id = 'owner_1'")
      .run()

    const sRace = await createSchedule("Mid-batch concurrent ack", { startAtMs: 1_700_000_603_000 })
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
    expect(getInboxStatus(revokedPageEv.event.id)).toEqual({ status: "failed", last_error: "page_access_revoked" })
    // Concurrent ack won CAS on community_schedule_run (must stay completed, not overwritten to dispatched)
    const runAfter = await communitySchedule.getScheduleRunById(db, cRace!.run.id)
    expect(runAfter?.status).toBe("completed")
  })

  it("splits multi-machine batches across >64 commands, >512 KiB byte budgets, and >50 D1 status statements", async () => {
    seedSecondBot({ machineId: "mach_2", inServer: false })

    const wh1 = await createWebhook("Many", "github", "tok_many")
    const wh2 = await createWebhook("Large", "generic", "tok_large", { botUserId: "bot_2" })
    const events: communityBotPrivateInbox.StoredBotPrivateInboxEvent[] = []
    for (let i = 0; i < 66; i++) {
      const d = await createDelivery(wh1.id, `ext_many_${i}`, "push", `M${i}`, `p-${i}`, {
        nowMs: 1_700_000_700_000 + i,
      })
      events.push(d.delivery)
    }
    const bigPrompt = "A".repeat(300 * 1024)
    for (let i = 0; i < 2; i++) {
      const d = await createDelivery(wh2.id, `ext_big_${i}`, "blob", `Big ${i}`, bigPrompt, {
        botUserId: "bot_2",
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

    const wh1 = await createWebhook("M1", "github", "tok_iso_1")
    const wh2 = await createWebhook("M2", "github", "tok_iso_2", { botUserId: "bot_2" })
    const d1 = await createDelivery(wh1.id, "ext_iso_1", "push", "M1 ok", "m1-ok", { nowMs: 1_700_000_900_000 })
    const d2a = await createDelivery(wh2.id, "ext_iso_2a", "push", "M2 boom a", "m2-boom-a", {
      botUserId: "bot_2",
      nowMs: 1_700_000_901_000,
    })
    const d2b = await createDelivery(wh2.id, "ext_iso_2b", "push", "M2 boom b", "m2-boom-b", {
      botUserId: "bot_2",
      nowMs: 1_700_000_902_000,
    })
    const blockedSched = await createSchedule("Blocked DM during throw", {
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
    const throwingPageEv = await enqueuePageEvent(
      "pg_throw", "owner_1", "@gus#1813", "Throw page", "Page error", "page-err", { nowMs: 1_700_000_906_000 },
    )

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

      expect(getInboxStatus(d1.delivery.id)).toEqual({ status: "dispatched", last_error: null })
      expect(getInboxStatus(d2a.delivery.id)).toEqual({ status: "pending", last_error: "machine_offline" })
      expect(getInboxStatus(d2b.delivery.id)).toEqual({ status: "pending", last_error: "machine_offline" })
      expect(getInboxStatus(blockedClaimed!.inboxEvent!.id)).toEqual({
        status: "failed", last_error: "source_message_inaccessible",
      })
      expect(getInboxStatus(missingRunEv.event.id)).toEqual({ status: "ignored", last_error: "schedule_run_missing" })
      expect(getInboxStatus(throwingPageEv.event.id)).toEqual({
        status: "pending", last_error: "page_access_check_failed",
      })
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
      scheds.push(await createSchedule(`Pair ${i}`, { startAtMs: baseMs + i * 1_000 }))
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
          pushOk,
          claimed.map((c) => c.inboxEvent!),
          { pushAgentEventsBatch: pushOk },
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
    db.insert(communitySchema.communityServerMember)
      .values({ serverId: "srv_1", userId: "owner_2", role: "member", joinedAt: NOW_ISO })
      .run()
    seedBotInfra("bot_2", "mach_2", { machineOwnerId: "owner_2", hostname: "linux", displayName: "Linux" })

    const baseMs = 1_700_002_000_000
    const sched1 = await createSchedule("Owner1 Standup", {
      recurrence: { freq: "daily", interval: 1 }, startAtMs: baseMs,
    })
    const sched1b = await createSchedule("Owner1 Extra", {
      recurrence: { freq: "weekly", interval: 1 }, startAtMs: baseMs + 1_000,
    })
    const sched2 = await createSchedule("Owner2 Sync", {
      ownerUserId: "owner_2",
      createdByUserId: "bot_2",
      recurrence: { freq: "weekly", interval: 1 },
      startAtMs: baseMs,
    })
    const claimed = await communitySchedule.claimDueEventOccurrences(db, [sched1, sched2], baseMs + 5_000)

    const wh1 = await createWebhook("LinearProd", "linear", "tok_mo_1")
    const wh1b = await createWebhook("SlackAux", "generic", "tok_mo_1b")
    const wh2 = await createWebhook("GitHubProd", "github", "tok_mo_2", {
      ownerUserId: "owner_2",
      botUserId: "bot_2",
    })
    const d1 = await createDelivery(wh1.id, "mo_1", "Issue.create", "s1", "p1", { nowMs: baseMs })
    const d2 = await createDelivery(wh2.id, "mo_2", "push", "s2", "p2", {
      ownerUserId: "owner_2",
      botUserId: "bot_2",
      nowMs: baseMs,
    })

    const schedForOwnersSpy = vi.spyOn(communitySchedule, "getScheduleEventsForOwners")
    const whForOwnersSpy = vi.spyOn(communityBotWebhook, "getBotWebhooksForOwners")
    const dispatchedCmds: Array<{ agentId: string; prompt: string }> = []
    const broadcasts: BotAuditWakeBroadcastEvent[] = []
    try {
      const res = await dispatchBotPrivateInboxEventsBatch(
        db,
        pushOk,
        [claimed[0]!.inboxEvent!, claimed[1]!.inboxEvent!, d1.delivery, d2.delivery],
        {
          pushAgentEventsBatch: async (_m, cmds) => {
            for (const c of cmds) dispatchedCmds.push({ agentId: c.agentId, prompt: c.prompt })
            return { sent: cmds.length }
          },
          broadcastBotAuditEventsBatch: async (evs) => {
            broadcasts.push(...evs)
          },
        },
      )
      expect(res.dispatched).toBe(4)
      expect(schedForOwnersSpy).toHaveBeenCalledTimes(1)
      expect(whForOwnersSpy).toHaveBeenCalledTimes(1)

      // Positive hydration assertions: hydrated schedule titles/recurrence & webhook names/providers appear in outputs
      expect(dispatchedCmds.find((c) => c.agentId === "bot_1" && c.prompt.includes("Owner1 Standup"))?.prompt)
        .toContain("daily")
      expect(dispatchedCmds.find((c) => c.agentId === "bot_2" && c.prompt.includes("Owner2 Sync"))?.prompt)
        .toContain("weekly")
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
          expect([...multiSched.keys()].sort()).toEqual(
            [`owner_1\0${sched1.id}`, `owner_1\0${sched1b.id}`, `owner_2\0${sched2.id}`].sort(),
          )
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
      const d1Err = await createDelivery(wh1.id, "mo_err_1", "e", "s", "p", { nowMs: baseMs + 2_000 })
      const d2Err = await createDelivery(wh2.id, "mo_err_2", "e", "s", "p", {
        ownerUserId: "owner_2",
        botUserId: "bot_2",
        nowMs: baseMs + 2_000,
      })
      const dSingleErr = await createDelivery(wh1.id, "mo_err_s", "e", "s", "p", { nowMs: baseMs + 3_000 })
      whForOwnersSpy.mockRejectedValueOnce(new Error("transient multi-owner D1 error"))
      const multiFallback = await dispatchBotPrivateInboxEventsBatch(
        db,
        pushOk,
        [d1Err.delivery, d2Err.delivery],
        { pushAgentEventsBatch: pushOk },
      )
      expect(multiFallback.dispatched).toBe(2)

      const whSingleSpy = vi.spyOn(communityBotWebhook, "getBotWebhooksByIds")
        .mockRejectedValueOnce(new Error("transient single-owner D1 error"))
      try {
        const singleFallback = await dispatchBotPrivateInboxEventsBatch(
          db,
          pushOk,
          [dSingleErr.delivery],
          { pushAgentEventsBatch: pushOk },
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

    const scheduleEvent = await createSchedule("Retired channel job", {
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
    const sText = await createSchedule("Text check", { startAtMs: baseMs })
    const sDm = await createSchedule("DM check", {
      sourceMessageId: "msg_dm_baseline",
      sourceChannelId: "ch_dm_baseline",
      startAtMs: baseMs + 1_000,
    })
    const sGroupDm = await createSchedule("Group DM check", {
      createdByUserId: "bot_2",
      sourceMessageId: "msg_gdm_baseline",
      sourceChannelId: "ch_gdm_baseline",
      startAtMs: baseMs + 2_000,
    })
    await communitySchedule.claimDueEventOccurrences(db, [sText, sDm, sGroupDm], baseMs + 5_000)

    const wh = await createWebhook("DeployHook", "github", "tok_base_wh")
    const im = await createWebhook("TelegramOps", "telegram", "tok_base_im", {
      botUserId: "bot_2",
      category: "im",
    })
    await createDelivery(wh.id, "base_wh_1", "push", "Deploy ready", "webhook-deploy", { nowMs: baseMs + 6_000 })
    await createDelivery(im.id, "base_im_1", "im.message", "Inbound ping", "im-ping", {
      botUserId: "bot_2",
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
      sqlite.prepare("UPDATE community_server_member SET hide_my_bots = 0 WHERE server_id = 'srv_1'").run()
      seedUser("stranger_1", "Stranger", "3001", "stranger@test.local")
      seedUser("friend_1", "Friend", "3002", "friend@test.local")

      const channelSpecs: Array<{
        id: string
        name: string
        archived?: number
        channelUpdates?: Record<string, string>
      }> = [
        { id: "ch_ro_def", name: "ro-def", channelUpdates: { bot_default_permission: "read" } },
        { id: "ch_perm_read", name: "perm-read" },
        { id: "ch_admins", name: "admins", channelUpdates: { posting_policy: "admins_only" } },
        { id: "ch_archived", name: "archived", archived: 1 },
        { id: "ch_arch_parent", name: "arch-parent", archived: 1 },
        { id: "ch_def_none", name: "def-none", channelUpdates: { default_notification_level: "nothing" } },
      ]
      for (const spec of channelSpecs) {
        seedChannelWithMessage({
          serverId: "srv_1",
          type: "text",
          msgId: `msg_${spec.id.slice(3)}`,
          seq: 1,
          content: spec.name,
          ...spec,
        })
      }
      db.insert(communitySchema.communityChannelMember).values({
        id: "cm_pr_1",
        channelId: "ch_perm_read",
        userId: "bot_1",
        relation: "perm_read",
        addedAt: NOW_ISO,
      }).run()
      seedChannelWithMessage({
        id: "th_arch_parent",
        serverId: "srv_1",
        name: "child",
        type: "thread",
        parentChannelId: "ch_arch_parent",
        parentMessageId: "msg_arch_parent",
        msgId: "msg_th_arch_parent",
        seq: 1,
        content: "child",
      })
      seedChannelWithMessage({
        id: "th_def_none",
        serverId: "srv_1",
        name: "child-none",
        type: "thread",
        parentChannelId: "ch_def_none",
        parentMessageId: "msg_def_none",
        msgId: "msg_th_def_none",
        seq: 1,
        content: "child under default nothing",
      })
      seedChannelWithMessage({
        id: "ch_dm_unfriended",
        type: "dm",
        members: ["bot_1", "stranger_1"],
        msgId: "msg_dm_unfriended",
        seq: 1,
        content: "stranger dm",
      })
      seedChannelWithMessage({
        id: "ch_dm_friend",
        type: "dm",
        members: ["bot_1", "friend_1"],
        msgId: "msg_dm_friend",
        seq: 1,
        content: "friend dm",
      })
      db.insert(communitySchema.communityFriendship).values({
        id: "fr_ok_1",
        requesterId: "friend_1",
        addresseeId: "bot_1",
        status: "accepted",
        createdAt: NOW_ISO,
        updatedAt: NOW_ISO,
      }).run()

      const fireOnce = async (sourceChannelId: string, sourceMessageId: string, startAtMs: number) => {
        const ev = await createSchedule(`Check ${sourceChannelId}`, { sourceChannelId, sourceMessageId, startAtMs })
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
      const wh = await createWebhook("RoHook", "github", "tok_ro_wh")
      const whDel = await createDelivery(wh.id, "ro_wh_1", "push", "Hook under read_only", "hook-ok", {
        nowMs: baseMs + 31_000,
      })
      expect((await dispatchBotPrivateInboxEvent(db, pushOk, whDel.delivery)).outcome).toBe("dispatched")

      // Restore read_write, mute server ('nothing') -> blocked; channel 'mentions' overrides -> dispatched
      setBotMode("read_write")
      setNotifSetting("ns_sched_srv", "srv_1", null, "nothing")
      const mutedSched = await fireOnce("ch_1", "msg_1", baseMs + 40_000)
      expect(mutedSched.res.outcome).toBe("blocked_access")
      expect(mutedSched.pushed).toHaveLength(0)
      setNotifSetting("ns_sched_ch", null, "ch_1", "mentions")
      const unmutedSched = await fireOnce("ch_1", "msg_1", baseMs + 50_000)
      expect(unmutedSched.res.outcome).toBe("dispatched")
      expect(unmutedSched.pushed).toHaveLength(1)
    },
  )

  it(
    "re-verifies queued interactive page private-inbox events against read_only, muted, and archived",
    async () => {
      seedUser("reader_1", "Reader", "3010", "reader@test.local")
      sqlite.prepare("UPDATE community_server_member SET hide_my_bots = 0 WHERE server_id = 'srv_1'").run()
      db.insert(communitySchema.communityServerMember)
        .values({ serverId: "srv_1", userId: "reader_1", role: "member", joinedAt: NOW_ISO })
        .run()
      await seedInteractivePage("pg_reverify", "Guard Page", "msg_1", "owner_1", "attachments/p-reverify.tar.gz")

      const enqueuePageEv = async (dedupeKey: string) =>
        (await enqueuePageEvent(
          "pg_reverify", "reader_1", "@Reader#3010", "Guard Page", "ping", "wake",
          { sourceRefId: "msg_1", dedupeKey },
        )).event

      // Default read-only: ungranted external member cannot wake creator bot
      const ungrantedEv = await enqueuePageEv("pg-ungranted-1")
      expect((await dispatchBotPrivateInboxEvent(db, pushOk, ungrantedEv)).outcome).toBe("blocked_access")

      // Explicit writer grant unlocks interactive page dispatch on active writable channel
      sqlite.prepare(
        "INSERT INTO community_page_writer (page_id, user_id, granted_by, created_at) VALUES (?, ?, ?, ?)",
      ).run("pg_reverify", "reader_1", "owner_1", NOW_ISO)
      const okEv = await enqueuePageEv("pg-ok-1")
      expect((await dispatchBotPrivateInboxEvent(db, pushOk, okEv)).outcome).toBe("dispatched")

      // server_read_only blocks queued page event
      setBotMode("read_only")
      const roEv = await enqueuePageEv("pg-ro-1")
      expect((await dispatchBotPrivateInboxEvent(db, pushOk, roEv)).outcome).toBe("blocked_access")
      setBotMode("read_write")

      // level='nothing' blocks queued page event
      setNotifSetting("ns_pg_1", null, "ch_1", "nothing")
      const mutedEv = await enqueuePageEv("pg-muted-1")
      expect((await dispatchBotPrivateInboxEvent(db, pushOk, mutedEv)).outcome).toBe("blocked_access")
      sqlite.prepare("DELETE FROM community_notification_setting WHERE id = 'ns_pg_1'").run()

      // archived channel blocks queued page event
      sqlite.prepare("UPDATE community_channel SET archived = 1 WHERE id = 'ch_1'").run()
      const archEv = await enqueuePageEv("pg-arch-1")
      expect((await dispatchBotPrivateInboxEvent(db, pushOk, archEv)).outcome).toBe("blocked_access")
    },
  )

  it(
    "auto-disables schedule on source_message_deleted while keeping source_message_inaccessible armed",
    async () => {
      const baseMs = 1_700_050_000_000
      const getEventNextRun = (id: string) =>
        sqlite
          .prepare("SELECT next_run_at_ms, version FROM community_schedule_event WHERE id = ?")
          .get(id) as { next_run_at_ms: number | null; version: number } | undefined

      // 1. Deleted source message clears next_run_at_ms, emits reason="updated", increments disabled count
      const deletedSched = await createSchedule("Deleted Anchor Daily", {
        recurrence: { freq: "daily", interval: 1 },
        startAtMs: baseMs,
      })
      const [delClaimed] = await communitySchedule.claimDueEventOccurrences(db, [deletedSched], baseMs + 1_000)
      expect(getEventNextRun(deletedSched.id)?.next_run_at_ms).not.toBeNull()
      sqlite.prepare("UPDATE community_message SET deleted_at = ? WHERE id = 'msg_1'").run(NOW_ISO)

      const delChanges: Array<{ ownerUserId: string; eventId: string; reason: string }> = []
      const delRes = await dispatchBotPrivateInboxEventsBatch(db, pushOk, [delClaimed!.inboxEvent!], {
        notifyScheduleChangesBatch: async (chs) => {
          delChanges.push(...chs)
        },
      })
      expect(delRes).toEqual({
        attempted: 1,
        dispatched: 0,
        blocked: 1,
        dispatchedBotIds: [],
        disabledScheduleCount: 1,
      })
      expect(getEventNextRun(deletedSched.id)?.next_run_at_ms).toBeNull()
      expect(delChanges).toEqual([
        { ownerUserId: "owner_1", eventId: deletedSched.id, reason: "updated" },
      ])
      expect(getInboxStatus(delClaimed!.inboxEvent!.id)).toEqual({
        status: "failed",
        last_error: "source_message_deleted",
      })

      // 2. Re-anchor race guard: stale pending run for old deleted msg does NOT disable rebound live schedule
      sqlite.prepare("UPDATE community_message SET deleted_at = NULL WHERE id = 'msg_1'").run()
      sqlite.prepare(
        `INSERT INTO community_message (id, author_id, content, channel_id, seq, created_at)
         VALUES ('msg_rebound', 'owner_1', 'live', 'ch_1', 2, ?)`,
      ).run(NOW_ISO)
      const reboundSched = await createSchedule("Rebound Daily", {
        recurrence: { freq: "daily", interval: 1 },
        startAtMs: baseMs + 5_000,
        sourceMessageId: "msg_1",
      })
      const [reboundClaimed] = await communitySchedule.claimDueEventOccurrences(
        db,
        [reboundSched],
        baseMs + 6_000,
      )
      const armedAfterClaim = getEventNextRun(reboundSched.id)!.next_run_at_ms
      expect(armedAfterClaim).not.toBeNull()
      // Rebind schedule to live msg_rebound, then delete old msg_1
      sqlite.prepare("UPDATE community_schedule_event SET source_message_id = 'msg_rebound' WHERE id = ?")
        .run(reboundSched.id)
      sqlite.prepare("UPDATE community_message SET deleted_at = ? WHERE id = 'msg_1'").run(NOW_ISO)
      await dispatchBotPrivateInboxEventsBatch(db, pushOk, [reboundClaimed!.inboxEvent!])
      expect(getEventNextRun(reboundSched.id)?.next_run_at_ms).toBe(armedAfterClaim)

      // 3. Recoverable source_message_inaccessible leaves next_run_at_ms armed and emits reason="run_updated"
      sqlite.prepare("UPDATE community_message SET deleted_at = NULL WHERE id = 'msg_1'").run()
      const inaccSched = await createSchedule("Inaccessible Daily", {
        recurrence: { freq: "daily", interval: 1 },
        startAtMs: baseMs + 10_000,
      })
      const [inaccClaimed] = await communitySchedule.claimDueEventOccurrences(
        db,
        [inaccSched],
        baseMs + 11_000,
      )
      const inaccNextRun = getEventNextRun(inaccSched.id)!.next_run_at_ms
      setBotMode("read_only")
      const inaccChanges: Array<{ ownerUserId: string; eventId: string; reason: string }> = []
      const inaccRes = await dispatchBotPrivateInboxEventsBatch(db, pushOk, [inaccClaimed!.inboxEvent!], {
        notifyScheduleChangesBatch: async (chs) => {
          inaccChanges.push(...chs)
        },
      })
      setBotMode("read_write")
      expect(inaccRes).toEqual({
        attempted: 1,
        dispatched: 0,
        blocked: 1,
        dispatchedBotIds: [],
      })
      expect(getEventNextRun(inaccSched.id)?.next_run_at_ms).toBe(inaccNextRun)
      expect(inaccChanges).toEqual([
        { ownerUserId: "owner_1", eventId: inaccSched.id, reason: "run_updated" },
      ])
    },
  )
})
