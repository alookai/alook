import { describe, expect, it } from "vitest"
import { privateEventFromAuditEvent } from "./private-events"

describe("privateEventFromAuditEvent", () => {
  it("maps schedule wake triggers into Schedule private events", () => {
    expect(privateEventFromAuditEvent({
      id: "bae_sched_1",
      kind: "wake_trigger",
      sessionId: null,
      launchId: "run_1",
      createdAt: "2026-11-30T06:00:00.000Z",
      payload: {
        reason: "schedule",
        scheduleId: "sch_1",
        runId: "run_1",
        title: "Daily metrics check",
      },
    })).toEqual({
      id: "bae_sched_1",
      eventKind: "schedule",
      source: "Schedule",
      summary: "Daily metrics check",
      createdAt: "2026-11-30T06:00:00.000Z",
    })
  })

  it("maps webhook wake triggers with canonical provider labels and custom fallback", () => {
    expect(privateEventFromAuditEvent({
      id: "bae_wh_1",
      kind: "wake_trigger",
      sessionId: null,
      launchId: "del_1",
      createdAt: "2026-11-30T06:01:00.000Z",
      payload: {
        reason: "webhook",
        triggerId: "wh_1",
        triggerName: "Prod Alerts",
        provider: "sentry",
        eventType: "issue.created",
        summary: "TypeError in /api/ws-do (12 events)",
      },
    })).toEqual({
      id: "bae_wh_1",
      eventKind: "webhook",
      source: "Sentry",
      summary: "TypeError in /api/ws-do (12 events)",
      provider: "sentry",
      createdAt: "2026-11-30T06:01:00.000Z",
    })

    expect(privateEventFromAuditEvent({
      id: "bae_wh_2",
      kind: "wake_trigger",
      sessionId: null,
      launchId: "del_2",
      createdAt: "2026-11-30T06:02:00.000Z",
      payload: {
        reason: "webhook",
        triggerId: "wh_2",
        triggerName: "Deploy Hook",
        provider: "custom",
        eventType: "deploy.finished",
        summary: "",
      },
    })).toEqual({
      id: "bae_wh_2",
      eventKind: "webhook",
      source: "Deploy Hook",
      summary: "deploy.finished",
      provider: "custom",
      createdAt: "2026-11-30T06:02:00.000Z",
    })

    expect(privateEventFromAuditEvent({
      id: "bae_wh_3",
      kind: "wake_trigger",
      sessionId: null,
      launchId: "del_3",
      createdAt: "2026-11-30T06:02:30.000Z",
      payload: {
        reason: "webhook",
        triggerId: "wh_3",
        triggerName: "Alerts",
        provider: "grafana",
        eventType: "alert.firing",
        summary: "High p99 latency",
      },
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
    expect(privateEventFromAuditEvent({
      id: "bae_im_1",
      kind: "wake_trigger",
      sessionId: null,
      launchId: "del_im_1",
      createdAt: "2026-11-30T06:03:00.000Z",
      payload: {
        reason: "im",
        triggerId: "wh_wc",
        triggerName: "Personal WeChat",
        platform: "wechat",
        senderLabel: "Alice",
        summary: "Dinner at 7?",
      },
    })).toEqual({
      id: "bae_im_1",
      eventKind: "im",
      source: "WeChat",
      summary: "Alice: Dinner at 7?",
      provider: "wechat",
      createdAt: "2026-11-30T06:03:00.000Z",
    })
  })

  it("ignores Alook chat wake triggers and non-wake audit events", () => {
    expect(privateEventFromAuditEvent({
      id: "bae_chat",
      kind: "wake_trigger",
      sessionId: null,
      launchId: null,
      createdAt: "2026-11-30T06:04:00.000Z",
      payload: {
        reason: "mention",
        messageId: "m1",
        channel: "/Alook#5620/general",
        seq: 1,
        senderId: "u1",
        senderHandle: "@gus#1813",
      },
    })).toBeNull()

    expect(privateEventFromAuditEvent({
      id: "bae_text",
      kind: "text",
      sessionId: null,
      launchId: null,
      createdAt: "2026-11-30T06:05:00.000Z",
      payload: { text: "hello" },
    })).toBeNull()
  })
})
