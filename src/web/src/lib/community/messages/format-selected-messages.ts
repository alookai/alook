import { formatMessageTime } from "@/lib/community/format-time"
import type { Attachment, RenderMsg } from "@/lib/community/models/message"

function formatAttachmentSummary(attachment: Attachment): string {
  const label = attachment.kind === "image" ? "Image" : "File"
  const name = attachment.name?.trim()
  return name ? `[${label}: ${name}]` : `[${label}]`
}

function formatMessageBody(message: RenderMsg): string {
  const text = (message.content ?? "").trim()
  const attachmentLines = (message.attachments ?? [])
    .map(formatAttachmentSummary)
    .filter(Boolean)

  if (text && attachmentLines.length > 0) {
    return `${text}\n${attachmentLines.join("\n")}`
  }
  if (text) return text
  if (attachmentLines.length > 0) return attachmentLines.join("\n")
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
  return fallback || "Deleted user"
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
