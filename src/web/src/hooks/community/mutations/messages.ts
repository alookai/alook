"use client"
import { type ActiveViewGuard, type SendMessageArgs, type SendMessageResult, type SendDmMessageArgs } from "@/lib/community/messages/message-send-input"
import { completeCommunityPublication } from "@/lib/community-db/sync"

import { CommunityChannelResourceSchema, type CommunityChannelResource, type MentionType } from "@alook/shared"
import { buildAttachmentUploadFormData, type UploadFileResult } from "@/lib/community/media/attachment-upload"
import type { SendAttachment } from "@/lib/community/models/message"

import { measureAnalyticsOperation, trackAnalyticsEvent } from "@/lib/analytics-foundation"
import { captureFirstHumanMessage } from "@/lib/product-analytics"
import type { FirstHumanMessageConversationType } from "@/lib/product-analytics-contract"

import { useNativeMutationFacade } from "@/hooks/use-native-mutation-facade"

import { useCallback, useMemo } from "react"

import { useCommunityMutationOrigin } from "../community-origin"
import { getCommunityRuntime } from "@/stores/community/runtime"

import { useMutation, useQueryClient, type QueryClient } from "@tanstack/react-query"
import { toast } from "sonner"
import { toastApiError } from "@/lib/api/client"
import { ApiError, isAbortError } from "@/lib/errors"
import { communityKeys } from "@/lib/query-keys"
import { applySoftDeletedMessageToDb, captureCommunityLiveSnapshotToken, publishCommunityMessages, publishCommunityCreatedChannel } from "@/lib/community-db/sync"
import { seedEmptyCreatedThreadEntry } from "@/lib/community/navigation/conversation-entry"
import { applyChildThreadDeleteClientEffects } from "@/lib/community/ws/channel-scope-projection"
import { appendContiguousTailMessageToWindow } from "@/lib/community/messages/message-reconcile"
import {
  projectPostedMessage,
  type PostedMessage,
} from "@/lib/community/messages/message-wire"

import type { CanonicalMessage, MessageStreamScope } from "@/lib/community/messages/message-stream"

import {
  getForumSidebarBase,
  hasForumSidebarThread,
  invalidateForumSidebarBaseExact,
  isForumSidebarParent,
  patchForumSidebarActivityExact,
} from "@/hooks/community/use-forum-sidebar-threads"
import { isBlocked } from "@alook/shared"
import { reconcileAccountReadState } from "@/lib/community/ws/read-state-reconciliation"
import { reconcileAccountAttention } from "@/hooks/community/use-account-attention"
import {
  clearNativeSystemNotificationsForViewer,
  type RequestNativeConversationDismissal,
} from "@/hooks/community/use-native-system-notifications"

import {
  clearAttentionOptimistically,
  commitAttentionOptimisticSnapshot,
  commitConfirmedAttentionScopeRead,
  commitDecisionCardRespondedOptimistically,
  markDecisionCardDismissedOptimistically,
  markDecisionCardRespondedOptimistically,
  removeAttentionItemsOptimistically,
  restoreAttentionOptimisticDomains,
  restoreAttentionOptimisticSnapshot,
  restoreDecisionCardDismissedOptimistically,
  restoreDecisionCardRespondedOptimistically,
  type AttentionDomain,
  type AttentionIntent,
  type AttentionScopeOptimisticSnapshot,
  type DecisionCardDismissOptimisticSnapshot,
  type DecisionCardResponderOptimisticSnapshot,
} from "@/lib/community-db/sync"
import { beginOptimisticInboxReplyClear } from "@/hooks/community/inbox-read-reservation"
import { runWithAutoReloadBlocker } from "@/lib/service-worker/auto-reload-guard"

function sendMessageScope(input: SendMessageArgs | SendDmMessageArgs): MessageStreamScope {
  if ("dmId" in input) return { kind: "dm", id: input.dmId }
  return input.serverId === null
    ? { kind: "dm", id: input.channelId }
    : { kind: "channel", id: input.channelId, serverId: input.serverId }
}

export function resolveMessageConversationType(
  registry: ReturnType<typeof useCommunityMutationOrigin>["registry"],
  channelId: string,
  serverId?: string | null,
  forumParentChannelId?: string,
): FirstHumanMessageConversationType {
  if (serverId === null) return "dm"
  if (forumParentChannelId) return "thread"
  const channel = registry?.collections.channels.get(channelId)
  if (channel) {
    if (channel.type === "dm" || channel.type === "group_dm" || !channel.serverId) return "dm"
    if (channel.type === "thread" || channel.type === "forum") return "thread"
    return "channel"
  }
  const scope = registry?.collections.attentionScopes.get(channelId)
  if (scope) {
    if (scope.kind === "work_thread") return "workbench"
    if (!scope.serverId) return "dm"
    return scope.parentChannelId ? "thread" : "channel"
  }
  return serverId ? "channel" : "dm"
}

