"use client"

import { forwardRef, useCallback, useContext, useMemo, useState, type ReactNode } from "react"
import { InboxDeckStaggerContext } from "@/hooks/use-deferred-mount"
import { usePreloadWhen } from "@/hooks/use-preload-when"
import { QueryClient, QueryClientContext, QueryClientProvider } from "@tanstack/react-query"
import type { CommunityChannelResource, MentionType } from "@alook/shared"
import { ConversationActivityContext } from "@/contexts/view-activity"
import { useScopedMentionRoster } from "@/components/community/messages/composer/use-scoped-mention-roster"
import { useOptionalCommunityDbRegistry } from "@/lib/community-db/projections"
import { peekAnalyticsTimerToken, startAnalyticsTimer } from "@/lib/analytics-foundation"
import { useFinishAnalyticsTimerOnPaint } from "@/hooks/community/use-analytics-timer"
import { isAbortError } from "@/lib/errors"
import { runWithAutoReloadBlocker } from "@/lib/service-worker/auto-reload-guard"
import type { MentionContext } from "@/lib/community/messages/mention-extension"
import type { InboxChannelReplyOptions, InboxMessageReplyTarget } from "@/lib/community/models/inbox"
import type { SendAttachment } from "@/lib/community/models/message"
import type { Member } from "@/lib/community/models/people"
import { cn } from "@/lib/utils"
import { Composer, preloadComposer, type ComposerHandle } from "../../messages/composer/composer"
import { formatInlineReplyError, generateReplyNonce } from "./inbox-inline-reply"

function EnsureQueryClient({ children }: { children: ReactNode }) {
  const existing = useContext(QueryClientContext)
  const [fallback] = useState(() => new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  }))
  if (existing) return children
  return <QueryClientProvider client={fallback}>{children}</QueryClientProvider>
}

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
      isPrivateChannel = null,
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
    const deferEditorMount = useContext(InboxDeckStaggerContext)
    const [rosterActivated, setRosterActivated] = useState(!deferEditorMount)
    const [errorMessage, setErrorMessage] = useState<string | null>(null)
    const [replyCommitSeq, setReplyCommitSeq] = useState(0)
    useFinishAnalyticsTimerOnPaint("inbox.reply_optimistic", replyCommitSeq > 0, String(replyCommitSeq))
    const registry = useOptionalCommunityDbRegistry()
    const activateRoster = useCallback(() => {
      setRosterActivated(true)
    }, [])
    const rosterEnabled = !disabled
      && Boolean(registry)
      && context !== "dm"
      && (!deferEditorMount || rosterActivated || Boolean(replyingTo))
    const { members: resolvedMembers, mentionCandidates } = useScopedMentionRoster({
      enabled: rosterEnabled,
      channelId,
      parentChannelId,
      serverId,
      channelType,
      isPrivateChannel,
      viewerUserId,
      membersOverride: members,
    })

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
        const replyToSeq = replyingTo?.seq
        const nonce = generateReplyNonce()
        if (!peekAnalyticsTimerToken("inbox.reply_optimistic")) {
          startAnalyticsTimer("inbox.reply_optimistic", "inbox.reply_optimistic", {
            surface: "inbox",
            target: attachments && attachments.length > 0 ? "media" : "text",
          })
        }
        setErrorMessage(null)
        onCancelReply?.()
        setReplyCommitSeq((n) => n + 1)
        const options: InboxChannelReplyOptions = {
          ...(replyToId ? { replyToId } : {}),
          ...(replyToSeq != null ? { replyToSeq } : {}),
          ...(mentionType ? { mentionType } : {}),
          ...(attachments && attachments.length > 0 ? { attachments } : {}),
        }
        const hasOptions = Boolean(options.replyToId || options.mentionType || options.attachments)
        const previewUrls = attachments
          ?.map((attachment) => attachment.previewObjectUrl)
          .filter((url): url is string => Boolean(url))
        void runWithAutoReloadBlocker(() => onSend(markdown, nonce, hasOptions ? options : undefined))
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
      [onCancelReply, onSend, replyingTo?.id, replyingTo?.seq],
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
    usePreloadWhen(true, preloadComposer)

    return (
      <ConversationActivityContext.Provider value={!disabled}>
        <div
          data-slot="inbox-reply-composer"
          data-message-controls=""
          data-swipe-ignore=""
          onPointerDownCapture={deferEditorMount ? activateRoster : undefined}
          onFocusCapture={deferEditorMount ? activateRoster : undefined}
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
            preserveFocusOnSend={false}
            disableSlotQuoteTarget
            deferEditorMount={deferEditorMount}
            deferEditorDelayMs={deferEditorMount ? 280 : undefined}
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
