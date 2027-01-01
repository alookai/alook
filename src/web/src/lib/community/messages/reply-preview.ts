import { messagePreviewText, truncateMessagePreview, type MessagePreviewInput } from "@alook/shared"
import type { ReplyTarget } from "../models/message"

export function toOptimisticReplyPreview<T extends { text: string }>(reply: T): T {
  return { ...reply, text: truncateMessagePreview(reply.text) }
}

export function toReplyTarget(
  message: MessagePreviewInput & {
    id: string
    seq?: number | null
    authorId?: string | null
    authorName?: string | null
  },
  base?: Partial<ReplyTarget>,
): ReplyTarget {
  return {
    ...base,
    id: message.id,
    ...(message.seq != null ? { seq: message.seq } : {}),
    ...(message.authorId ? { authorId: message.authorId } : {}),
    authorName: message.authorName ?? base?.authorName ?? "",
    text: messagePreviewText(message),
  }
}