export function getConfirmedSentMessage(
  error: unknown,
  origin: ReturnType<typeof useCommunityMutationOrigin>,
  original: ReturnType<ReturnType<typeof useCommunityMutationOrigin>["begin"]>["token"],
  channelId: string,
  nonce: string,
  assertActive?: ActiveViewGuard,
  assertCommand?: () => void,
): CanonicalMessage | undefined {
  if (isAbortError(error) || (error instanceof ApiError && error.status !== 0 && (error.status < 500 || error.status >= 600))) return
  try { origin.assert(original); (assertCommand ?? assertActive)?.() } catch { return }
  if (!original.viewerId || !nonce || nonce.startsWith("srv:")) return
  for (const message of origin.registry!.collections.messages.values()) {
    if (message.channelId === channelId && message.authorId === original.viewerId && message.clientNonce === nonce
      && typeof message.id === "string" && message.id.length > 0
      && typeof message.seq === "number" && Number.isSafeInteger(message.seq) && message.seq > 0) return message as CanonicalMessage
  }
}

function postedMessageForIntent(message: PostedMessage, nonce: string, channelId: string) {
  return projectPostedMessage(message, nonce, channelId)
}

const scopedSendTails = new WeakMap<QueryClient, Map<string, Promise<void>>>()

function runScopedSendFifo<T>(
  queryClient: QueryClient,
  scopeId: string,
  signal: AbortSignal | undefined,
  task: () => Promise<T>,
): Promise<T> {
  let tails = scopedSendTails.get(queryClient)
  if (!tails) {
    tails = new Map()
    scopedSendTails.set(queryClient, tails)
  }
  const previous = tails.get(scopeId)
  let release!: () => void
  const current = new Promise<void>((resolve) => {
    release = resolve
  })
  tails.set(scopeId, current)
  const finish = () => {
    release()
    if (tails.get(scopeId) === current) tails.delete(scopeId)
  }
  const run = async () => {
    let previousSettled = !previous
    try {
      if (previous) {
        if (signal) {
          if (signal.aborted) throw new DOMException("Aborted", "AbortError")
          await new Promise<void>((resolve, reject) => {
            const onAbort = () => reject(new DOMException("Aborted", "AbortError"))
            signal.addEventListener("abort", onAbort, { once: true })
            void previous.then(() => {
              signal.removeEventListener("abort", onAbort)
              resolve()
            })
          })
        } else {
          await previous
        }
        previousSettled = true
      }
      return await task()
    } finally {
      if (previousSettled) finish()
      else void previous!.finally(finish)
    }
  }
  return run()
}

