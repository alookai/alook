"use client"
import * as m from "#paraglide/messages"
import { useCallback, useMemo } from "react"
import { useMutation, useQueryClient, type QueryClient, type UseMutationResult } from "@tanstack/react-query"
import { toast } from "sonner"
import { CommunityChannelResourceSchema, isBlocked } from "@alook/shared"
import type { CommunityChannelResource, MentionType } from "@alook/shared"
import { useNativeMutationFacade } from "@/hooks/use-native-mutation-facade"
import { toastApiError } from "@/lib/api/client"
import { webSdk } from "@/lib/alook-sdk"
import { measureAnalyticsOperation, trackAnalyticsEvent } from "@/lib/analytics-foundation"
import type { UploadFileResult } from "@/lib/community/media/attachment-upload"
import type {
  ActiveViewGuard, SendDmMessageArgs, SendMessageArgs, SendMessageResult,
} from "@/lib/community/messages/message-send-input"
import { appendContiguousTailMessageToWindow } from "@/lib/community/messages/message-reconcile"
import type { CanonicalMessage, MessageStreamScope } from "@/lib/community/messages/message-stream"
import { markOutboxPostFailedIfLive } from "@/lib/community/messages/message-send-intent"
import { projectPostedMessage } from "@/lib/community/messages/message-wire"
import {
  preloadCanonicalMessageSignContext,
  resolveOrHydrateCanonicalMessageSignSpec,
} from "@/lib/community/messages/owner-message-sign-context"
import { uploadAttachmentsWithRetry } from "./uploads"
import type { SendAttachment } from "@/lib/community/models/message"
import { seedCreatedThreadEntry } from "@/lib/community/navigation/conversation-entry"
import { dismissInboxConversationIfCleared } from "@/lib/community/notifications/native-system-notification-dismissal"
import { withMobilePushInstallationHeader } from "@/lib/community/notifications/mobile-system-notification"
import { applyChildThreadDeleteClientEffects } from "@/lib/community/ws/channel-scope-projection"
import { reconcileAccountReadState } from "@/lib/community/ws/read-state-reconciliation"
import { ApiError, getErrorDomainCode, isAbortError, type FeatureErrorMap } from "@/lib/errors"
import { withOwnerSign } from "@/lib/owner-auth/egress-stub"
import { captureFirstHumanMessage } from "@/lib/product-analytics"
import type { FirstHumanMessageConversationType } from "@/lib/product-analytics-contract"
import { communityKeys } from "@/lib/query-keys"
import { runWithAutoReloadBlocker } from "@/lib/service-worker/auto-reload-guard"
import {
  applySoftDeletedMessageToDb,
  captureCommunityLiveSnapshotToken,
  clearAttentionOptimistically,
  commitAttentionOptimisticSnapshot,
  commitConfirmedAttentionScopeRead,
  commitDecisionCardRespondedOptimistically,
  completeCommunityPublication,
  markDecisionCardDismissedOptimistically,
  markDecisionCardRespondedOptimistically,
  publishCommunityCreatedChannel,
  publishCommunityMessages,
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
import { getCommunityRuntime } from "@/stores/community/runtime"
import { useCommunityMutationOrigin } from "../community-origin"
import { beginOptimisticInboxReplyClear } from "@/hooks/community/inbox-read-reservation"
import { reconcileAccountAttention } from "@/hooks/community/use-account-attention"
import {
  getForumSidebarBase, hasForumSidebarThread, invalidateForumSidebarBaseExact,
  isForumSidebarParent, patchForumSidebarActivityExact,
} from "@/hooks/community/use-forum-sidebar-threads"
import {
  clearNativeSystemNotificationsForViewer, type RequestNativeConversationDismissal,
} from "@/hooks/community/use-native-system-notifications"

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

type CommunityOrigin = ReturnType<typeof useCommunityMutationOrigin>
type CommunityOriginToken = ReturnType<CommunityOrigin["begin"]>["token"]

async function publishPostedChannelMessage(
  queryClient: QueryClient,
  origin: CommunityOrigin,
  token: CommunityOriginToken,
  channelId: string,
  nonce: string,
  result: SendMessageResult,
  opts?: { signal?: AbortSignal; afterPreload?: () => void },
) {
  await origin.registry!.collections.messages.preload()
  origin.assert(token)
  opts?.afterPreload?.()
  const message = projectPostedMessage(result.message, nonce, channelId)
  await publishCommunityMessages(queryClient, {
    channelId,
    profiles: result.profiles,
    messages: [message],
    relatedMessages: result.relatedMessages,
    proof: { token, ...(opts?.signal ? { signal: opts.signal } : {}) },
  })
  appendContiguousTailMessageToWindow(queryClient, channelId, message)
  return message
}

async function preloadAttentionCollections(
  origin: CommunityOrigin,
  original: CommunityOriginToken,
  includeMessages = false,
) {
  const registry = origin.registry
  await registry?.ready
  origin.assert(original)
  if (!registry) return null
  await Promise.all(
    includeMessages
      ? [
          registry.collections.attentionScopes.preload(),
          registry.collections.attentionItems.preload(),
          registry.collections.messages.preload(),
        ]
      : [
          registry.collections.attentionScopes.preload(),
          registry.collections.attentionItems.preload(),
        ],
  )
  origin.assert(original)
  return registry
}

function wrapOriginInputMutation<TData, TError, TInput, TContext>(
  origin: CommunityOrigin,
  mutation: UseMutationResult<TData, TError, { input: TInput; original: CommunityOriginToken }, TContext>,
) {
  type MutateOptions = Parameters<typeof mutation.mutate>[1]
  type MutateAsyncOptions = Parameters<typeof mutation.mutateAsync>[1]
  return {
    ...mutation,
    mutate: (input: TInput, options?: MutateOptions) =>
      mutation.mutate({ input, original: origin.begin().token }, options),
    mutateAsync: (input: TInput, options?: MutateAsyncOptions) =>
      mutation.mutateAsync({ input, original: origin.begin().token }, options),
  }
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

const MESSAGE_SEND_ERROR_MAP: FeatureErrorMap = {
  rate_limited: () => m.community_shell_inbox_reply_rate_limited(),
  user_blocked: () => m.community_messages_toast_cannot_send_user(),
  attachment_too_large: () => m.community_messages_err_attachment_too_large(),
}

function useSendScopedMessage<Args extends SendMessageArgs | SendDmMessageArgs>(_kind: MessageStreamScope["kind"]) {
  const origin = useCommunityMutationOrigin()
  const queryClient = useQueryClient()
  type Intent = Args & { original: ReturnType<typeof origin.begin>["token"] }
  const native = useMutation<SendMessageResult, Error, Intent>({
    mutationFn: async (args) => {
      const {
        content, replyToId, replyToSeq, replyTo, attachments, nonce, original: token, assertActive, assertCommand,
      } = args
      origin.assert(token); (assertCommand ?? assertActive)?.()
      const scope = sendMessageScope(args)
      const signal = assertCommand ? undefined : assertActive?.signal
      const guard = assertCommand ?? assertActive
      return runScopedSendFifo(queryClient, scope.id, signal, async () => {
        origin.assert(token)
        guard?.()
        await preloadCanonicalMessageSignContext(origin.registry)
        origin.assert(token)
        guard?.()
        const resolvedReplyId = replyTo?.id ?? replyToId
        const signSpec = await resolveOrHydrateCanonicalMessageSignSpec(
          queryClient,
          origin.registry,
          scope.id,
          token.viewerId,
          {
            replyToId: resolvedReplyId,
            replyToSeq: replyToSeq ?? replyTo?.seq,
          },
          { isDmScope: scope.kind === "dm" },
        )
        origin.assert(token)
        guard?.()
        const result = await measureAnalyticsOperation(
          args.analyticsOperation ?? "message.send",
          () => origin.runWith(
            token,
            (options) => webSdk.messages.send<SendMessageResult>(scope.id, {
              content,
              replyToId: resolvedReplyId,
              mentionType: args.mentionType,
              attachments: attachments?.map((attachment) => attachment.id),
              ...(args.page ? { page: args.page } : {}),
              nonce,
              ...("unblockTaskMessageId" in args && args.unblockTaskMessageId
                ? { unblockTaskMessageId: args.unblockTaskMessageId }
                : {}),
            }, withOwnerSign(options, signSpec)),
            { signal, assertActive: assertCommand ?? assertActive },
          ),
          { surface: scope.kind },
        )
        await publishPostedChannelMessage(queryClient, origin, token, scope.id, nonce ?? "", result, {
          signal: scope.kind === "channel" && !assertCommand ? assertActive?.signal : undefined,
          afterPreload: () => { (assertCommand ?? assertActive)?.() },
        })
        return result
      })
    },
    onError: (error, args) => {
      const scope = sendMessageScope(args)
      const runtime = getCommunityRuntime(queryClient)
      const stream = runtime.messageStream.actions
      const nonce = args.nonce ?? ""
      try {
        origin.assert(args.original)
        args.assertCommand?.()
      } catch {
        const parentId = ("forumParentChannelId" in args ? args.forumParentChannelId : undefined)
          ?? origin.registry?.collections.channels.get(scope.id)?.parentChannelId
        if (scope.kind === "dm" || args.nonce) markOutboxPostFailedIfLive(runtime, scope, nonce, parentId)
        return
      }
      const blockedDm = getErrorDomainCode(error) === "user_blocked"
        || (error instanceof ApiError && error.status === 403 && isBlocked(error.message))
      if (scope.kind === "dm" && blockedDm) {
        stream.dispatch(scope, { type: "terminalReject", nonce })
        try { args.assertActive?.() } catch { return }
        toast(m.community_messages_toast_cannot_send_user())
        return
      }
      const confirmed = getConfirmedSentMessage(error, origin, args.original, scope.id, nonce, args.assertActive, args.assertCommand)
      if (confirmed) {
        appendContiguousTailMessageToWindow(queryClient, scope.id, confirmed)
        stream.dispatch(scope, { type: "wsMessage", message: confirmed })
        return
      }
      if (scope.kind === "dm" || args.nonce) {
        const resetUploads = error instanceof ApiError && error.status === 400
          && stream.getRetryPayload(scope, nonce)?.localUploads.some((u) => u.file.size > 0 && u.uploadedAttachmentId)
        stream.dispatch(scope, { type: "postFail", nonce, ...(resetUploads ? { resetUploads: true } : {}) })
      }
      try { args.assertActive?.() } catch { return }
      if (isAbortError(error)) return
      if (error instanceof ApiError && error.status === 429) toast.error(m.community_shell_inbox_reply_rate_limited())
      else toastApiError(error, m.community_shell_profile_message_send_failed(), {
        assertActive: () => {
          origin.assert(args.original)
          args.assertActive?.()
        },
        map: MESSAGE_SEND_ERROR_MAP,
      })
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
        type: "postAck", nonce, message: projectPostedMessage(data.message, nonce, scope.id),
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
  replyToSeq?: number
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
    mutationFn: ({ input, original }) => runWithAutoReloadBlocker(async () => {
      const { channelId, messageId, replyToSeq, content, nonce } = input
      origin.assert(original)
      await preloadCanonicalMessageSignContext(origin.registry)
      origin.assert(original)
      const signSpec = await resolveOrHydrateCanonicalMessageSignSpec(
        queryClient,
        origin.registry,
        channelId,
        original.viewerId,
        {
          replyToId: messageId,
          replyToSeq,
        },
      )
      origin.assert(original)
      const result = await measureAnalyticsOperation(
        "decision_card.respond",
        () => origin.runWith(original, (options) => webSdk.messages.send<SendMessageResult>(
          channelId,
          { content, replyToId: messageId, nonce, preserveReadState: true },
          withOwnerSign(options, signSpec),
        )),
        { surface: "inbox" },
      )
      await publishPostedChannelMessage(queryClient, origin, original, channelId, nonce, result)
      return { replyToId: result.message.replyToId ?? null }
    }),
    onMutate: async ({ input: { channelId, messageId }, original }) => {
      const registry = await preloadAttentionCollections(origin, original, true)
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
        void reconcileAccountReadState(queryClient, { deferAttention: true }).catch(() => undefined)
      }
      toast(toastMessage ?? m.community_messages_decision_answer_sent())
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
      toastApiError(err, m.community_messages_toast_send_answer_failed(), { map: MESSAGE_SEND_ERROR_MAP })
    },
  })
  return wrapOriginInputMutation(origin, mutation)
}

export type ReplyInboxChannelArgs = {
  channelId: string
  content: string
  nonce: string
  replyToId?: string
  replyToSeq?: number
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
    mutationFn: ({ input, original }) => runWithAutoReloadBlocker(async () => {
      const { channelId, content, nonce, replyToId, replyToSeq, mentionType, attachments } = input
      origin.assert(original)
      return runScopedSendFifo(queryClient, channelId, undefined, async () => {
        origin.assert(original)
        let uploadedIds: string[] | undefined
        if (attachments && attachments.length > 0) {
          const uploads = await uploadAttachmentsWithRetry(attachments, "inbox", () => { origin.assert(original) },
            (body, signal) => origin.runWith(
              original,
              (options) => webSdk.channels.uploadAttachment<UploadFileResult>(channelId, body, options),
              { signal },
            ),
          )
          origin.assert(original)
          uploadedIds = uploads.map((upload) => upload.id)
        }
        await preloadCanonicalMessageSignContext(origin.registry)
        origin.assert(original)
        const signSpec = await resolveOrHydrateCanonicalMessageSignSpec(
          queryClient,
          origin.registry,
          channelId,
          original.viewerId,
          {
            replyToId,
            replyToSeq,
          },
        )
        origin.assert(original)
        const result = await measureAnalyticsOperation(
          "message.send",
          () => origin.runWith(original, (options) => webSdk.messages.send<SendMessageResult>(channelId, {
            content,
            nonce,
            ...(replyToId ? { replyToId } : {}),
            ...(mentionType ? { mentionType } : {}),
            ...(uploadedIds ? { attachments: uploadedIds } : {}),
          }, withOwnerSign(options, signSpec))),
          { surface: "inbox" },
        )
        await publishPostedChannelMessage(queryClient, origin, original, channelId, nonce, result)
        return { id: result.message.id, seq: result.message.seq ?? 0 }
      })
    }),
    onMutate: async ({ input: { channelId }, original }) => {
      const registry = await preloadAttentionCollections(origin, original, true)
      if (!registry) return {}
      const conversationType = resolveMessageConversationType(registry, channelId)
      const attentionSnapshot = beginOptimisticInboxReplyClear(registry, channelId)
      if (attentionSnapshot) dismissInboxConversationIfCleared(registry, channelId, attentionSnapshot.targetSeq, dismissConversation)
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
        const clearedThroughSeq = context?.attentionSnapshot?.targetSeq ?? 0
        if (context?.attentionSnapshot) {
          await commitAttentionOptimisticSnapshot(registry, context.attentionSnapshot)
        }
        if (data.seq > clearedThroughSeq) {
          try { origin.assert(original) } catch { return }
          dismissInboxConversationIfCleared(registry, channelId, data.seq, dismissConversation, { minUnreadSeqExclusive: clearedThroughSeq })
          await commitConfirmedAttentionScopeRead(registry, channelId, data.seq)
        }
        void reconcileAccountReadState(queryClient, { deferAttention: true }).catch(() => undefined)
      }
      toast(m.community_shell_inbox_reply_sent())
    },
    onError: (err, { input: { channelId, nonce }, original }, context) => {
      const registry = origin.registry
      const confirmed = getConfirmedSentMessage(err, origin, original, channelId, nonce)
      if (confirmed) {
        appendContiguousTailMessageToWindow(queryClient, channelId, confirmed)
        if (registry) {
          const clearedThroughSeq = context?.attentionSnapshot?.targetSeq ?? 0
          if (context?.attentionSnapshot) {
            void commitAttentionOptimisticSnapshot(registry, context.attentionSnapshot)
          }
          if (typeof confirmed.seq === "number" && confirmed.seq > clearedThroughSeq) {
            dismissInboxConversationIfCleared(registry, channelId, confirmed.seq, dismissConversation, { minUnreadSeqExclusive: clearedThroughSeq })
            void commitConfirmedAttentionScopeRead(registry, channelId, confirmed.seq)
          }
          void reconcileAccountReadState(queryClient, { deferAttention: true }).catch(() => undefined)
        }
        return
      }
      if (registry && context?.attentionSnapshot) {
        restoreAttentionOptimisticSnapshot(registry, context.attentionSnapshot)
      }
      try { origin.assert(original) } catch { return }
      if (isAbortError(err)) return
      if (registry) void reconcileAccountAttention(registry).catch(() => undefined)
      if (err instanceof ApiError && err.status === 429) toast.error(m.community_shell_inbox_reply_rate_limited())
      else toastApiError(err, m.community_messages_toast_send_reply_failed(), { map: MESSAGE_SEND_ERROR_MAP })
    },
  })
  return wrapOriginInputMutation(origin, mutation)
}

