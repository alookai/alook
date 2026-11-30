import { afterEach, beforeEach, describe, expect, it } from "vitest"
import type Sqlite from "better-sqlite3"
import { createMigratedDb } from "../helpers/migrated-db"
import { prepareNativeBatchStatement } from "../helpers/native-batch-prepare"
import type { Database } from "../../src/db"
import * as coreSchema from "../../src/db/schema"
import * as communitySchema from "../../src/db/community-schema"
import * as machineSchema from "../../src/db/community-machine-schema"
import * as communityAgentInbox from "../../src/db/queries/community/agent-inbox"
import * as communityBotWebhook from "../../src/db/queries/community/bot-webhook"
import * as communityDm from "../../src/db/queries/community/dm"
import * as communityInbox from "../../src/db/queries/community/inbox"
import * as communityMessage from "../../src/db/queries/community/message"
import * as communitySchedule from "../../src/db/queries/community/schedule"
import * as communityBotPrivateInbox from "../../src/db/queries/community/bot-private-inbox"
import {
  buildPrivateEventMessageContent,
  extractPrivateEventFromEmbeds,
  PRIVATE_EVENT_EMBED_KIND,
  PRIVATE_EVENT_MESSAGE_TYPE,
} from "../../src/community-private-event"
import { messagePreviewText } from "../../src/lib/message-preview"
import { dispatchBotPrivateInboxEvent } from "../../src/bot-private-inbox-dispatch"
import { encodeCommunityBrowserEvent, type CommunityMessageCreate } from "../../src/community-ws-events"

function snakeToCamelRow(row: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(row)) {
    const camel = key.replace(/_([a-z])/g, (_, ch: string) => ch.toUpperCase())
    out[camel] = value
    if (camel !== key) out[key] = value
  }
  return out
}

describe("community-private-event helpers", () => {
  it("formats content cleanly and extracts private event embeds without leaking into generic embeds", () => {
    const embed = {
      kind: PRIVATE_EVENT_EMBED_KIND,
      eventKind: "schedule" as const,
      source: "Schedule",
      summary: "Product review prep",
    }
    expect(buildPrivateEventMessageContent(embed)).toBe("Schedule · Product review prep")
    expect(buildPrivateEventMessageContent({ source: "Schedule", summary: "Schedule" })).toBe("Schedule")
    expect(buildPrivateEventMessageContent({ source: "", summary: "Only summary" })).toBe("Only summary")

    const extracted = extractPrivateEventFromEmbeds([
      embed,
      { title: "Other embed" },
    ])
    expect(extracted.event).toEqual(embed)
    expect(extracted.otherEmbeds).toEqual([{ title: "Other embed" }])

    expect(extractPrivateEventFromEmbeds(undefined)).toEqual({ event: null, otherEmbeds: [] })
    expect(extractPrivateEventFromEmbeds([{ kind: PRIVATE_EVENT_EMBED_KIND, eventKind: "bad" }])).toEqual({
      event: null,
      otherEmbeds: [{ kind: PRIVATE_EVENT_EMBED_KIND, eventKind: "bad" }],
    })
    expect(messagePreviewText({ embeds: [embed] })).toBe("Schedule · Product review prep")
    expect(messagePreviewText({ privateEvent: embed })).toBe("Schedule · Product review prep")
  })
})

