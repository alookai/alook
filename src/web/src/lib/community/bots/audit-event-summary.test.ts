import * as m from "#paraglide/messages"
import { setLocale } from "#paraglide/runtime"
import { afterEach, describe, expect, it } from "vitest"
import { formatAuditPreviewTime, summarizeAuditEvent } from "./audit-event-summary"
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

  it("shows plain-language actions and tool names without arguments", () => {
    expect(summarizeAuditEvent({
      kind: "cli_invocation",
      payload: { subcommand: "inboxPull" },
    })).toBe("Checked inbox")
    expect(summarizeAuditEvent({
      kind: "cli_invocation",
      payload: { subcommand: "externalSend" },
    })).toBe("Sent a message")
    expect(summarizeAuditEvent({
      kind: "cli_invocation",
      payload: { subcommand: "inboxSnapshot" },
    })).toBe("Checked inbox")
    expect(summarizeAuditEvent({
      kind: "cli_invocation",
      payload: { subcommand: "attachmentUpload" },
    })).toBe("Uploaded a file")
    expect(summarizeAuditEvent({
      kind: "cli_invocation",
      payload: { subcommand: "pageWrite" },
    })).toBe("Updated a page")
    expect(summarizeAuditEvent({
      kind: "cli_invocation",
      payload: { subcommand: "messagePropertySet", propertyType: "mark" },
    })).toBe("Marked a message")
    expect(summarizeAuditEvent({
      kind: "cli_invocation",
      payload: { subcommand: "messagePropertyRemove", propertyType: "emoji" },
    })).toBe("Removed a reaction")
    expect(summarizeAuditEvent({
      kind: "cli_invocation",
      payload: { subcommand: "messagePropertySet", propertyType: "secret-target" },
    })).toBe("Updated a message")
    expect(summarizeAuditEvent({
      kind: "cli_invocation",
      payload: { subcommand: "customCommand" },
    })).toBe("Ran an action")
    expect(summarizeAuditEvent({
      kind: "tool_call",
      payload: { name: "Exec_Command", target: "cat /workspace/alook/private.txt" },
    })).toBe("Ran a command")
    expect(summarizeAuditEvent({
      kind: "tool_call",
      payload: { name: "custom_internal_tool" },
    })).toBe("Used a tool")
  })

  it("never derives preview text from thinking, path, URL, or error payloads", () => {
    const event = {
      kind: "thinking" as const,
      payload: {
        thinking: "private chain of thought",
        path: "/Users/alice/secret.txt",
        url: "https://private.example",
        error: "credential failed",
      },
    }
    expect(summarizeAuditEvent(event)).toBe("Thinking")
    expect(summarizeAuditEvent(event)).not.toMatch(/secret|private|credential|Users/)
  })
  it("keeps completed text and its truncation details out of the preview summary", () => {
    expect(summarizeAuditEvent({
      kind: "text",
      payload: { text: "private body https://private.example", truncated: true, chars: 500 },
    })).toBe("Finished replying")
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
    })).toBe("Woke for a chat message")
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

  it("covers every subcommand, propertyType, tool, and preview timestamp across locales", () => {
    const subcommands = [
      ["send", m.community_bots_audit_sent_message],
      ["read", m.community_bots_audit_read_history],
      ["reactAdd", m.community_bots_audit_reacted_message],
      ["messagePropertyList", m.community_bots_audit_checked_details],
      ["markSet", m.community_bots_audit_marked_message],
      ["markRemove", m.community_bots_audit_unmarked_message],
      ["markList", m.community_bots_audit_checked_marked],
      ["channelMember", m.community_bots_audit_checked_channel_members],
      ["attachmentDownload", m.community_bots_audit_downloaded_file],
      ["listMembers", m.community_bots_audit_checked_server_members],
      ["listChannels", m.community_bots_audit_checked_channels],
      ["listFriends", m.community_bots_audit_checked_friends],
      ["friendRequest", m.community_bots_audit_sent_friend_request],
      ["friendRemove", m.community_bots_audit_removed_friend],
      ["profileBioUpdate", m.community_bots_audit_updated_profile],
      ["commit", m.community_bots_audit_saved_note],
      ["pageUpload", m.community_bots_audit_uploaded_page],
      ["pageRead", m.community_bots_audit_read_page],
      ["pageList", m.community_bots_audit_checked_pages],
      ["nap", m.community_bots_activity_fresh_started_lead],
    ] as const

    setLocale("zh-CN", { reload: false })
    for (const [subcommand, getter] of subcommands) {
      expect(summarizeAuditEvent({ kind: "cli_invocation", payload: { subcommand } })).toBe(getter())
    }
    expect(
      summarizeAuditEvent({
        kind: "cli_invocation",
        payload: { subcommand: "messagePropertySet", propertyType: "emoji" },
      }),
    ).toBe(m.community_bots_audit_reacted_message())
    expect(
      summarizeAuditEvent({
        kind: "cli_invocation",
        payload: { subcommand: "messagePropertySet", propertyType: "tag" },
      }),
    ).toBe(m.community_bots_audit_tagged_message())
    expect(
      summarizeAuditEvent({
        kind: "cli_invocation",
        payload: { subcommand: "messagePropertyRemove", propertyType: "mark" },
      }),
    ).toBe(m.community_bots_audit_unmarked_message())
    expect(
      summarizeAuditEvent({
        kind: "cli_invocation",
        payload: { subcommand: "messagePropertyRemove", propertyType: "tag" },
      }),
    ).toBe(m.community_bots_audit_removed_tag())
    expect(
      summarizeAuditEvent({
        kind: "cli_invocation",
        payload: { subcommand: "messagePropertyRemove", propertyType: "other" },
      }),
    ).toBe(m.community_bots_audit_updated_message())
    expect(summarizeAuditEvent({ kind: "cli_invocation", payload: null }))
      .toBe(m.community_bots_audit_ran_action())

    for (const [name, getter] of [
      ["read", m.community_bots_audit_read_file],
      ["write", m.community_bots_audit_edited_file],
      ["bash", m.community_bots_audit_ran_command],
      ["grep", m.community_bots_audit_searched_files],
      ["web_search", m.community_bots_audit_searched_web],
      ["web_fetch", m.community_bots_audit_checked_web_page],
    ] as const) {
      expect(summarizeAuditEvent({ kind: "tool_call", payload: { name } })).toBe(getter())
    }
    expect(summarizeAuditEvent({ kind: "wake_trigger", payload: { reason: "webhook" } }))
      .toBe(m.community_bots_audit_woke_trigger())
    expect(summarizeAuditEvent({ kind: "wake_trigger", payload: { reason: "schedule" } }))
      .toBe(m.community_bots_audit_woke_schedule())
    expect(summarizeAuditEvent({ kind: "wake_trigger", payload: { reason: "im" } }))
      .toBe(m.community_bots_audit_woke_chat())
    expect(summarizeAuditEvent({ kind: "session_reset", payload: null }))
      .toBe(m.community_bots_activity_fresh_requested_lead())
    expect(summarizeAuditEvent({ kind: "model_changed", payload: null }))
      .toBe(m.community_bots_audit_model_changed())
    expect(summarizeAuditEvent({ kind: "provider_changed", payload: null }))
      .toBe(m.community_bots_audit_agent_changed())
    expect(summarizeAuditEvent({ kind: "error", payload: null }))
      .toBe(m.community_bots_audit_encountered_error())
    expect(formatAuditPreviewTime("2026-12-08T09:19:00.000Z").length).toBeGreaterThan(0)
  })
})

afterEach(() => {
  setLocale("en", { reload: false })
})
