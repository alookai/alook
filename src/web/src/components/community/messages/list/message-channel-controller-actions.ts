import * as m from "#paraglide/messages"
import { deriveThreadName } from "@alook/shared"
import { toReplyTarget } from "@/lib/community/messages/reply-preview"
import { toast } from "sonner"
import { failAnalyticsTimer, startAnalyticsTimer } from "@/lib/analytics-foundation"
import { toastApiError } from "@/lib/api/client"
import { copyTextToClipboard } from "@/lib/clipboard"
import { triggerMobileHaptic } from "@/lib/mobile-haptics"
import {
  buildTextSelectionQuote,
  type ComposerQuoteInput,
} from "@/lib/community/messages/message-selection-quote"
import type { FileAttachment, ImagePreview, Msg } from "@/lib/community/models/message"
import type { CommunityRuntime } from "@/stores/community/runtime"
import { isAbortError, type FeatureErrorMap } from "@/lib/errors"
import type { ActiveViewGuard } from "@/lib/community/messages/message-send-input"
import type { MessageStreamScope } from "@/lib/community/messages/message-stream"
import type {
  MessageActions,
  MessageUiHandlers,
  ReplyTarget,
} from "./message-channel-controller-types"

type MutationOptions = {
  onSuccess?: () => void
  onError?: (error: unknown) => void
  onSettled?: () => void
}
function current(assert: () => void) { try { assert(); return true } catch { return false } }

export type MessageActionContext = {
  messageIds: readonly string[]
  pinnedIds: Set<string>
  channelName: string
  uiHandlers: MessageUiHandlers
  onOpenThread?: (threadId: string) => void
  onOpenPinned?: () => void
}

const MESSAGE_DELETE_ERROR_MAP: FeatureErrorMap = {
  system_message_delete_forbidden: () => m.community_messages_err_system_delete_forbidden(),
  message_delete_forbidden: () => m.community_messages_err_delete_forbidden(),
}