type OriginRunOptions = Parameters<Parameters<CommunityOrigin["runWith"]>[1]>[0]
type AttentionItemMatcherArg = Parameters<Parameters<typeof removeAttentionItemsOptimistically>[1]>[0]

function useAttentionRemovalMutation<
  TInput,
  TExtraContext extends Record<string, unknown> = Record<string, never>,
>(config: {
  scopeId: string
  includeMessages?: boolean
  errorFallback: string
  run: (input: TInput, options: OriginRunOptions) => Promise<{ revision: number }>
  matchesItem: (item: AttentionItemMatcherArg, input: TInput) => boolean
  applyExtraOptimistic?: (registry: NonNullable<CommunityOrigin["registry"]>, input: TInput) => TExtraContext
  restoreExtraOptimistic?: (registry: NonNullable<CommunityOrigin["registry"]>, ctx: TExtraContext) => void
}) {
  const origin = useCommunityMutationOrigin()
  type Context = { attentionSnapshot?: AttentionIntent; extra?: TExtraContext }
  const mutation = useMutation<
    { revision: number },
    Error,
    { input: TInput; original: CommunityOriginToken },
    Context
  >({
    scope: { id: config.scopeId },
    mutationFn: ({ input, original }) =>
      origin.runWith(original, (options) => config.run(input, options)),
    onMutate: async ({ input, original }) => {
      const registry = await preloadAttentionCollections(origin, original, config.includeMessages)
      const attentionSnapshot = registry
        ? removeAttentionItemsOptimistically(registry, (item) => config.matchesItem(item, input))
        : undefined
      const extra = config.applyExtraOptimistic?.(registry!, input)
      return { attentionSnapshot, extra }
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
      if (registry && ctx?.extra) {
        config.restoreExtraOptimistic?.(registry, ctx.extra)
      }
      try { origin.assert(original) } catch { return }
      if (isAbortError(err)) return
      if (registry) void reconcileAccountAttention(registry).catch(() => undefined)
      toastApiError(err, config.errorFallback)
    },
  })
  return wrapOriginInputMutation(origin, mutation)
}

