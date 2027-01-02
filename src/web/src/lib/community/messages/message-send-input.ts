import { ATTACHMENT_DISPLAY_MODE_STICKER, COMMUNITY_MEME_ATTACHMENT_TARGET_ID, type CommunityMessagePosted, type MentionType, type CommunityResourceProfile } from "@alook/shared"
import type { Attachment, Msg } from "../models/message"
import type { UploadFileResult } from "../media/attachment-upload"
import { presentMessageAttachment } from "../media/attachment-presentation"
import { rememberLocalSentNonce } from "../analytics/core-message-e2e"
import { attachmentThumbnailUrl, attachmentUrl } from "../storage"

export type ActiveViewGuard = (() => void) & { signal: AbortSignal }

// Derive id-addressed URLs so optimistic and canonical attachment views agree.
export function toAttachmentVm(
  channelId: string,
  a: { id: string; filename: string; contentType: string; size: number; hasThumbnail?: boolean; width?: number; height?: number; displayMode?: "sticker" | null },
  urlOverride?: string,
): Attachment {
  const isSticker = a.displayMode === ATTACHMENT_DISPLAY_MODE_STICKER
  const urlTargetId = isSticker ? COMMUNITY_MEME_ATTACHMENT_TARGET_ID : channelId
  return presentMessageAttachment({
    ...(isSticker ? { id: a.id } : {}),
    name: a.filename, url: urlOverride ?? attachmentUrl(urlTargetId, a.id), contentType: a.contentType, sizeBytes: a.size,
    ...(a.hasThumbnail && !urlOverride ? { thumbnailUrl: attachmentThumbnailUrl(urlTargetId, a.id) } : {}),
    width: a.width, height: a.height,
    ...(a.displayMode != null ? { displayMode: a.displayMode } : {}),
  })
}

export function tempMessageId(): string {
  return `temp_${Date.now()}_${Math.random().toString(36).slice(2)}`
}

// Mint once per logical send. Reuse it on retries so a lost committed response
// cannot create another message.
export function sendNonce(): string {
  const nonce = crypto.randomUUID()
  rememberLocalSentNonce(nonce)
  return nonce
}

export type MessageSendAnalyticsOperation = "message.send" | "decision_card.respond"

export type SendMessageArgs = {
  assertActive?: ActiveViewGuard
  assertCommand?: () => void
  serverId: string | null
  channelId: string
  forumParentChannelId?: string
  content: string
  replyToId?: string
  replyToSeq?: number
  replyTo?: Msg["replyTo"]
  mentionType?: MentionType
  // Send only the attachment IDs; descriptors also feed the optimistic view.
  attachments?: UploadFileResult[]
  page?: { id: string }
  author: { [Field in "id" | "name" | "avatar"]: NonNullable<CommunityResourceProfile[Field]> }
  // Fresh sends omit this; retries pass the failed row's original nonce.
  nonce?: string
  unblockTaskMessageId?: string
  analyticsOperation?: MessageSendAnalyticsOperation
}

// A deduped response reconciles the existing committed message as success;
// it must not trigger another send.
export type SendMessageResult = Pick<CommunityMessagePosted, "message" | "profiles" | "relatedMessages"> & { deduped?: boolean }

export type SendDmMessageArgs = Pick<
  SendMessageArgs,
  "assertActive" | "assertCommand" | "content" | "replyToId" | "replyToSeq" | "replyTo" | "mentionType" | "attachments"
  | "page" | "analyticsOperation"
> & {
  dmId: string
  nonce: string
}