function useSendScopedMessage<Args extends SendMessageArgs | SendDmMessageArgs>(_kind: MessageStreamScope["kind"]) {
  const origin = useCommunityMutationOrigin()
  const queryClient = useQueryClient()
  type Intent = Args & { original: ReturnType<typeof origin.begin>["token"] }
  const native = useMutation<SendMessageResult, Error, Intent>({
    mutationFn: async (args) => {
      const { content, replyToId, replyTo, attachments, nonce, original: token, assertActive, assertCommand } = args
      origin.assert(token); (assertCommand ?? assertActive)?.()
      const scope = sendMessageScope(args)
      const signal = assertCommand ? undefined : assertActive?.signal
      return runScopedSendFifo(queryClient, scope.id, signal, async () => {
        origin.assert(token); (assertCommand ?? assertActive)?.()
        const result = await measureAnalyticsOperation(
          "message.send",
          () => origin.request<SendMessageResult>(token, `/api/community/channels/${scope.id}/messages`, {
            method: "POST", signal, assertActive: assertCommand ?? assertActive,
            body: JSON.stringify({ content, replyToId: replyTo?.id ?? replyToId,
              mentionType: args.mentionType,
              attachments: attachments?.map((attachment) => attachment.id), nonce }),
          }),
          { surface: scope.kind },
        )
        await origin.registry!.collections.messages.preload()
        origin.assert(token); (assertCommand ?? assertActive)?.()
        const message = postedMessageForIntent(result.message, nonce ?? "", scope.id)
        await publishCommunityMessages(queryClient, { channelId: scope.id, profiles: result.profiles,
          messages: [message], relatedMessages: result.relatedMessages,
          proof: { token, ...(scope.kind === "channel" && !assertCommand ? { signal: assertActive?.signal } : {}) } })
        appendContiguousTailMessageToWindow(queryClient, scope.id, message)
        return result
      })
    },
    onError: (error, args) => {
      try { origin.assert(args.original); args.assertCommand?.() } catch { return }
      const scope = sendMessageScope(args)
      const stream = getCommunityRuntime(queryClient).messageStream.actions
      const nonce = args.nonce ?? ""
      if (scope.kind === "dm" && error instanceof ApiError && error.status === 403 && isBlocked(error.message)) {
        stream.dispatch(scope, { type: "terminalReject", nonce })
        try { args.assertActive?.() } catch { return }
        toast("You cannot send messages to this user")
        return
      }
      const confirmed = getConfirmedSentMessage(error, origin, args.original, scope.id, nonce, args.assertActive, args.assertCommand)
      if (confirmed) {
        appendContiguousTailMessageToWindow(queryClient, scope.id, confirmed)
        stream.dispatch(scope, { type: "wsMessage", message: confirmed })
        return
      }
      if (scope.kind === "dm" || args.nonce) stream.dispatch(scope, { type: "postFail", nonce })
      try { args.assertActive?.() } catch { return }
      if (isAbortError(error)) return
      if (error instanceof ApiError && error.status === 429) toast.error("You're sending messages too quickly — wait a moment and try again.")
      else toastApiError(error, "Failed to send message", () => { origin.assert(args.original); args.assertActive?.() })
    },
    onSuccess: async (data, args) => {
      try { origin.assert(args.original); args.assertCommand?.() } catch { return }
      const authorId = "serverId" in args ? args.author.id : (data.message.authorId ?? args.original.viewerId)
      if (authorId) {
        const conversationType: FirstHumanMessageConversationType = "dmId" in args
          ? "dm"
          : resolveMessageConversationType(origin.registry, args.channelId, args.serverId, args.forumParentChannelId)
        captureFirstHumanMessage(
          authorId,
          conversationType,
          () => origin.assert(args.original),
        )
      }
      const forumServerId = "serverId" in args ? args.serverId : null
      if (
        forumServerId && "forumParentChannelId" in args && args.forumParentChannelId &&
        isForumSidebarParent(queryClient, forumServerId, args.forumParentChannelId)
      ) {
        const canonical = hasForumSidebarThread(
          getForumSidebarBase(queryClient, forumServerId),
          args.channelId,
        )
        await completeCommunityPublication(queryClient, () => patchForumSidebarActivityExact(
          queryClient,
          forumServerId,
          args.channelId,
          args.forumParentChannelId!,
          data.message.createdAt,
        ))
        if (!canonical) {
          void invalidateForumSidebarBaseExact(queryClient, forumServerId)
        }
      }
      const scope = sendMessageScope(args)
      const nonce = args.nonce ?? ""
      if (scope.kind === "dm" || args.nonce) getCommunityRuntime(queryClient).messageStream.actions.dispatch(scope, {
        type: "postAck", nonce, message: postedMessageForIntent(data.message, nonce, scope.id),
      })
    },
  })
  const capture = useCallback((input: Args): Intent => { (input.assertCommand ?? input.assertActive)?.(); return { ...input, original: input.assertCommand ? captureCommunityLiveSnapshotToken(queryClient, sendMessageScope(input).id) : origin.begin().token } }, [origin, queryClient])
  const assertCurrent = useCallback((args: Intent) => { origin.assert(args.original); args.assertActive?.() }, [origin])
  return useNativeMutationFacade(native, capture, assertCurrent)
}

export function useSendMessage() {
  return useSendScopedMessage<SendMessageArgs>("channel")
}

export function useSendDmMessage() {
  return useSendScopedMessage<SendDmMessageArgs>("dm")
}

export type SubmitInboxDecisionCardArgs = {
  channelId: string
  messageId: string
  content: string
  nonce: string
  toastMessage?: string
}