export function createMessageActions({
  runtime,
  actionContext,
  getMessage,
  captureView,
  serverId,
  channelId,
  viewerUserId,
  setReplyTo,
  onInsertQuote,
  resolveQuoteSourceRef,
  toggleReactionApi,
  addReactionApi,
  unpinMessageMutate,
  pinMessageMutate,
  toggleMark,
  createThreadAsync,
  deleteMessageAsync,
  messageScope,
  runAcceptedIntent,
}: {
  runtime: CommunityRuntime
  actionContext: { get: () => MessageActionContext }
  getMessage: (id: string) => Msg | undefined
  captureView: () => ActiveViewGuard
  serverId: string | null
  channelId: string
  viewerUserId: string
  setReplyTo: (reply: ReplyTarget) => void
  onInsertQuote?: (quote: ComposerQuoteInput) => void
  resolveQuoteSourceRef?: (seq?: number) => string | null
  toggleReactionApi: (input: {
    serverId?: string
    channelId?: string
    dmId?: string
    messageId: string
    emoji: string
    userId: string
    assertActive?: ActiveViewGuard
  }) => void
  addReactionApi: (input: {
    serverId?: string
    channelId?: string
    dmId?: string
    messageId: string
    emoji: string
    userId: string
    assertActive?: ActiveViewGuard
  }) => void
  unpinMessageMutate: (
    input: { channelId: string; messageId: string; assertActive?: ActiveViewGuard },
    options?: MutationOptions,
  ) => void
  pinMessageMutate: (
    input: { channelId: string; messageId: string; assertActive?: ActiveViewGuard },
    options?: MutationOptions,
  ) => void
  toggleMark: (channelId: string, messageId: string, assertActive?: ActiveViewGuard) => void
  createThreadAsync: (input: {
    serverId: string | null
    channelId: string
    messageId: string
    name: string
    assertActive?: ActiveViewGuard
  }) => Promise<{ id: string }>
  deleteMessageAsync: (input: {
    channelId: string
    messageId: string
    wasPinned?: boolean
    assertActive?: ActiveViewGuard
  }) => Promise<void>
  messageScope: MessageStreamScope
  runAcceptedIntent: (nonce: string) => Promise<void>
}): MessageActions {
  const unpinningIds = new Set<string>()
  const unpinMessage = (id: string) => {
    const original = captureView()
    original()
    if (!actionContext.get().pinnedIds.has(id) || unpinningIds.has(id)) return
    unpinningIds.add(id)
    try {
      unpinMessageMutate({ channelId, messageId: id, assertActive: original }, {
        onSuccess: () => { if (current(original)) toast(m.community_messages_toast_unpinned()) },
        onError: (error) => toastApiError(error, m.community_messages_toast_unpin_failed(), original),
        onSettled: () => { unpinningIds.delete(id) },
      })
    } catch (error) {
      unpinningIds.delete(id)
      throw error
    }
  }
  return {
    onToggleReaction: (id, emoji) => (
      serverId
        ? toggleReactionApi({ serverId, channelId, messageId: id, emoji, userId: viewerUserId, assertActive: captureView() })
        : toggleReactionApi({ dmId: channelId, messageId: id, emoji, userId: viewerUserId, assertActive: captureView() })
    ),
    onReact: (id, emoji) => (
      serverId
        ? addReactionApi({ serverId, channelId, messageId: id, emoji, userId: viewerUserId, assertActive: captureView() })
        : addReactionApi({ dmId: channelId, messageId: id, emoji, userId: viewerUserId, assertActive: captureView() })
    ),
    onReply: (id) => {
      captureView()()
      const message = getMessage(id)
      if (message) setReplyTo(toReplyTarget(message))
    },
    onQuote: (id, quotedText) => {
      captureView()()
      const message = getMessage(id)
      if (!message || message.failed) return
      const sourceRef = resolveQuoteSourceRef?.(message.seq) ?? null
      const quote = buildTextSelectionQuote(message.id, quotedText, undefined, {
        sourceRef,
        sourceSeq: message.seq ?? null,
        sourceChannelId: channelId,
      })
      if (quote) onInsertQuote?.(quote)
    },
    onQuoteBlock: (id, block) => {
      captureView()()
      const message = getMessage(id)
      if (!message || message.failed) return
      const sourceRef = resolveQuoteSourceRef?.(message.seq) ?? null
      onInsertQuote?.({
        messageId: message.id,
        kind: block.kind,
        preview: block.preview,
        quotedText: block.quotedText,
        ...(sourceRef ? { sourceRef } : {}),
        ...(typeof message.seq === "number" && message.seq >= 1 ? { sourceSeq: message.seq } : {}),
        sourceChannelId: channelId,
      })
    },
    onPin: (id) => {
      const original = captureView(), context = actionContext.get()
      original()
      if (context.pinnedIds.has(id)) {
        unpinMessage(id)
        return
      }
      pinMessageMutate({ channelId, messageId: id, assertActive: original }, {
        onSuccess: () => {
          if (!current(original)) return
          toast(m.community_messages_toast_pinned())
          context.onOpenPinned?.()
        },
        onError: (error) => toastApiError(error, m.community_messages_toast_pin_failed(), original),
      })
    },
    onUnpin: unpinMessage,
    onMark: (id) => toggleMark(channelId, id, captureView()),
    onCreateThread: async (id) => {
      const original = captureView(), context = actionContext.get()
      original()
      const message = getMessage(id)
      const name = deriveThreadName(message, context.channelName)
      const timerToken = startAnalyticsTimer("nav", "thread.open", { surface: "create" })
      try {
        const data = await createThreadAsync({ serverId, channelId, messageId: id, name, assertActive: original })
        original()
        actionContext.get().onOpenThread?.(data.id)
      } catch (error) {
        failAnalyticsTimer("nav", error, timerToken)
        toastApiError(error, m.community_channels_dm_create_thread_failed(), original)
      }
    },
    onCopy: (id, selectedText) => {
      void (async () => {
        const original = captureView()
        original()
        const message = getMessage(id)
        if (!message) return
        const content = selectedText ?? message.content ?? ""
        if (!content) return
        try {
          await copyTextToClipboard(content)
          original()
          triggerMobileHaptic("success")
          toast(m.tools_shell_copied_sr())
        } catch (error) {
          if (!isAbortError(error)) toastApiError(error, m.community_messages_toast_copy_failed(), original)
        }
      })()
    },
    onDelete: async (id) => {
      const original = captureView(), context = actionContext.get()
      original()
      try {
        await deleteMessageAsync({
          channelId,
          messageId: id,
          wasPinned: context.pinnedIds.has(id),
          assertActive: original,
        })
        if (current(original)) toast(m.community_schedule_source_deleted_badge())
      } catch (error) {
        if (!isAbortError(error)) {
          toastApiError(error, m.community_channels_dm_delete_message_failed(), {
            assertActive: original,
            map: MESSAGE_DELETE_ERROR_MAP,
          })
        }
        throw error
      }
    },
    onRetry: (id) => {
      captureView()()
      const message = getMessage(id)
      if (!message?.clientNonce) return
      runtime.messageStream.actions.dispatch(messageScope, {
        type: "retry",
        nonce: message.clientNonce,
      })
      void runAcceptedIntent(message.clientNonce)
    },
    onDismiss: (id) => {
      captureView()()
      const message = getMessage(id)
      if (!message?.clientNonce) return
      runtime.messageStream.actions.dispatch(messageScope, {
        type: "dismissFailed",
        nonce: message.clientNonce,
      })
    },
    onPreviewImage: (image: ImagePreview) => { captureView()(); actionContext.get().uiHandlers.previewImage?.(image) },
    onPreviewAttachment: (attachment: FileAttachment) => { captureView()(); actionContext.get().uiHandlers.previewAttachment?.(attachment) },
  }
}
