import { afterEach, describe, expect, it } from "vitest"
import * as m from "#paraglide/messages"
import { setLocale } from "#paraglide/runtime"
import { formatImSenderLabel, mutedSystemEventFromMessage, privateEventFromAuditEvent } from "./private-events"

const wakeAudit = (
  id: string,
  launchId: string | null,
  createdAt: string,
  payload: Record<string, unknown>,
  kind = "wake_trigger",
) => privateEventFromAuditEvent({ id, kind, sessionId: null, launchId, createdAt, payload } as never)

const webhookAudit = (
  id: string,
  launchId: string,
  createdAt: string,
  opts: { triggerId: string; triggerName: string; provider: string; eventType: string; summary: string },
) => wakeAudit(id, launchId, createdAt, { reason: "webhook", ...opts })

const imAudit = (
  id: string,
  launchId: string,
  createdAt: string,
  opts: { triggerId: string; triggerName: string; platform: string; senderLabel: string; summary: string },
) => wakeAudit(id, launchId, createdAt, { reason: "im", ...opts })

describe("privateEventFromAuditEvent", () => {
  it("maps schedule wake triggers into Schedule private events", () => {
    expect(wakeAudit("bae_sched_1", "run_1", "2026-11-30T06:00:00.000Z", {
      reason: "schedule",
      scheduleId: "sch_1",
      runId: "run_1",
      title: "Daily metrics check",
    })).toEqual({
      id: "bae_sched_1",
      eventKind: "schedule",
      source: "Schedule",
      summary: "Daily metrics check",
      createdAt: "2026-11-30T06:00:00.000Z",
    })
  })

  it("maps webhook wake triggers with canonical provider labels and custom fallback", () => {
    expect(webhookAudit("bae_wh_1", "del_1", "2026-11-30T06:01:00.000Z", {
      triggerId: "wh_1",
      triggerName: "Prod Alerts",
      provider: "sentry",
      eventType: "issue.created",
      summary: "TypeError in /api/ws-do (12 events)",
    })).toEqual({
      id: "bae_wh_1",
      eventKind: "webhook",
      source: "Sentry",
      summary: "TypeError in /api/ws-do (12 events)",
      provider: "sentry",
      createdAt: "2026-11-30T06:01:00.000Z",
    })

    expect(webhookAudit("bae_wh_2", "del_2", "2026-11-30T06:02:00.000Z", {
      triggerId: "wh_2",
      triggerName: "Deploy Hook",
      provider: "custom",
      eventType: "deploy.finished",
      summary: "",
    })).toEqual({
      id: "bae_wh_2",
      eventKind: "webhook",
      source: "Deploy Hook",
      summary: "deploy.finished",
      provider: "custom",
      createdAt: "2026-11-30T06:02:00.000Z",
    })

    expect(webhookAudit("bae_wh_3", "del_3", "2026-11-30T06:02:30.000Z", {
      triggerId: "wh_3",
      triggerName: "Alerts",
      provider: "grafana",
      eventType: "alert.firing",
      summary: "High p99 latency",
    })).toEqual({
      id: "bae_wh_3",
      eventKind: "webhook",
      source: "Grafana",
      summary: "High p99 latency",
      provider: "grafana",
      createdAt: "2026-11-30T06:02:30.000Z",
    })
  })

  it("maps inbound IM triggers including WeChat and Telegram", () => {
    expect(imAudit("bae_im_1", "del_im_1", "2026-11-30T06:03:00.000Z", {
      triggerId: "wh_wc",
      triggerName: "Personal WeChat",
      platform: "wechat",
      senderLabel: "Alice",
      summary: "Dinner at 7?",
    })).toEqual({
      id: "bae_im_1",
      eventKind: "im",
      source: "WeChat",
      summary: "Alice: Dinner at 7?",
      provider: "wechat",
      createdAt: "2026-11-30T06:03:00.000Z",
    })
  })

  it("shortens long opaque WeChat iLink, Feishu, Slack, and display-name sender labels while preserving full tooltip text", () => {
    const ilinkId = "o9cq801234567890abcdef1234a1b2@im.wechat"
    expect(imAudit("bae_im_ilink", "del_im_ilink", "2026-11-30T06:03:10.000Z", {
      triggerId: "wh_wc",
      triggerName: "WeChat",
      platform: "wechat",
      senderLabel: ilinkId,
      summary: "Check production alert",
    })).toEqual({
      id: "bae_im_ilink",
      eventKind: "im",
      source: "WeChat",
      summary: "o9cq80…a1b2: Check production alert",
      summaryTitle: `${ilinkId}: Check production alert`,
      provider: "wechat",
      createdAt: "2026-11-30T06:03:10.000Z",
    })

    const feishuId = "ou_7d8a6e6df7621556ce0d21922b676706"
    expect(imAudit("bae_im_feishu", "del_im_feishu", "2026-11-30T06:03:20.000Z", {
      triggerId: "wh_fs",
      triggerName: "Feishu",
      platform: "feishu",
      senderLabel: feishuId,
      summary: "Release checklist ready",
    })).toEqual({
      id: "bae_im_feishu",
      eventKind: "im",
      source: "Feishu",
      summary: "ou_7d8a…6706: Release checklist ready",
      summaryTitle: `${feishuId}: Release checklist ready`,
      provider: "feishu",
      createdAt: "2026-11-30T06:03:20.000Z",
    })

    expect(imAudit("bae_im_lark", "del_im_lark", "2026-11-30T06:03:25.000Z", {
      triggerId: "wh_lk",
      triggerName: "Lark",
      platform: "lark",
      senderLabel: feishuId,
      summary: "Global deploy green",
    })).toEqual({
      id: "bae_im_lark",
      eventKind: "im",
      source: "Lark",
      summary: "ou_7d8a…6706: Global deploy green",
      summaryTitle: `${feishuId}: Global deploy green`,
      provider: "lark",
      createdAt: "2026-11-30T06:03:25.000Z",
    })

    expect(imAudit("bae_im_sender_only", "del_im_sender_only", "2026-11-30T06:03:30.000Z", {
      triggerId: "wh_wc",
      triggerName: "WeChat",
      platform: "wechat",
      senderLabel: ilinkId,
      summary: "",
    })).toEqual({
      id: "bae_im_sender_only",
      eventKind: "im",
      source: "WeChat",
      summary: "o9cq80…a1b2",
      summaryTitle: ilinkId,
      provider: "wechat",
      createdAt: "2026-11-30T06:03:30.000Z",
    })
  })

  it("formats short, opaque, CJK, and emoji IM sender labels predictably", () => {
    expect(formatImSenderLabel("Alice")).toBe("Alice")
    expect(formatImSenderLabel("U07ABCD1234")).toBe("U07ABCD1234")
    expect(formatImSenderLabel("wxbot@im.bot")).toBe("wxbot")
    expect(formatImSenderLabel("o9cq801234567890abcdef1234@im.wechat")).toBe("o9cq80…1234")
    expect(formatImSenderLabel("ou_7d8a6e6df7621556ce0d21922b676706")).toBe("ou_7d8a…6706")
    expect(formatImSenderLabel("U07ABCDEF12345678")).toBe("U07ABCD…5678")
    expect(formatImSenderLabel("@super_long_telegram_username")).toBe("@super_long_tel…")
    expect(formatImSenderLabel("Alexandria Montgomery-Fitzgerald")).toBe("Alexandria Mont…")
    expect(formatImSenderLabel("产品经理小王同学")).toBe("产品经理小王同学") // cjk-fixture
    expect(formatImSenderLabel("产品经理小王同学很长昵称")).toBe("产品经理小王同…") // cjk-fixture
    expect(formatImSenderLabel("Alice 🚀🌟🔥✨🎉🎊🎯")).toBe("Alice 🚀🌟🔥✨…")
  })

  it("ignores Alook chat wake triggers and non-wake audit events", () => {
    expect(wakeAudit("bae_chat", null, "2026-11-30T06:04:00.000Z", {
      reason: "mention",
      messageId: "m1",
      channel: "/Alook#5620/general",
      seq: 1,
      senderId: "u1",
      senderHandle: "@gus#1813",
    })).toBeNull()
    expect(wakeAudit("bae_text", null, "2026-11-30T06:05:00.000Z", { text: "hello" }, "text")).toBeNull()
  })

  it("parses bot third-party DM system logs with single/multi-word handles, empty previews, and leaves unrelated system events untouched", () => {
    expect(mutedSystemEventFromMessage({
      id: "dm-sys-1",
      authorName: "Alli",
      content: "Received DM from @Peggy#3021: Hey, is v0.1.101 ready today?",
      createdAt: "2026-12-17T04:34:00.000Z",
    })).toEqual({
      id: "dm-sys-1",
      eventKind: "system",
      source: "DM",
      summary: "Hey, is v0.1.101 ready today?",
      summaryTitle: "from @Peggy#3021: Hey, is v0.1.101 ready today?",
      systemIcon: "alook-dm",
      dmPeer: {
        direction: "from",
        name: "Peggy",
        discriminator: "3021",
        fullHandle: "@Peggy#3021",
      },
      createdAt: "2026-12-17T04:34:00.000Z",
    })

    expect(mutedSystemEventFromMessage({
      id: "dm-sys-2",
      authorName: "Alli",
      content: "Sent DM to @Evan You#6524: Need a quick UI check",
      createdAt: "2026-12-17T04:39:00.000Z",
    })).toEqual({
      id: "dm-sys-2",
      eventKind: "system",
      source: "DM",
      summary: "Need a quick UI check",
      summaryTitle: "to @Evan You#6524: Need a quick UI check",
      systemIcon: "alook-dm",
      dmPeer: {
        direction: "to",
        name: "Evan You",
        discriminator: "6524",
        fullHandle: "@Evan You#6524",
      },
      createdAt: "2026-12-17T04:39:00.000Z",
    })

    expect(mutedSystemEventFromMessage({
      id: "dm-sys-3",
      authorName: "Alli",
      content: "Received DM from @Toni#6453",
      createdAt: "2026-12-17T04:40:00.000Z",
    })).toEqual({
      id: "dm-sys-3",
      eventKind: "system",
      source: "DM",
      summary: "",
      summaryTitle: "from @Toni#6453",
      systemIcon: "alook-dm",
      dmPeer: {
        direction: "from",
        name: "Toni",
        discriminator: "6453",
        fullHandle: "@Toni#6453",
      },
      createdAt: "2026-12-17T04:40:00.000Z",
    })

    expect(mutedSystemEventFromMessage({
      id: "grp-sys-1",
      authorName: "Alice",
      content: "Created the group",
      createdAt: "2026-12-17T04:41:00.000Z",
    })).toEqual({
      id: "grp-sys-1",
      eventKind: "system",
      source: "Alice",
      summary: "Created the group",
      systemIcon: "users",
      createdAt: "2026-12-17T04:41:00.000Z",
    })
  })

  it("plumbs actorAvatar and actorAvatarSeed for bot_memory_updated rows and distinguishes memory vs notes summaries", () => {
    const memoryEmbed = {
      kind: "bot_memory_updated" as const,
      version: 1 as const,
      botId: "bot-evan",
      eventId: "ev-mem-1",
      occurredAt: "2026-12-20T09:00:00.000Z",
      memoryChanged: true,
      addedLines: 1,
      removedLines: 0,
    }
    expect(mutedSystemEventFromMessage({
      id: "mem-1",
      authorId: "bot-evan",
      authorName: "Evan You",
      authorAvatar: "avatar:beam:Evan",
      avatarSeed: "seed-evan",
      content: "Updated memory",
      createdAt: "2026-12-20T09:00:00.000Z",
      botMemoryUpdate: memoryEmbed,
    })).toEqual({
      id: "mem-1",
      eventKind: "system",
      actorId: "bot-evan",
      actorAvatar: "avatar:beam:Evan",
      actorAvatarSeed: "seed-evan",
      source: "Evan You",
      summary: "Updated memory",
      systemIcon: "memory",
      memoryUpdate: memoryEmbed,
      createdAt: "2026-12-20T09:00:00.000Z",
    })

    const notesEmbed = { ...memoryEmbed, memoryChanged: false, addedLines: 0 }
    expect(mutedSystemEventFromMessage({
      id: "mem-2",
      authorName: "Unknown",
      content: "Updated notes",
      createdAt: "2026-12-20T09:05:00.000Z",
      botMemoryUpdate: notesEmbed,
    })).toEqual({
      id: "mem-2",
      eventKind: "system",
      source: "",
      summary: "Updated notes",
      systemIcon: "memory",
      memoryUpdate: notesEmbed,
      createdAt: "2026-12-20T09:05:00.000Z",
    })
  })

  afterEach(() => {
    setLocale("en", { reload: false })
  })

  it("localizes webhook/generic/fallback summaries dynamically across locales", () => {
    setLocale("zh-CN", { reload: false })
    expect(webhookAudit("bae_wh_blank", "del_blank", "2026-11-30T06:06:00.000Z", {
      triggerId: "wh_gen",
      triggerName: "",
      provider: "generic",
      eventType: "",
      summary: "",
    })).toEqual({
      id: "bae_wh_blank",
      eventKind: "webhook",
      source: m.community_bots_webhook_provider_generic_label(),
      summary: m.community_bots_private_event_trigger_ran(),
      provider: "generic",
      createdAt: "2026-11-30T06:06:00.000Z",
    })

    expect(wakeAudit("bae_sched_zh", "run_zh", "2026-11-30T06:06:30.000Z", {
      reason: "schedule",
      scheduleId: "sch_zh",
      runId: "run_zh",
      title: "",
    })).toEqual({
      id: "bae_sched_zh",
      eventKind: "schedule",
      source: m.community_schedule_heading(),
      summary: m.community_schedule_default_title(),
      createdAt: "2026-11-30T06:06:30.000Z",
    })
  })
})