export function useSubmitInboxDecisionCard() {
  const origin = useCommunityMutationOrigin()
  const queryClient = useQueryClient()
  type Original = ReturnType<typeof origin.begin>["token"]
  type Context = {
    attentionSnapshot?: AttentionIntent
    messageResponderSnapshot?: DecisionCardResponderOptimisticSnapshot
    conversationType?: FirstHumanMessageConversationType
  }
  const mutation = useMutation<
    { replyToId: string | null },
    Error,
    { input: SubmitInboxDecisionCardArgs; original: Original },
    Context
  >({
    mutationFn: ({ input: { channelId, messageId, content, nonce }, original }) => runWithAutoReloadBlocker(async () => {
      origin.assert(original)
      const result = await origin.request<SendMessageResult>(
        original,
        `/api/community/channels/${channelId}/messages`,
        {
          method: "POST",
          body: JSON.stringify({
            content,
            replyToId: messageId,
            nonce,
            preserveReadState: true,
          }),
        },
      )
      await origin.registry!.collections.messages.preload()
      origin.assert(original)
      const message = postedMessageForIntent(result.message, nonce, channelId)
      await publishCommunityMessages(queryClient, {
        channelId,
        profiles: result.profiles,
        messages: [message],
        relatedMessages: result.relatedMessages,
        proof: { token: original },
      })
      appendContiguousTailMessageToWindow(queryClient, channelId, message)
      return { replyToId: result.message.replyToId ?? null }
    }),
    onMutate: async ({ input: { channelId, messageId }, original }) => {
      const registry = origin.registry
      await registry?.ready
      origin.assert(original)
      await Promise.all([
        registry!.collections.attentionScopes.preload(),
        registry!.collections.attentionItems.preload(),
        registry!.collections.messages.preload(),
      ])
      origin.assert(original)
      const conversationType = resolveMessageConversationType(registry, channelId)
      const attentionSnapshot = registry
        ? removeAttentionItemsOptimistically(
            registry,
            (item) => item.kind === "question" && item.messageId === messageId,
          )
        : undefined
      const messageResponderSnapshot = registry && original.viewerId
        ? markDecisionCardRespondedOptimistically(registry, messageId, original.viewerId)
        : undefined
      return { attentionSnapshot, messageResponderSnapshot, conversationType }
    },
    onSuccess: async (data, { input: { channelId, messageId, toastMessage }, original }, context) => {
      const registry = origin.registry
      if (data.replyToId !== messageId) {
        if (registry && context?.attentionSnapshot) {
          restoreAttentionOptimisticSnapshot(registry, context.attentionSnapshot)
        }
        if (registry && context?.messageResponderSnapshot) {
          restoreDecisionCardRespondedOptimistically(registry, context.messageResponderSnapshot)
        }
        return
      }
      try { origin.assert(original) } catch {
        if (registry && context?.messageResponderSnapshot) {
          commitDecisionCardRespondedOptimistically(registry, context.messageResponderSnapshot)
        }
        return
      }
      captureFirstHumanMessage(
        original.viewerId,
        context?.conversationType ?? resolveMessageConversationType(registry, channelId),
        () => origin.assert(original),
      )
      trackAnalyticsEvent({ kind: "feature", name: "feature.use", surface: "inbox", target: "decision_card" })
      if (registry) {
        if (context?.messageResponderSnapshot) {
          commitDecisionCardRespondedOptimistically(registry, context.messageResponderSnapshot)
        }
        const snapshot = context?.attentionSnapshot ?? removeAttentionItemsOptimistically(
          registry,
          (item) => item.kind === "question" && item.messageId === messageId,
        )
        await commitAttentionOptimisticSnapshot(registry, snapshot)
        void reconcileAccountReadState(queryClient).catch(() => undefined)
        void reconcileAccountAttention(registry).catch(() => undefined)
      }
      toast(toastMessage ?? "Answer sent")
    },
    onError: (err, { original }, context) => {
      const registry = origin.registry
      if (registry && context?.attentionSnapshot) {
        restoreAttentionOptimisticSnapshot(registry, context.attentionSnapshot)
      }
      if (registry && context?.messageResponderSnapshot) {
        restoreDecisionCardRespondedOptimistically(registry, context.messageResponderSnapshot)
      }
      try { origin.assert(original) } catch { return }
      if (isAbortError(err)) return
      if (registry) void reconcileAccountAttention(registry).catch(() => undefined)
      toastApiError(err, "Failed to send answer")
    },
  })
  return {
    ...mutation,
    mutate: (
      input: SubmitInboxDecisionCardArgs,
      options?: Parameters<typeof mutation.mutate>[1],
    ) => mutation.mutate({ input, original: origin.begin().token }, options),
    mutateAsync: (
      input: SubmitInboxDecisionCardArgs,
      options?: Parameters<typeof mutation.mutateAsync>[1],
    ) => mutation.mutateAsync({ input, original: origin.begin().token }, options),
  }
}

export type ReplyInboxChannelArgs = {
  channelId: string
  content: string
  nonce: string
  replyToId?: string
  mentionType?: MentionType
  attachments?: SendAttachment[]
}

