import type { AuditEvent, AuditKind } from "@/lib/community/models/audit"

const SUMMARY_BY_KIND: Record<AuditKind, string> = {
  cli_invocation: "Ran an action",
  tool_call: "Used a tool",
  text: "Finished replying",
  thinking: "Thinking",
  turn_interrupt: "Stopping current reply",
  wake_trigger: "Woke for a new message",
  session_reset: "Fresh chat requested",
  nap: "Started a fresh chat",
  model_changed: "Model changed",
  provider_changed: "AI agent changed",
  error: "Encountered an error",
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
    if (reason === "webhook") return "Woke for a trigger"
    if (reason === "schedule") return "Woke for a scheduled task"
    if (reason === "im") return "Woke for a chat message"
  }
  return SUMMARY_BY_KIND[event.kind]
}

const ALOOK_ACTION_BY_SUBCOMMAND: ReadonlyMap<string, string> = new Map([
  ["send", "Sent a message"],
  ["externalSend", "Sent a message"],
  ["read", "Read channel history"],
  ["resolve", "Read channel history"],
  ["reactAdd", "Reacted to a message"],
  ["messagePropertyList", "Checked message details"],
  ["markSet", "Marked a message"],
  ["markRemove", "Unmarked a message"],
  ["markList", "Checked marked messages"],
  ["channelMember", "Checked channel members"],
  ["attachmentUpload", "Uploaded a file"],
  ["attachmentDownload", "Downloaded a file"],
  ["listMembers", "Checked server members"],
  ["listChannels", "Checked channels"],
  ["listFriends", "Checked friends"],
  ["friendRequest", "Sent a friend request"],
  ["friendRemove", "Removed a friend"],
  ["inboxPull", "Checked inbox"],
  ["inboxSnapshot", "Checked inbox"],
  ["profileBioUpdate", "Updated profile"],
  ["profileAvatarUpdate", "Updated profile"],
  ["commit", "Saved a note"],
  ["memoryCommit", "Saved a note"],
  ["pageWrite", "Updated a page"],
  ["pageUpload", "Uploaded a page"],
  ["pageRead", "Read a page"],
  ["pageList", "Checked pages"],
  ["nap", "Started a fresh chat"],
])

export function formatAlookAuditCommand(payload: unknown): string {
  const subcommand = payload && typeof payload === "object" && "subcommand" in payload
    && typeof payload.subcommand === "string"
    ? payload.subcommand
    : null
  if (!subcommand) return "Ran an action"
  const propertyType = payload && typeof payload === "object" && "propertyType" in payload
    && (payload.propertyType === "emoji" || payload.propertyType === "tag" || payload.propertyType === "mark")
    ? payload.propertyType
    : null
  if (subcommand === "messagePropertySet") {
    if (propertyType === "emoji") return "Reacted to a message"
    if (propertyType === "mark") return "Marked a message"
    if (propertyType === "tag") return "Tagged a message"
    return "Updated a message"
  }
  if (subcommand === "messagePropertyRemove") {
    if (propertyType === "emoji") return "Removed a reaction"
    if (propertyType === "mark") return "Unmarked a message"
    if (propertyType === "tag") return "Removed a tag"
    return "Updated a message"
  }
  const mapped = ALOOK_ACTION_BY_SUBCOMMAND.get(subcommand)
  return mapped ?? "Ran an action"
}

const TOOL_LABELS: ReadonlyMap<string, string> = new Map([
  ["read", "Read a file"],
  ["read_file", "Read a file"],
  ["view_file", "Read a file"],
  ["write", "Edited a file"],
  ["write_file", "Edited a file"],
  ["edit", "Edited a file"],
  ["edit_file", "Edited a file"],
  ["replace_file_content", "Edited a file"],
  ["multi_replace_file_content", "Edited a file"],
  ["apply_patch", "Edited a file"],
  ["bash", "Ran a command"],
  ["shell", "Ran a command"],
  ["exec", "Ran a command"],
  ["exec_command", "Ran a command"],
  ["run_command", "Ran a command"],
  ["terminal", "Ran a command"],
  ["grep", "Searched files"],
  ["grep_search", "Searched files"],
  ["glob", "Searched files"],
  ["find", "Searched files"],
  ["find_by_name", "Searched files"],
  ["list_dir", "Searched files"],
  ["search", "Searched files"],
  ["web_search", "Searched the web"],
  ["search_web", "Searched the web"],
  ["web_fetch", "Checked a web page"],
  ["fetch", "Checked a web page"],
])

export function formatAuditToolName(payload: unknown): string {
  const name = payload && typeof payload === "object" && "name" in payload
    && typeof payload.name === "string"
    ? payload.name.trim().toLowerCase()
    : ""
  return TOOL_LABELS.get(name) ?? "Used a tool"
}

export function formatAuditPreviewTime(iso: string): string {
  const date = new Date(iso)
  return date.toLocaleTimeString(undefined, {
    hour: "2-digit",
    minute: "2-digit",
  })
}