describe("silent DM private system events — unread, new-boundary, agent-inbox, and dispatch", () => {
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
          return prepared.all(...query.params).map((row: Record<string, unknown>) => snakeToCamelRow(row))
        }),
      )()

    const nowIso = "2026-11-30T08:00:00.000Z"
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
          name: "Maia",
          discriminator: "6751",
          email: "maia@test.local",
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
  })

  afterEach(() => {
    sqlite.close()
  })

  it("keeps DM lastMessageAt, owner unread counts, New boundary, and bot inbox pull untouched on silent private events", async () => {
    const dm = await communityDm.createOrGetDM(db, { userId1: "owner_1", userId2: "bot_1" })
    const initialChat = await communityMessage.createMessage(db, {
      authorId: "owner_1",
      authorKind: "human",
      channelId: dm.id,
      content: "Watch Sentry before review",
    })
    const dmBefore = await communityDm.getDM(db, dm.id)
    expect(dmBefore?.lastMessageAt).toBe(initialChat.createdAt)

    const embed = {
      kind: PRIVATE_EVENT_EMBED_KIND,
      eventKind: "schedule" as const,
      source: "Schedule",
      summary: "Product review prep",
    }
    const silentEvent = await communityMessage.createMessage(db, {
      authorId: "bot_1",
      authorKind: "bot",
      channelId: dm.id,
      type: PRIVATE_EVENT_MESSAGE_TYPE,
      content: buildPrivateEventMessageContent(embed),
      embeds: JSON.stringify([embed]),
      silent: true,
    })

    const dmAfter = await communityDm.getDM(db, dm.id)
    expect(dmAfter?.lastMessageAt).toBe(initialChat.createdAt)

    const unreadDms = await communityInbox.listEligibleUnreadDms(db, "owner_1")
    expect(unreadDms).toEqual([])

    const newTarget = await communityMessage.getFirstPeerMessageAfterSeq(db, {
      channelId: dm.id,
      viewerId: "owner_1",
      afterSeq: initialChat.seq,
      throughSeq: silentEvent.seq,
    })
    expect(newTarget).toBeNull()

    const botHasUnreadAfterInitial = await communityAgentInbox.hasDeliverableUnreadForAgentScope(
      db,
      "bot_1",
      dm.id,
      initialChat.seq,
    )
    expect(botHasUnreadAfterInitial).toBe(false)

    const peerPrivateEvent = await communityMessage.createMessage(db, {
      authorId: "owner_1",
      authorKind: "human",
      channelId: dm.id,
      type: PRIVATE_EVENT_MESSAGE_TYPE,
      content: "Calendar · Sync",
      silent: true,
    })
    expect(
      await communityAgentInbox.hasDeliverableUnreadForAgentScope(db, "bot_1", dm.id, initialChat.seq),
    ).toBe(false)
    expect(
      await communityAgentInbox.listUnreadMessagesForAgent(db, "bot_1", { max: 10 }),
    ).toEqual([expect.objectContaining({ id: initialChat.id })])
    expect(
      await communityAgentInbox.getInboxSnapshotForAgent(db, "bot_1"),
    ).toEqual([expect.objectContaining({ channelId: dm.id, pendingCount: 1, latestSeq: initialChat.seq })])
    expect(
      await communityAgentInbox.getLatestUnreadMessageForAgent(db, "bot_1"),
    ).toEqual({ messageId: initialChat.id })
    const history = await communityAgentInbox.listMessagesBySeq(db, { channelId: dm.id }, { limit: 10 })
    expect(history.items.map((item) => item.id)).toEqual([initialChat.id])
    expect(peerPrivateEvent.seq).toBeGreaterThan(silentEvent.seq)
  })

  it("writes a silent Owner DM private event and emits a valid MESSAGE_CREATE broadcast on webhook, calendar, IM, and schedule dispatch", async () => {
    const dmEvents: Array<{ ownerUserId: string; event: CommunityMessageCreate }> = []
    const createdWebhook = await communityBotWebhook.createBotWebhook(db, {
      ownerUserId: "owner_1",
      botUserId: "bot_1",
      name: "Sentry",
      provider: "sentry",
      tokenHash: "tok_sentry_1",
      signingSecretEnc: null,
      eventFilter: null,
      instruction: "",
      nowMs: 1_700_000_000_000,
    })
    expect(createdWebhook.ok).toBe(true)
    if (!createdWebhook.ok) return

    const sentryDelivery = await communityBotWebhook.createBotWebhookDelivery(db, {
      ownerUserId: "owner_1",
      botUserId: "bot_1",
      webhookId: createdWebhook.webhook.id,
      externalDeliveryId: "sentry_ext_1",
      eventType: "issue.created",
      summary: "TypeError in /api/ws-do",
      promptText: "[Sentry]\nTypeError in /api/ws-do",
      status: "pending",
      nowMs: 1_700_000_001_000,
    })

    const res1 = await dispatchBotPrivateInboxEvent(
      db,
      async () => ({ sent: 1 }),
      sentryDelivery.delivery,
      {
        broadcastDmPrivateEvent: async (ownerUserId, event) => {
          dmEvents.push({ ownerUserId, event })
        },
      },
    )
    expect(res1.outcome).toBe("dispatched")
    expect(dmEvents).toHaveLength(1)
    const encodedWs = encodeCommunityBrowserEvent(dmEvents[0]!.event)
    expect(encodedWs.ok).toBe(true)
    const parsedWs = dmEvents[0]!.event
    expect(dmEvents[0]!.ownerUserId).toBe("owner_1")
    expect(parsedWs.message.type).toBe("system")
    expect(parsedWs.message.systemKind).toBe("private_event")
    expect(parsedWs.message.embeds).toEqual([
      {
        kind: PRIVATE_EVENT_EMBED_KIND,
        eventKind: "webhook",
        source: "Sentry",
        summary: "TypeError in /api/ws-do",
        provider: "sentry",
      },
    ])

    const unreadAfterWebhook = await communityInbox.listEligibleUnreadDms(db, "owner_1")
    expect(unreadAfterWebhook).toEqual([])

    const dm = await communityDm.getDMBetween(db, "owner_1", "bot_1")
    expect(dm).not.toBeNull()
    const sourceMsg = await communityMessage.createMessage(db, {
      authorId: "owner_1",
      authorKind: "human",
      channelId: dm!.id,
      content: "Remind me every morning",
    })
    const sched = await communitySchedule.createScheduleEvent(db, {
      ownerUserId: "owner_1",
      createdByUserId: "bot_1",
      title: "Morning metrics check",
      description: "",
      sourceMessageId: sourceMsg.id,
      sourceChannelId: dm!.id,
      startAtMs: 1_700_000_010_000,
      timeZone: "UTC",
      recurrence: null,
    })
    expect(sched.ok).toBe(true)
    if (!sched.ok) return
    const claimed = await communitySchedule.claimDueEventOccurrence(db, sched.event, 1_700_000_020_000)
    expect(claimed).not.toBeNull()
    const pendingSchedule = await communityBotPrivateInbox.listPendingPrivateInboxEventsForBot(db, "bot_1", 10)
    expect(pendingSchedule).toHaveLength(1)

    const res2 = await dispatchBotPrivateInboxEvent(
      db,
      async () => ({ sent: 1 }),
      pendingSchedule[0]!,
      {
        broadcastDmPrivateEvent: async (ownerUserId, event) => {
          dmEvents.push({ ownerUserId, event })
        },
      },
    )
    expect(res2.outcome).toBe("dispatched")
    expect(dmEvents).toHaveLength(2)
    expect(dmEvents[1]!.event.message.embeds).toEqual([
      {
        kind: PRIVATE_EVENT_EMBED_KIND,
        eventKind: "schedule",
        source: "Schedule",
        summary: "Morning metrics check",
      },
    ])

    const imTrigger = await communityBotWebhook.createBotWebhook(db, {
      ownerUserId: "owner_1",
      botUserId: "bot_1",
      category: "im",
      name: "Telegram",
      provider: "telegram",
      tokenHash: "tok_im_1",
      signingSecretEnc: null,
      eventFilter: null,
      instruction: "",
      nowMs: 1_700_000_025_000,
    })
    expect(imTrigger.ok).toBe(true)
    if (!imTrigger.ok) return
    const imDelivery = await communityBotWebhook.createBotWebhookDelivery(db, {
      ownerUserId: "owner_1",
      botUserId: "bot_1",
      webhookId: imTrigger.webhook.id,
      externalDeliveryId: "im_ext_1",
      eventType: "im.message",
      senderId: "tg_1",
      senderLabel: "Ops Bot",
      chatLabel: "Alerts",
      summary: "Backup done",
      promptText: "[Telegram]\nBackup done",
      status: "pending",
      nowMs: 1_700_000_026_000,
    })
    const res3 = await dispatchBotPrivateInboxEvent(
      db,
      async () => ({ sent: 1 }),
      imDelivery.delivery,
      {
        broadcastDmPrivateEvent: async (ownerUserId, event) => {
          dmEvents.push({ ownerUserId, event })
        },
      },
    )
    expect(res3.outcome).toBe("dispatched")
    expect(dmEvents).toHaveLength(3)
    expect(dmEvents[2]!.event.message.embeds).toEqual([
      {
        kind: PRIVATE_EVENT_EMBED_KIND,
        eventKind: "im",
        source: "Telegram",
        summary: "Alerts · Ops Bot — Backup done",
        provider: "telegram",
      },
    ])
  })
})