export function useReplyInboxChannel(dismissConversation?: RequestNativeConversationDismissal) {
  const origin = useCommunityMutationOrigin()
  const queryClient = useQueryClient()
  type Original = ReturnType<typeof origin.begin>["token"]
  type Context = {
    attentionSnapshot?: AttentionScopeOptimisticSnapshot
    conversationType?: FirstHumanMessageConversationType
  }
  const mutation = useMutation<
    { id: string; seq: number },
    Error,
    { input: ReplyInboxChannelArgs; original: Original },
    Context
  >({
    mutationFn: ({ input: { channelId, content, nonce, replyToId, mentionType, attachments }, original }) => runWithAutoReloadBlocker(async () => {
      origin.assert(original)
      return runScopedSendFifo(queryClient, channelId, undefined, async () => {
        origin.assert(original)
        let uploadedIds: string[] | undefined
        if (attachments && attachments.length > 0) {
          const uploadPath = `/api/community/channels/${encodeURIComponent(channelId)}/attachments`
          const uploads = await Promise.all(
            attachments.map((attachment) => (
              origin.request<UploadFileResult>(original, uploadPath, {
                method: "POST",
                body: buildAttachmentUploadFormData({
                  file: attachment.file,
                  thumbnailBlob: attachment.thumbnailBlob,
                  width: attachment.width,
                  height: attachment.height,
                  ...(attachment.displayMode != null ? { displayMode: attachment.displayMode } : {}),
                }),
              })
            )),
          )
          origin.assert(original)
          uploadedIds = uploads.map((upload) => upload.id)
        }
        const result = await origin.request<SendMessageResult>(
          original,
          `/api/community/channels/${encodeURIComponent(channelId)}/messages`,
          {
            method: "POST",
            body: JSON.stringify({
              content,
              nonce,
              ...(replyToId ? { replyToId } : {}),
              ...(mentionType ? { mentionType } : {}),
              ...(uploadedIds ? { attachments: uploadedIds } : {}),
            }),
          },
        )
        await origin.registry!.collections.messages.preload()
        origin.assert(original)
        const message = postedMessageForIntent(result.message, nonce, channelId)
        await publishCommunityMessages(queryClient, {
          channelId,
          profiles: result.profiles,
          messages: [message],
          relatedMessages: result.relatedMessages,
          proof: { token: original },
        })
        appendContiguousTailMessageToWindow(queryClient, channelId, message)
        return { id: result.message.id, seq: result.message.seq ?? 0 }
      })
    }),
    onMutate: async ({ input: { channelId }, original }) => {
      const registry = origin.registry
      await registry?.ready
      origin.assert(original)
      if (!registry) return {}
      await Promise.all([
        registry.collections.attentionScopes.preload(),
        registry.collections.attentionItems.preload(),
        registry.collections.messages.preload(),
      ])
      origin.assert(original)
      const conversationType = resolveMessageConversationType(registry, channelId)
      const attentionSnapshot = beginOptimisticInboxReplyClear(registry, channelId)
      return { attentionSnapshot, conversationType }
    },
    onSuccess: async (data, { input: { channelId }, original }, context) => {
      const registry = origin.registry
      try { origin.assert(original) } catch {
        if (registry && context?.attentionSnapshot) {
          void commitAttentionOptimisticSnapshot(registry, context.attentionSnapshot)
        }
        return
      }
      captureFirstHumanMessage(
        original.viewerId,
        context?.conversationType ?? resolveMessageConversationType(registry, channelId),
        () => origin.assert(original),
      )
      if (registry) {
        if (context?.attentionSnapshot) {
          await commitAttentionOptimisticSnapshot(registry, context.attentionSnapshot)
        }
        if (data.seq > (context?.attentionSnapshot?.targetSeq ?? 0)) {
          await commitConfirmedAttentionScopeRead(registry, channelId, data.seq)
        }
        if (data.seq > 0 && dismissConversation && registry.accountId) {
          const channel = registry.collections.channels.get(channelId)
          const remaining = registry.collections.attentionScopes.get(channelId)
          if (channel && Math.max(remaining?.lastUnreadSeq ?? 0, remaining?.lastAttentionSeq ?? 0) <= data.seq) {
            if (channel.type === "dm" || channel.type === "group_dm" || !channel.serverId) dismissConversation(registry.accountId, { kind: "dm", channelId })
            else if (channel.serverId) dismissConversation(registry.accountId, { kind: "server", serverId: channel.serverId, channelId })
          }
        }
        void reconcileAccountReadState(queryClient).catch(() => undefined)
        void reconcileAccountAttention(registry).catch(() => undefined)
      }
      toast("Reply sent")
    },
    onError: (err, { input: { channelId, nonce }, original }, context) => {
      const registry = origin.registry
      const confirmed = getConfirmedSentMessage(err, origin, original, channelId, nonce)
      if (confirmed) {
        appendContiguousTailMessageToWindow(queryClient, channelId, confirmed)
        if (registry) {
          if (context?.attentionSnapshot) {
            void commitAttentionOptimisticSnapshot(registry, context.attentionSnapshot)
          }
          if (typeof confirmed.seq === "number" && confirmed.seq > (context?.attentionSnapshot?.targetSeq ?? 0)) {
            void commitConfirmedAttentionScopeRead(registry, channelId, confirmed.seq)
          }
          void reconcileAccountReadState(queryClient).catch(() => undefined)
          void reconcileAccountAttention(registry).catch(() => undefined)
        }
        return
      }
      if (registry && context?.attentionSnapshot) {
        restoreAttentionOptimisticSnapshot(registry, context.attentionSnapshot)
      }
      try { origin.assert(original) } catch { return }
      if (isAbortError(err)) return
      if (registry) void reconcileAccountAttention(registry).catch(() => undefined)
      if (err instanceof ApiError && err.status === 429) {
        toast.error("You're sending messages too quickly — wait a moment and try again.")
      } else {
        toastApiError(err, "Failed to send reply")
      }
    },
  })
  return {
    ...mutation,
    mutate: (
      input: ReplyInboxChannelArgs,
      options?: Parameters<typeof mutation.mutate>[1],
    ) => mutation.mutate({ input, original: origin.begin().token }, options),
    mutateAsync: (
      input: ReplyInboxChannelArgs,
      options?: Parameters<typeof mutation.mutateAsync>[1],
    ) => mutation.mutateAsync({ input, original: origin.begin().token }, options),
  }
}

export type DismissInboxTodoArgs = { messageId: string }

