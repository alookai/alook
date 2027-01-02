import * as m from "#paraglide/messages"
import { formatMessageTime } from "@/lib/community/format-time"
import { describePageType } from "@/lib/community/media/open-artifact-meta"
import type { Attachment, RenderMsg } from "@/lib/community/models/message"

function formatAttachmentSummary(attachment: Attachment): string {
  const label = attachment.kind === "image"
    ? m.community_messages_share_image_short()
    : m.community_messages_share_file_kind_file()
  const name = attachment.name?.trim()
  return name ? `[${label}: ${name}]` : `[${label}]`
}

function formatMessageBody(message: RenderMsg): string {
  const text = (message.content ?? "").trim()
  const attachmentLines = (message.attachments ?? [])
    .map(formatAttachmentSummary)
    .filter(Boolean)
  const pageLines = (message.pages ?? [])
    .map((page) => `[${describePageType(page.type).label}: ${page.title}]`)
  const mediaLines = [...attachmentLines, ...pageLines]

  if (text && mediaLines.length > 0) {
    return `${text}\n${mediaLines.join("\n")}`
  }
  if (text) return text
  if (mediaLines.length > 0) return mediaLines.join("\n")
  return ""
}

function resolveMessageAuthor(
  message: RenderMsg,
  resolveAuthorName?: (userId: string) => string,
): string {
  if (message.authorId) {
    const resolved = resolveAuthorName?.(message.authorId)?.trim()
    if (resolved) return resolved
  }
  const fallback = message.authorName?.trim()
  return fallback || m.community_settings_channels_deleted_user()
}

export function formatSelectedMessagesForCopy(
  messages: readonly RenderMsg[],
  options?: {
    resolveAuthorName?: (userId: string) => string
    formatTime?: (iso: string | undefined) => string
  },
): string {
  if (messages.length === 0) return ""

  if (messages.length === 1) {
    return formatMessageBody(messages[0]!)
  }

  const formatTime = options?.formatTime ?? formatMessageTime
  const blocks: string[] = []
  for (const message of messages) {
    const body = formatMessageBody(message)
    if (!body) continue
    const author = resolveMessageAuthor(message, options?.resolveAuthorName)
    const time = formatTime(message.createdAt).trim()
    const header = time ? `${author} (${time}):` : `${author}:`
    blocks.push(`${header}\n${body}`)
  }
  return blocks.join("\n\n")
}
