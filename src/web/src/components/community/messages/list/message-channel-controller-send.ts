import type { QueryClient } from "@tanstack/react-query"
import type { MentionType } from "@alook/shared"
import type { SendAttachment } from "../composer/composer"
import type { ReplyTarget, Viewer } from "./message-channel-controller-types"
import {
  acceptMessageIntent,
  markOutboxPostFailedIfLive,
  prepareMessageIntent,
} from "@/lib/community/messages/message-send-intent"
import {
  cancelBotReplyTtftForNonce,
  failBotReplyTtftForNonce,
  startBotReplyTtftForNonce,
} from "@/lib/community/analytics/bot-interaction-spans"
import { isAbortError } from "@/lib/errors"
import type { ActiveViewGuard, SendMessageArgs } from "@/lib/community/messages/message-send-input"
import type { MessageStreamScope } from "@/lib/community/messages/message-stream"
import type { AlookPageEmbed } from "@/lib/community/media/open-artifact"
import type { UploadFileArgs, UploadFileResult } from "@/lib/community/media/attachment-upload"
import type { CommunityRuntime } from "@/stores/community/runtime"
import { communityWsEndTyping } from "@/hooks/community/use-community-ws"

type UploadFile = (input: Omit<UploadFileArgs, "target"> & { target: { channelId: string } }) => Promise<UploadFileResult>

type SendMessage = (input: SendMessageArgs & { nonce: string }) => Promise<unknown>

export async function runAcceptedMessageIntent({
  runtime,
  assertActive,
  assertCommand,
  messageScope,
  nonce,
  uploadFileAsync,
  sendMessageAsync,
  channelId,
  forumParentChannelId,
  serverId,
  viewer,
  unblockTaskMessageId,
  onError,
}: {
  runtime: CommunityRuntime
  assertActive?: ActiveViewGuard
  assertCommand: () => void
  messageScope: MessageStreamScope
  nonce: string
  uploadFileAsync: UploadFile
  sendMessageAsync: SendMessage
  channelId: string
  forumParentChannelId?: string
  serverId: string | null
  viewer: Viewer
  unblockTaskMessageId?: string
  onError?: (error: unknown, stage: "before_send" | "send") => void
}) {
  const generation = runtime.lifecycle.get().generation
  const assertOwner = () => {
    assertCommand()
    const state = runtime.lifecycle.get()
    if (!state.active || state.generation !== generation) throw new DOMException("Retired send owner", "AbortError")
  }
  const assert = assertOwner
  const prepared = await prepareMessageIntent({
    runtime,
    scope: messageScope,
    nonce,
    parentChannelId: forumParentChannelId,
    assertOwner,
    assertActive,
    assertCommand,
    uploadFileAsync,
    target: { channelId },
  })
  if (!prepared.ok) {
    if (isAbortError(prepared.error)) cancelBotReplyTtftForNonce(nonce)
    else failBotReplyTtftForNonce(nonce, prepared.error)
    onError?.(prepared.error, "before_send")
    return
  }
  const { payload, attachments: uploadedAttachments } = prepared

  try {
    assert()
  } catch (error) {
    cancelBotReplyTtftForNonce(nonce)
    markOutboxPostFailedIfLive(runtime, messageScope, nonce, forumParentChannelId)
    onError?.(error, "before_send")
    return
  }
  const attachedPage = payload.message.pages?.[0]
  try {
    await sendMessageAsync({
      assertActive,
      assertCommand,
      serverId,
      channelId,
      forumParentChannelId,
      content: payload.message.content ?? "",
      replyToId: payload.message.replyTo?.id,
      ...(payload.message.replyTo?.seq != null ? { replyToSeq: payload.message.replyTo.seq } : {}),
      mentionType: payload.mentionType,
      attachments: uploadedAttachments,
      ...(attachedPage ? { page: { id: attachedPage.id } } : {}),
      nonce,
      author: viewer,
      ...(unblockTaskMessageId ? { unblockTaskMessageId } : {}),
      ...(payload.analyticsOperation ? { analyticsOperation: payload.analyticsOperation } : {}),
    })
  } catch (error) {
    if (isAbortError(error)) cancelBotReplyTtftForNonce(nonce)
    else failBotReplyTtftForNonce(nonce, error)
    onError?.(error, "send")
    return
  }
}

export function acceptChannelMessage({
  runtime,
  queryClient,
  markdown,
  attachments,
  page,
  mentionType,
  messageScope,
  viewer,
  replyTo,
  nonce: requestedNonce,
  analyticsOperation,
  runAcceptedIntent,
  channelId,
  clearReply,
}: {
  runtime: CommunityRuntime
  queryClient?: QueryClient
  markdown: string
  attachments?: SendAttachment[]
  page?: AlookPageEmbed
  mentionType?: MentionType
  messageScope: MessageStreamScope
  viewer: Viewer
  replyTo: ReplyTarget | null
  nonce?: string
  analyticsOperation?: SendMessageArgs["analyticsOperation"]
  runAcceptedIntent: (nonce: string) => Promise<void>
  channelId: string
  clearReply?: () => void
}): boolean {
  const nonce = acceptMessageIntent(runtime, messageScope, {
    content: markdown,
    attachments,
    ...(page ? { page } : {}),
    mentionType,
    author: viewer,
    replyTo: replyTo ?? undefined,
    nonce: requestedNonce,
    analyticsOperation,
  })
  if (nonce === undefined) return false
  startBotReplyTtftForNonce(queryClient, messageScope, nonce, {
    content: markdown,
    authorId: viewer.id,
    replyToAuthorId: replyTo?.authorId,
  })
  void runAcceptedIntent(nonce)
  communityWsEndTyping(runtime, { channelId })
  clearReply?.()
  return true
}