export function useDismissInboxTodo() {
  const origin = useCommunityMutationOrigin()
  type Original = ReturnType<typeof origin.begin>["token"]
  const mutation = useMutation<
    { revision: number },
    Error,
    { input: DismissInboxTodoArgs; original: Original },
    { attentionSnapshot?: AttentionIntent; messageDismissSnapshot?: DecisionCardDismissOptimisticSnapshot }
  >({
    scope: { id: "community-todo-dismiss" },
    mutationFn: async ({ input: { messageId }, original }) => {
      return origin.request<{ revision: number }>(
        original,
        `/api/community/users/me/inbox/todos/${encodeURIComponent(messageId)}`,
        { method: "DELETE" },
      )
    },
    onMutate: async ({ input: { messageId }, original }) => {
      const registry = origin.registry
      await registry?.ready
      origin.assert(original)
      await Promise.all([
        registry!.collections.attentionScopes.preload(),
        registry!.collections.attentionItems.preload(),
        registry!.collections.messages.preload(),
      ])
      origin.assert(original)
      const attentionSnapshot = registry
        ? removeAttentionItemsOptimistically(
            registry,
            (item) => item.kind === "question" && item.messageId === messageId,
          )
        : undefined
      const messageDismissSnapshot = markDecisionCardDismissedOptimistically(registry!, messageId)
      return { attentionSnapshot, messageDismissSnapshot }
    },
    onSuccess: async (_result, { original }, context) => {
      origin.assert(original)
      const registry = origin.registry
      if (registry && context.attentionSnapshot) {
        await commitAttentionOptimisticSnapshot(registry, context.attentionSnapshot)
        origin.assert(original)
        void reconcileAccountAttention(registry).catch(() => undefined)
      }
    },
    onError: (err, { original }, ctx) => {
      const registry = origin.registry
      if (registry && ctx?.attentionSnapshot) {
        restoreAttentionOptimisticSnapshot(registry, ctx.attentionSnapshot)
      }
      if (registry && ctx?.messageDismissSnapshot) {
        restoreDecisionCardDismissedOptimistically(registry, ctx.messageDismissSnapshot)
      }
      try { origin.assert(original) } catch { return }
      if (isAbortError(err)) return
      if (registry) void reconcileAccountAttention(registry).catch(() => undefined)
      toastApiError(err, "Failed to dismiss question")
    },
  })
  return {
    ...mutation,
    mutate: (
      input: DismissInboxTodoArgs,
      options?: Parameters<typeof mutation.mutate>[1],
    ) => mutation.mutate({ input, original: origin.begin().token }, options),
    mutateAsync: (
      input: DismissInboxTodoArgs,
      options?: Parameters<typeof mutation.mutateAsync>[1],
    ) => mutation.mutateAsync({ input, original: origin.begin().token }, options),
  }
}

export type { ReactionArgs } from "./message-command-inputs"

export { useToggleReactionApi, useAddReactionApi } from "./message-reactions"

export { usePinMessage, useUnpinMessage, useMarkMessage, useUnmarkMessage, useToggleMark } from "./message-memberships"

export type CreateThreadArgs = {
  assertActive?: ActiveViewGuard
  serverId: string | null
  channelId: string // parent channel — used to invalidate the threads list
  messageId: string
  name: string
}

export type CreateThreadResult = CommunityChannelResource

export function useCreateThread() {
  const origin = useCommunityMutationOrigin(), queryClient = useQueryClient()
  type Intent = CreateThreadArgs & { original: ReturnType<typeof origin.begin>["token"]; resource: ReturnType<ReturnType<typeof queryClient.getQueryCache>["find"]> }
  const native = useMutation<CreateThreadResult, Error, Intent>({
    mutationFn: async (args) => {
      const token = args.original
      origin.assert(token); args.assertActive?.()
      await origin.registry?.ready
      origin.assert(token); args.assertActive?.()
      await Promise.all([origin.registry!.collections.channels.preload(), origin.registry!.collections.messages.preload()])
      origin.assert(token); args.assertActive?.()
      const data = await origin.request<CreateThreadResult>(token, "/api/community/channels", { method: "POST", signal: args.assertActive?.signal, assertActive: args.assertActive, body: JSON.stringify({ type: "thread", messageId: args.messageId, name: args.name }) })
      origin.assert(token); args.assertActive?.()
      const channel = CommunityChannelResourceSchema.parse(data)
      if (channel.type !== "thread" || channel.serverId !== args.serverId || channel.parentChannelId !== args.channelId || channel.parentMessageId !== args.messageId) throw new Error("Created thread scope mismatch")
      const proof = { token, signal: args.assertActive?.signal }
      await completeCommunityPublication(queryClient, () => publishCommunityCreatedChannel(queryClient, { ...channel, pending: false }, proof))
      await seedEmptyCreatedThreadEntry(queryClient, channel, args.messageId, proof)
      if (args.resource && queryClient.getQueryCache().find({ queryKey: communityKeys.threads(args.channelId), exact: true }) === args.resource) void queryClient.invalidateQueries({ queryKey: communityKeys.threads(args.channelId), exact: true }, { cancelRefetch: false }).catch(() => undefined)
      return data
    },
  })
  const capture = useCallback((input: CreateThreadArgs): Intent => { input.assertActive?.(); return { ...input, original: origin.begin().token, resource: queryClient.getQueryCache().find({ queryKey: communityKeys.threads(input.channelId), exact: true }) } }, [origin, queryClient])
  const assertCurrent = useCallback((args: Intent) => { origin.assert(args.original); args.assertActive?.() }, [origin])
  return useNativeMutationFacade(native, capture, assertCurrent)
}

