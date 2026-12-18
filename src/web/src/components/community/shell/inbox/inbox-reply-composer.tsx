"use client"

import { forwardRef, useCallback, useContext, useMemo, useState, type ReactNode } from "react"
import { QueryClient, QueryClientContext, QueryClientProvider } from "@tanstack/react-query"
import type { CommunityChannelResource, MentionType } from "@alook/shared"
import { ConversationActivityContext } from "@/contexts/view-activity"
import { useChannelMembers } from "@/hooks/community/use-channel-members"
import { useServer } from "@/hooks/community/use-servers"
import { useServerMembers } from "@/hooks/community/use-server-members"
import { useOptionalCommunityDbRegistry } from "@/lib/community-db/projections"
import { isAbortError } from "@/lib/errors"
import type { MentionContext } from "@/lib/community/messages/mention-extension"
import type { InboxChannelReplyOptions, InboxMessageReplyTarget } from "@/lib/community/models/inbox"
import type { SendAttachment } from "@/lib/community/models/message"
import type { Member } from "@/lib/community/models/people"
import { cn } from "@/lib/utils"
import { Composer, type ComposerHandle } from "../../messages/composer/composer"
import type { MentionCandidateSource } from "../../messages/composer/composer-types"
import { formatInlineReplyError, generateReplyNonce } from "./inbox-inline-reply"

function EnsureQueryClient({ children }: { children: ReactNode }) {
  const existing = useContext(QueryClientContext)
  const [fallback] = useState(() => new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  }))
  if (existing) return children
  return <QueryClientProvider client={fallback}>{children}</QueryClientProvider>
}

const EMPTY_MEMBERS: Member[] = []

type InboxReplyComposerProps = {
  channel: string
  channelId?: string
  serverId?: string
  parentChannelId?: string | null
  isPrivateChannel?: boolean | null
  viewerUserId?: string | null
  channelType?: CommunityChannelResource["type"]
  context: MentionContext
  members?: Member[]
  placeholder: string
  inputTestId: string
  sendTestId: string
  attachTestId?: string
  fileInputTestId?: string
  replyingTo?: InboxMessageReplyTarget | null
  onCancelReply?: () => void
  disabled?: boolean
  className?: string
  onSend: (content: string, nonce: string, options?: InboxChannelReplyOptions) => Promise<unknown>
}

