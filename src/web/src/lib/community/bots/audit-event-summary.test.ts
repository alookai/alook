import { describe, expect, it } from "vitest"
import { summarizeAuditEvent } from "./audit-event-summary"
import type { AuditKind } from "@/lib/community/models/audit"

describe("summarizeAuditEvent", () => {
  it("has bounded copy for every audit kind", () => {
    const kinds: AuditKind[] = [
      "cli_invocation",
      "tool_call",
      "text",
      "thinking",
      "turn_interrupt",
      "wake_trigger",
      "session_reset",
      "nap",
      "model_changed",
      "provider_changed",
      "memory_updated",
      "error",
    ]
    const secret = "https://private.example/path?token=secret"

    for (const kind of kinds) {
      const summary = summarizeAuditEvent({ kind, payload: null })
      expect(summary.length).toBeGreaterThan(0)
      expect(summary).not.toContain(secret)
      expect(summary).not.toContain("private.example")
    }
  })

  it("shows the real short Alook command and tool name without arguments", () => {
    expect(summarizeAuditEvent({
      kind: "cli_invocation",
      payload: { subcommand: "inboxPull" },
    })).toBe("alook inbox pull")
    expect(summarizeAuditEvent({
      kind: "cli_invocation",
      payload: { subcommand: "externalSend" },
    })).toBe("alook message send")
    expect(summarizeAuditEvent({
      kind: "cli_invocation",
      payload: { subcommand: "inboxSnapshot" },
    })).toBe("alook inbox pull")
    expect(summarizeAuditEvent({
      kind: "cli_invocation",
      payload: { subcommand: "attachmentUpload" },
    })).toBe("alook message attachment upload")
    expect(summarizeAuditEvent({
      kind: "cli_invocation",
      payload: { subcommand: "messagePropertySet", propertyType: "mark" },
    })).toBe("alook message property set mark")
    expect(summarizeAuditEvent({
      kind: "cli_invocation",
      payload: { subcommand: "messagePropertyRemove", propertyType: "emoji" },
    })).toBe("alook message property remove emoji")
    expect(summarizeAuditEvent({
      kind: "cli_invocation",
      payload: { subcommand: "messagePropertySet", propertyType: "secret-target" },
    })).toBe("alook message property set")
    expect(summarizeAuditEvent({
      kind: "cli_invocation",
      payload: { subcommand: "customCommand" },
    })).toBe("alook custom command")
    expect(summarizeAuditEvent({
      kind: "tool_call",
      payload: { name: "Exec_Command", target: "cat /Users/gus/private.txt" },
    })).toBe("exec_command")
  })

  it("never derives preview text from thinking, path, URL, or error payloads", () => {
    const event = {
      kind: "thinking" as const,
      payload: {
        thinking: "private chain of thought",
        path: "/Users/gus/secret.txt",
        url: "https://private.example",
        error: "credential failed",
      },
    }
    expect(summarizeAuditEvent(event)).toBe("Updated its reasoning")
    expect(summarizeAuditEvent(event)).not.toMatch(/secret|private|credential|Users/)
  })
  it("keeps completed text and its truncation details out of the preview summary", () => {
    expect(summarizeAuditEvent({
      kind: "text",
      payload: { text: "private body https://private.example", truncated: true, chars: 500 },
    })).toBe("Completed text output")
  })

  it("distinguishes trigger, schedule, and message wake summaries without leaking payload details", () => {
    expect(summarizeAuditEvent({
      kind: "wake_trigger",
      payload: {
        reason: "webhook",
        triggerId: "wh_1",
        triggerName: "alook CI",
        provider: "github",
        eventType: "workflow_run.completed",
        summary: "private repo https://private.example",
      },
    })).toBe("Woke for a trigger")
    expect(summarizeAuditEvent({
      kind: "wake_trigger",
      payload: {
        reason: "im",
        triggerId: "im_1",
        triggerName: "Telegram",
        platform: "telegram",
        senderLabel: "Alice",
        summary: "private message https://private.example",
      },
    })).toBe("Woke for an IM message")
    expect(summarizeAuditEvent({
      kind: "wake_trigger",
      payload: {
        reason: "schedule",
        scheduleId: "sch_1",
        runId: "run_1",
        title: "Secret standup",
      },
    })).toBe("Woke for a scheduled task")
    expect(summarizeAuditEvent({
      kind: "wake_trigger",
      payload: { reason: "mention", senderHandle: "@gus#1813" },
    })).toBe("Woke for a new message")
  })
})