export function useMarkAllInboxRead() {
  const origin = useCommunityMutationOrigin()
  const queryClient = useQueryClient()
  type ReadAllResponse = { revision: number }
  type DomainResult = {
    domain: AttentionDomain
    result: PromiseSettledResult<ReadAllResponse>
  }
  type MarkAllContext = {
    snapshot?: AttentionIntent
  }
  type Original = ReturnType<typeof origin.begin>["token"]
  const mutation = useMutation<DomainResult[], Error, Original, MarkAllContext>({
    scope: { id: "community-inbox-read-all" },
    mutationFn: async (original) => {
      const requests = [
        ["mentions", "/api/community/users/me/inbox/mentions/read-all"],
        ["channels", "/api/community/users/me/inbox/unreads/read-all"],
        ["dms", "/api/community/users/me/inbox/dms/read-all"],
      ] as const
      const settled = await Promise.allSettled(requests.map(([, path]) => (
        origin.request<ReadAllResponse>(original, path, { method: "POST" })
      )))
      const results = requests.map(([domain], index) => ({
        domain,
        result: settled[index]!,
      }))
      origin.assert(original)
      const failures = results.filter(
        (entry): entry is DomainResult & { result: PromiseRejectedResult } => (
          entry.result.status === "rejected"
        ),
      )
      if (failures.length === results.length) throw failures[0]!.result.reason
      return results
    },
    onMutate: async (token) => {
      const registry = origin.registry
      await registry?.ready
      origin.assert(token)
      await Promise.all([registry!.collections.attentionScopes.preload(), registry!.collections.attentionItems.preload()])
      origin.assert(token)
      return {
        snapshot: registry ? clearAttentionOptimistically(registry) : undefined,
      }
    },
    onSuccess: async (results, original, context) => {
      origin.assert(original)
      let targetRevision = 0
      let firstFailure: unknown
      const failedDomains = new Set<AttentionDomain>()
      for (const { domain, result } of results) {
        if (result.status === "fulfilled") {
          targetRevision = Math.max(targetRevision, result.value?.revision ?? 0)
        } else {
          failedDomains.add(domain)
          firstFailure ??= result.reason
        }
      }
      const registry = origin.registry
      if (registry && context.snapshot) {
        if (failedDomains.size === 0) {
          await commitAttentionOptimisticSnapshot(registry, context.snapshot)
        } else {
          await restoreAttentionOptimisticDomains(registry, context.snapshot, failedDomains)
        }
      }
      origin.assert(original)
      if (failedDomains.size === 0 && registry?.accountId) {
        void clearNativeSystemNotificationsForViewer(registry.accountId)
      }
      if (firstFailure) toastApiError(firstFailure, "Some inbox items could not be marked read")
      void reconcileAccountReadState(queryClient, {
        targetRevision,
      }).catch(() => undefined)
    },
    onError: (e, original, context) => {
      const registry = origin.registry
      if (registry && context?.snapshot) {
        restoreAttentionOptimisticSnapshot(registry, context.snapshot)
      }
      try { origin.assert(original) } catch { return }
      if (isAbortError(e)) return
      if (registry) void reconcileAccountAttention(registry).catch(() => undefined)
      toastApiError(e, "Failed to mark inbox read")
    },
  })
  return {
    ...mutation,
    mutate: (_variables?: void, options?: Parameters<typeof mutation.mutate>[1]) => mutation.mutate(origin.begin().token, options),
    mutateAsync: (_variables?: void, options?: Parameters<typeof mutation.mutateAsync>[1]) => mutation.mutateAsync(origin.begin().token, options),
  }
}

export type DeleteMentionArgs = { mentionId: string }