const InboxReplyComposerInner = forwardRef<ComposerHandle, InboxReplyComposerProps>(
  function InboxReplyComposerInner(
    {
      channel,
      channelId,
      serverId,
      parentChannelId,
      isPrivateChannel = false,
      viewerUserId,
      channelType,
      context,
      members,
      placeholder,
      inputTestId,
      sendTestId,
      attachTestId,
      fileInputTestId,
      replyingTo,
      onCancelReply,
      disabled = false,
      className,
      onSend,
    },
    ref,
  ) {
    const [errorMessage, setErrorMessage] = useState<string | null>(null)
    const registry = useOptionalCommunityDbRegistry()
    const resolveMembers = !disabled && Boolean(registry) && context !== "dm" && members === undefined
    const isGroupDm = channelType === "group_dm"
    const accessChannelId = parentChannelId ?? channelId ?? ""
    const needsServerPrivacy = resolveMembers && Boolean(serverId) && !isGroupDm && isPrivateChannel === null
    const serverQuery = useServer(needsServerPrivacy ? (serverId ?? null) : null)
    const resolvedPrivateChannel = useMemo<boolean | null>(() => {
      if (isPrivateChannel !== null) return isPrivateChannel
      if (!serverQuery.server) return null
      const category = serverQuery.server.categories.find((candidate) =>
        candidate.channels.some((candidateChannel) => candidateChannel.id === accessChannelId),
      )
      return Boolean(category?.private)
    }, [accessChannelId, isPrivateChannel, serverQuery.server])
    const waitingForServerPrivacy = needsServerPrivacy && resolvedPrivateChannel === null
    const useServerRoster = resolveMembers && Boolean(serverId) && !isGroupDm && resolvedPrivateChannel === false
    const useChannelRoster = resolveMembers && Boolean(accessChannelId) && (isGroupDm || Boolean(serverId && resolvedPrivateChannel === true))

    const serverMembers = useServerMembers(useServerRoster ? (serverId ?? null) : null)
    const channelMembers = useChannelMembers(
      accessChannelId,
      useChannelRoster,
      isGroupDm ? undefined : (serverId ?? undefined),
      "access",
    )
    const retryServerPrivacy = useCallback(() => {
      void serverQuery.refetch({ cancelRefetch: false })
    }, [serverQuery])
    const retryChannelMembers = useCallback(() => {
      void channelMembers.refetch({ cancelRefetch: false })
    }, [channelMembers])

    const resolvedMembers = useMemo<Member[]>(() => {
      if (members !== undefined) return members
      if (useChannelRoster) {
        return channelMembers.members
          .filter((member) => member.userId !== viewerUserId)
          .map((member) => ({
            id: member.id,
            userId: member.userId,
            name: member.name,
            discriminator: member.discriminator,
            avatar: member.avatar,
            avatarVersion: member.avatarVersion,
            sub: member.sub,
            status: member.status,
            statusEmoji: member.statusEmoji,
            statusText: member.statusText,
            role: member.role ?? "member",
            kind: member.kind,
          }))
      }
      if (useServerRoster) {
        return viewerUserId
          ? serverMembers.members.filter((member) => member.userId !== viewerUserId)
          : serverMembers.members
      }
      return EMPTY_MEMBERS
    }, [channelMembers.members, members, serverMembers.members, useChannelRoster, useServerRoster, viewerUserId])

    const mentionCandidates = useMemo<MentionCandidateSource | undefined>(() => {
      if (members !== undefined || !resolveMembers) return undefined
      if (waitingForServerPrivacy) {
        return serverQuery.isError && !serverQuery.isFetching
          ? { loading: false, failed: true, retry: retryServerPrivacy }
          : { loading: true, failed: false }
      }
      if (useChannelRoster) {
        return {
          loading: channelMembers.loading,
          failed: channelMembers.failed,
          ...(channelMembers.failed || channelMembers.hasMore || channelMembers.isSearching
            ? { retry: retryChannelMembers }
            : {}),
          ...(channelMembers.hasMore ? { hasMore: true, loadMore: channelMembers.loadMore } : {}),
          ...(channelMembers.loadingMore ? { loadingMore: true } : {}),
          ...(channelMembers.hasMore || channelMembers.isSearching
            ? {
                search: channelMembers.searchMembers,
                searchQuery: channelMembers.searchQuery,
              }
            : {}),
        }
      }
      if (useServerRoster) {
        return {
          loading: serverMembers.loading,
          loadingMore: serverMembers.loadingMore,
          hasMore: serverMembers.hasMore,
          failed: serverMembers.failed,
          searchQuery: serverMembers.searchQuery,
          searchStatus: serverMembers.searchStatus,
          loadMore: serverMembers.loadMore,
          retry: serverMembers.refresh,
          search: serverMembers.searchMembers,
        }
      }
      return undefined
    }, [
      channelMembers.failed,
      channelMembers.hasMore,
      channelMembers.isSearching,
      channelMembers.loadMore,
      channelMembers.loading,
      channelMembers.loadingMore,
      channelMembers.searchMembers,
      channelMembers.searchQuery,
      members,
      resolveMembers,
      retryChannelMembers,
      retryServerPrivacy,
      serverMembers.failed,
      serverMembers.hasMore,
      serverMembers.loadMore,
      serverMembers.loading,
      serverMembers.loadingMore,
      serverMembers.refresh,
      serverMembers.searchMembers,
      serverMembers.searchQuery,
      serverMembers.searchStatus,
      serverQuery.isError,
      serverQuery.isFetching,
      useChannelRoster,
      useServerRoster,
      waitingForServerPrivacy,
    ])

    const handleDraftChange = useCallback(() => {
      setErrorMessage(null)
    }, [])

    const handleCancelReply = useCallback(() => {
      setErrorMessage(null)
      onCancelReply?.()
    }, [onCancelReply])

    // Optimistic fire-and-forget send: clears the composer immediately without
    // spinning or blocking, while uploads and message delivery finish in the
    // background (with rollback + error feedback on failure).
    const handleAcceptSend = useCallback(
      (markdown: string, attachments?: SendAttachment[], mentionType?: MentionType) => {
        const replyToId = replyingTo?.id
        const nonce = generateReplyNonce()
        setErrorMessage(null)
        onCancelReply?.()
        const options: InboxChannelReplyOptions = {
          ...(replyToId ? { replyToId } : {}),
          ...(mentionType ? { mentionType } : {}),
          ...(attachments && attachments.length > 0 ? { attachments } : {}),
        }
        const hasOptions = Boolean(options.replyToId || options.mentionType || options.attachments)
        const previewUrls = attachments
          ?.map((attachment) => attachment.previewObjectUrl)
          .filter((url): url is string => Boolean(url))
        void Promise.resolve(onSend(markdown, nonce, hasOptions ? options : undefined))
          .catch((error) => {
            if (!isAbortError(error)) {
              setErrorMessage(formatInlineReplyError(error))
            }
          })
          .finally(() => {
            if (!previewUrls || previewUrls.length === 0) return
            if (typeof URL === "undefined" || typeof URL.revokeObjectURL !== "function") return
            for (const url of previewUrls) URL.revokeObjectURL(url)
          })
        return true
      },
      [onCancelReply, onSend, replyingTo?.id],
    )

    const composerReplyingTo = useMemo(() => (
      replyingTo
        ? {
            authorId: replyingTo.authorId,
            authorName: replyingTo.authorName,
            text: replyingTo.text,
          }
        : undefined
    ), [replyingTo])
    const draftKey = channelId ? `inbox/${channelId}` : undefined

    return (
      <ConversationActivityContext.Provider value={!disabled}>
        <div
          data-slot="inbox-reply-composer"
          data-message-controls=""
          data-swipe-ignore=""
          className={cn("flex min-w-0 flex-col gap-1.5", className)}
        >
          <Composer
            ref={ref}
            mode="chat"
            sendContract="accepted"
            channel={channel}
            channelType={channelType}
            context={context}
            draftKey={draftKey}
            members={resolvedMembers}
            mentionCandidates={mentionCandidates}
            placeholder={placeholder}
            replyingTo={composerReplyingTo}
            onCancelReply={replyingTo ? handleCancelReply : undefined}
            onDraftChange={handleDraftChange}
            onAcceptSend={handleAcceptSend}
            inputTestId={inputTestId}
            sendTestId={sendTestId}
            attachTestId={attachTestId}
            fileInputTestId={fileInputTestId}
            outerClassName="relative"
          />
          {errorMessage && (
            <p role="alert" className="wrap-anywhere px-1 text-xs font-medium text-destructive">
              {errorMessage}
            </p>
          )}
        </div>
      </ConversationActivityContext.Provider>
    )
  },
)

export const InboxReplyComposer = forwardRef<ComposerHandle, InboxReplyComposerProps>(
  function InboxReplyComposer(props, ref) {
    return (
      <EnsureQueryClient>
        <InboxReplyComposerInner ref={ref} {...props} />
      </EnsureQueryClient>
    )
  },
)