export type DismissInboxTodoArgs = { messageId: string }

export function useDismissInboxTodo() {
  return useAttentionRemovalMutation<
    DismissInboxTodoArgs,
    { messageDismissSnapshot?: DecisionCardDismissOptimisticSnapshot }
  >({
    scopeId: "community-todo-dismiss",
    includeMessages: true,
    errorFallback: m.community_messages_toast_dismiss_question_failed(),
    run: ({ messageId }, options) => webSdk.me.dismissInboxTodo(messageId, options),
    matchesItem: (item, { messageId }) => item.kind === "question" && item.messageId === messageId,
    applyExtraOptimistic: (registry, { messageId }) => ({
      messageDismissSnapshot: markDecisionCardDismissedOptimistically(registry, messageId),
    }),
    restoreExtraOptimistic: (registry, { messageDismissSnapshot }) => {
      if (messageDismissSnapshot) {
        restoreDecisionCardDismissedOptimistically(registry, messageDismissSnapshot)
      }
    },
  })
}

export type { ReactionArgs } from "./message-command-inputs"

export { useToggleReactionApi, useAddReactionApi } from "./message-reactions"

export { usePinMessage, useUnpinMessage, useMarkMessage, useUnmarkMessage, useToggleMark } from "./message-memberships"

export type CreateThreadArgs = {
  assertActive?: ActiveViewGuard
  serverId: string | null
  channelId: string // parent channel — used to invalidate the threads list
  messageId?: string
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
      const body = args.messageId
        ? { type: "thread" as const, messageId: args.messageId, name: args.name }
        : { type: "thread" as const, parentChannelId: args.channelId, name: args.name }
      const data = await origin.runWith(
        token,
        (options) => webSdk.channels.create<CreateThreadResult>(body, options),
        { signal: args.assertActive?.signal, assertActive: args.assertActive },
      )
      origin.assert(token); args.assertActive?.()
      const rawDataOpenerSeq = typeof data === "object" && data !== null && "openerSeq" in data
        ? (data as { openerSeq?: unknown }).openerSeq
        : undefined
      const parsedDataOpenerSeq = typeof rawDataOpenerSeq === "number"
        && Number.isSafeInteger(rawDataOpenerSeq)
        && rawDataOpenerSeq > 0
        ? rawDataOpenerSeq
        : undefined
      const channel = CommunityChannelResourceSchema.parse(data)
      if (
        channel.type !== "thread" || channel.serverId !== args.serverId || channel.parentChannelId !== args.channelId
        || (args.messageId && channel.parentMessageId !== args.messageId)
      ) throw new Error("Created thread scope mismatch")
      const proof = { token, signal: args.assertActive?.signal }
      const cachedParentSeq = args.messageId
        ? origin.registry?.collections.messages.get(args.messageId)?.seq
        : undefined
      const openerSeq = parsedDataOpenerSeq
        ?? (typeof cachedParentSeq === "number" && Number.isSafeInteger(cachedParentSeq) && cachedParentSeq > 0
          ? cachedParentSeq
          : undefined)
      await completeCommunityPublication(
        queryClient,
        () => publishCommunityCreatedChannel(
          queryClient,
          { ...channel, ...(openerSeq !== undefined ? { openerSeq } : {}), pending: false },
          proof,
        ),
      )
      if (args.messageId) await seedCreatedThreadEntry(queryClient, channel, args.messageId, proof)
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
      const domains = ["mentions", "channels", "dms"] as const
      const settled = await Promise.allSettled(domains.map((domain) => (
        origin.runWith(original, (options) => (
          webSdk.me.markAllInboxRead(domain, withMobilePushInstallationHeader(options))
        ))
      )))
      const results = domains.map((domain, index) => ({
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
      const registry = await preloadAttentionCollections(origin, token)
      const snapshot = registry ? clearAttentionOptimistically(registry) : undefined
      if (registry?.accountId) void clearNativeSystemNotificationsForViewer(registry.accountId)
      return { snapshot }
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
      if (firstFailure) toastApiError(firstFailure, m.community_messages_toast_inbox_partial_read())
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
      toastApiError(e, m.community_messages_toast_inbox_read_failed())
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
  return useAttentionRemovalMutation<DeleteMentionArgs>({
    scopeId: "community-mention-delete",
    errorFallback: m.community_messages_toast_remove_mention_failed(),
    run: ({ mentionId }, options) => webSdk.me.deleteInboxMention(mentionId, options),
    matchesItem: (item, { mentionId }) =>
      item.sourceId === mentionId && (item.kind === "mention" || item.kind === "reply"),
  })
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
      await origin.runWith(original, (options) => webSdk.messages.delete(input.messageId, options))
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