export function useDeleteMention() {
  const origin = useCommunityMutationOrigin()
  type Original = ReturnType<typeof origin.begin>["token"]
  const mutation = useMutation<
    { revision: number },
    Error,
    { input: DeleteMentionArgs; original: Original },
    {
      attentionSnapshot?: AttentionIntent
    }
  >({
    scope: { id: "community-mention-delete" },
    mutationFn: async ({ input: { mentionId }, original }) => {
      return origin.request<{ revision: number }>(original,
        `/api/community/users/me/inbox/mentions/${mentionId}`,
        { method: "DELETE" },
      )
    },
    onMutate: async ({ input: args, original }) => {
      const registry = origin.registry
      await registry?.ready
      origin.assert(original)
      await Promise.all([registry!.collections.attentionScopes.preload(), registry!.collections.attentionItems.preload()])
      origin.assert(original)
      const attentionSnapshot = registry
        ? removeAttentionItemsOptimistically(
            registry,
            (item) => (
              item.sourceId === args.mentionId
              && (item.kind === "mention" || item.kind === "reply")
            ),
          )
        : undefined
      return { attentionSnapshot }
    },
    onSuccess: async (result, { original }, context) => {
      origin.assert(original)
      const registry = origin.registry
      if (registry && context.attentionSnapshot) {
        await commitAttentionOptimisticSnapshot(registry, context.attentionSnapshot)
        origin.assert(original)
        void reconcileAccountAttention(registry).catch(() => undefined)
      }

    },
    onError: (err, { original }, ctx) => {
      const registry = origin.registry
      if (registry && ctx?.attentionSnapshot) {
        restoreAttentionOptimisticSnapshot(registry, ctx.attentionSnapshot)
      }
      try { origin.assert(original) } catch { return }
      if (isAbortError(err)) return
      if (registry) void reconcileAccountAttention(registry).catch(() => undefined)
      toastApiError(err, "Failed to remove mention")
    },
  })
  return {
    ...mutation,
    mutate: (input: DeleteMentionArgs, options?: Parameters<typeof mutation.mutate>[1]) => mutation.mutate({ input, original: origin.begin().token }, options),
    mutateAsync: (input: DeleteMentionArgs, options?: Parameters<typeof mutation.mutateAsync>[1]) => mutation.mutateAsync({ input, original: origin.begin().token }, options),
  }
}

export type DeleteMessageArgs = {
  channelId: string
  messageId: string
  wasPinned?: boolean
  assertActive?: ActiveViewGuard
}

export function useDeleteMessage() {
  const queryClient = useQueryClient()
  const origin = useCommunityMutationOrigin()
  type Original = ReturnType<typeof origin.begin>["token"]
  const captureToken = useCallback((channelId: string): Original => {
    const token = captureCommunityLiveSnapshotToken(queryClient, channelId)
    origin.assert(token)
    return token
  }, [origin, queryClient])
  const mutation = useMutation<
    void,
    Error,
    { input: DeleteMessageArgs; original: Original }
  >({
    mutationFn: async ({ input, original }) => {
      origin.assert(original)
      input.assertActive?.()
      await origin.request<void>(
        original,
        `/api/community/messages/${input.messageId}`,
        { method: "DELETE" },
      )
    },
    onSuccess: (_data, { input, original }) => {
      try { origin.assert(original) } catch { return }
      const registry = origin.registry
      if (registry) {
        const existingMessage = registry.collections.messages.get(input.messageId)
        const localChildThread = [...registry.collections.channels.values()].find(
          (row) =>
            row.type === "thread"
            && row.parentChannelId === input.channelId
            && row.parentMessageId === input.messageId,
        )
        const childThreadId = existingMessage?.thread?.id ?? localChildThread?.id ?? null
        const needsAttention = applySoftDeletedMessageToDb(registry, {
          channelId: input.channelId,
          messageId: input.messageId,
          deletedAt: new Date().toISOString(),
        })
        if (childThreadId) {
          const childServerId = localChildThread?.serverId
            ?? registry.collections.channels.get(input.channelId)?.serverId
            ?? null
          applyChildThreadDeleteClientEffects(registry.queryClient, {
            channelId: childThreadId,
            parentChannelId: input.channelId,
            serverId: childServerId,
          })
          void registry.queryClient.invalidateQueries({
            queryKey: communityKeys.threads(input.channelId),
            exact: true,
          })
        }
        if (input.wasPinned) {
          void registry.queryClient.invalidateQueries({
            queryKey: communityKeys.pins(input.channelId),
            exact: true,
          })
        }
        if (needsAttention) {
          void reconcileAccountAttention(registry).catch(() => undefined)
        }
      }
    },
  })
  const {
    context,
    data,
    error,
    failureCount,
    failureReason,
    isError,
    isIdle,
    isPaused,
    isPending,
    isSuccess,
    mutate: nativeMutate,
    mutateAsync: nativeMutateAsync,
    reset,
    status,
    submittedAt,
    variables,
  } = mutation
  const mutate = useCallback(
    (input: DeleteMessageArgs, options?: Parameters<typeof mutation.mutate>[1]) =>
      nativeMutate({ input, original: captureToken(input.channelId) }, options),
    [captureToken, nativeMutate],
  )
  const mutateAsync = useCallback(
    (input: DeleteMessageArgs, options?: Parameters<typeof mutation.mutateAsync>[1]) =>
      nativeMutateAsync({ input, original: captureToken(input.channelId) }, options),
    [captureToken, nativeMutateAsync],
  )
  return useMemo(() => ({
    context,
    data,
    error,
    failureCount,
    failureReason,
    isError,
    isIdle,
    isPaused,
    isPending,
    isSuccess,
    mutate,
    mutateAsync,
    reset,
    status,
    submittedAt,
    variables,
  }), [
    context,
    data,
    error,
    failureCount,
    failureReason,
    isError,
    isIdle,
    isPaused,
    isPending,
    isSuccess,
    mutate,
    mutateAsync,
    reset,
    status,
    submittedAt,
    variables,
  ])
}
