import * as m from "#paraglide/messages"
import { getLocale } from "#paraglide/runtime"
import type { AuditEvent, AuditKind } from "@/lib/community/models/audit"

const SUMMARY_BY_KIND: Record<AuditKind, () => string> = {
  cli_invocation: m.community_bots_audit_ran_action,
  tool_call: m.community_bots_audit_used_tool,
  text: m.community_bots_audit_finished_replying,
  thinking: m.tools_session_turn_thinking,
  turn_interrupt: m.community_bots_audit_stopping_reply,
  wake_trigger: m.community_bots_audit_woke_message,
  session_reset: m.community_bots_activity_fresh_requested_lead,
  nap: m.community_bots_activity_fresh_started_lead,
  model_changed: m.community_bots_audit_model_changed,
  provider_changed: m.community_bots_audit_agent_changed,
  error: m.community_bots_audit_encountered_error,
}

/**
 * Concrete, bounded copy for the compact owner preview.
 *
 * Audit payloads can contain thinking text, filesystem paths, URLs, sender
 * handles, channel refs, model ids, and raw error messages. The preview is a
 * navigation surface rather than the full developer log, so only a plain-language
 * action or tool name is surfaced. Targets, arguments, thinking, paths, URLs,
 * and raw errors remain confined to the full activity log.
 */
export function summarizeAuditEvent(
  event: Pick<AuditEvent, "kind"> & Partial<Pick<AuditEvent, "payload">>,
): string {
  if (event.kind === "cli_invocation") return formatAlookAuditCommand(event.payload)
  if (event.kind === "tool_call") return formatAuditToolName(event.payload)
  if (event.kind === "wake_trigger") {
    const reason = event.payload && typeof event.payload === "object" && "reason" in event.payload
      ? event.payload.reason
      : null
    if (reason === "webhook") return m.community_bots_audit_woke_trigger()
    if (reason === "schedule") return m.community_bots_audit_woke_schedule()
    if (reason === "im") return m.community_bots_audit_woke_chat()
  }
  return SUMMARY_BY_KIND[event.kind]()
}

const ALOOK_ACTION_BY_SUBCOMMAND: ReadonlyMap<string, () => string> = new Map([
  ["send", m.community_bots_audit_sent_message],
  ["externalSend", m.community_bots_audit_sent_message],
  ["read", m.community_bots_audit_read_history],
  ["resolve", m.community_bots_audit_read_history],
  ["reactAdd", m.community_bots_audit_reacted_message],
  ["messagePropertyList", m.community_bots_audit_checked_details],
  ["markSet", m.community_bots_audit_marked_message],
  ["markRemove", m.community_bots_audit_unmarked_message],
  ["markList", m.community_bots_audit_checked_marked],
  ["channelMember", m.community_bots_audit_checked_channel_members],
  ["attachmentUpload", m.community_bots_audit_uploaded_file],
  ["attachmentDownload", m.community_bots_audit_downloaded_file],
  ["listMembers", m.community_bots_audit_checked_server_members],
  ["listChannels", m.community_bots_audit_checked_channels],
  ["listFriends", m.community_bots_audit_checked_friends],
  ["friendRequest", m.community_bots_audit_sent_friend_request],
  ["friendRemove", m.community_bots_audit_removed_friend],
  ["inboxPull", m.community_bots_audit_checked_inbox],
  ["inboxSnapshot", m.community_bots_audit_checked_inbox],
  ["profileBioUpdate", m.community_bots_audit_updated_profile],
  ["profileAvatarUpdate", m.community_bots_audit_updated_profile],
  ["commit", m.community_bots_audit_saved_note],
  ["memoryCommit", m.community_bots_audit_saved_note],
  ["pageWrite", m.community_bots_audit_updated_page],
  ["pageUpload", m.community_bots_audit_uploaded_page],
  ["pageRead", m.community_bots_audit_read_page],
  ["pageList", m.community_bots_audit_checked_pages],
  ["nap", m.community_bots_activity_fresh_started_lead],
])

export function formatAlookAuditCommand(payload: unknown): string {
  const subcommand = payload && typeof payload === "object" && "subcommand" in payload
    && typeof payload.subcommand === "string"
    ? payload.subcommand
    : null
  if (!subcommand) return m.community_bots_audit_ran_action()
  const propertyType = payload && typeof payload === "object" && "propertyType" in payload
    && (payload.propertyType === "emoji" || payload.propertyType === "tag" || payload.propertyType === "mark")
    ? payload.propertyType
    : null
  if (subcommand === "messagePropertySet") {
    if (propertyType === "emoji") return m.community_bots_audit_reacted_message()
    if (propertyType === "mark") return m.community_bots_audit_marked_message()
    if (propertyType === "tag") return m.community_bots_audit_tagged_message()
    return m.community_bots_audit_updated_message()
  }
  if (subcommand === "messagePropertyRemove") {
    if (propertyType === "emoji") return m.community_bots_audit_removed_reaction()
    if (propertyType === "mark") return m.community_bots_audit_unmarked_message()
    if (propertyType === "tag") return m.community_bots_audit_removed_tag()
    return m.community_bots_audit_updated_message()
  }
  const mapped = ALOOK_ACTION_BY_SUBCOMMAND.get(subcommand)
  return mapped ? mapped() : m.community_bots_audit_ran_action()
}

const TOOL_LABELS: ReadonlyMap<string, () => string> = new Map([
  ["read", m.community_bots_audit_read_file],
  ["read_file", m.community_bots_audit_read_file],
  ["view_file", m.community_bots_audit_read_file],
  ["write", m.community_bots_audit_edited_file],
  ["write_file", m.community_bots_audit_edited_file],
  ["edit", m.community_bots_audit_edited_file],
  ["edit_file", m.community_bots_audit_edited_file],
  ["replace_file_content", m.community_bots_audit_edited_file],
  ["multi_replace_file_content", m.community_bots_audit_edited_file],
  ["apply_patch", m.community_bots_audit_edited_file],
  ["bash", m.community_bots_audit_ran_command],
  ["shell", m.community_bots_audit_ran_command],
  ["exec", m.community_bots_audit_ran_command],
  ["exec_command", m.community_bots_audit_ran_command],
  ["run_command", m.community_bots_audit_ran_command],
  ["terminal", m.community_bots_audit_ran_command],
  ["grep", m.community_bots_audit_searched_files],
  ["grep_search", m.community_bots_audit_searched_files],
  ["glob", m.community_bots_audit_searched_files],
  ["find", m.community_bots_audit_searched_files],
  ["find_by_name", m.community_bots_audit_searched_files],
  ["list_dir", m.community_bots_audit_searched_files],
  ["search", m.community_bots_audit_searched_files],
  ["web_search", m.community_bots_audit_searched_web],
  ["search_web", m.community_bots_audit_searched_web],
  ["web_fetch", m.community_bots_audit_checked_web_page],
  ["fetch", m.community_bots_audit_checked_web_page],
])

export function formatAuditToolName(payload: unknown): string {
  const name = payload && typeof payload === "object" && "name" in payload
    && typeof payload.name === "string"
    ? payload.name.trim().toLowerCase()
    : ""
  const getter = TOOL_LABELS.get(name)
  return getter ? getter() : m.community_bots_audit_used_tool()
}

export function formatAuditPreviewTime(iso: string): string {
  const date = new Date(iso)
  return date.toLocaleTimeString(getLocale(), {
    hour: "2-digit",
    minute: "2-digit",
  })
}
