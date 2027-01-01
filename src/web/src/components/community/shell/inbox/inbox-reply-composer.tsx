"use client"

import { forwardRef, useCallback, useContext, useMemo, useRef, useState, type ReactNode } from "react"
import { InboxDeckStaggerContext } from "@/hooks/use-deferred-mount"
import { useLatestRef } from "@/hooks/use-latest-ref"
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
import { appendComposerAttachmentSession } from "@/lib/community/messages/composer-attachment-session"
import {
  buildPlainTextComposerDoc,
  readComposerDraft,
  writeComposerDraft,
} from "@/lib/community/messages/composer-draft"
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
    const composerRef = useRef<ComposerHandle | null>(null)
    const bindComposerRef = useCallback((handle: ComposerHandle | null) => {
      composerRef.current = handle
      if (typeof ref === "function") ref(handle)
      else if (ref) ref.current = handle
    }, [ref])
    const draftKey = channelId ? `inbox/${channelId}` : undefined
    const scopedDraftKey = registry?.accountId && draftKey ? `${registry.accountId}:${draftKey}` : undefined
    const scopeKey = scopedDraftKey ?? draftKey
    const activeScopeRef = useLatestRef(scopeKey)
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
        const sendLifecycle = registry?.runtime?.lifecycle
        const sendGeneration = sendLifecycle?.get().generation
        const isSameSession = () => {
          if (!sendLifecycle) return true
          const state = sendLifecycle.get()
          return state.active && state.generation === sendGeneration
        }
        const blobUrls = attachments
          ? [...new Set(attachments.flatMap(({ previewObjectUrl, thumbnailObjectUrl }) => [
              ...(previewObjectUrl?.startsWith("blob:") ? [previewObjectUrl] : []),
              ...(thumbnailObjectUrl?.startsWith("blob:") ? [thumbnailObjectUrl] : []),
            ]))]
          : []
        void runWithAutoReloadBlocker(() => onSend(markdown, nonce, hasOptions ? options : undefined))
          .catch((error) => {
            if (isAbortError(error) || !isSameSession()) return
            const activeComposer = composerRef.current
            const sameScope = activeScopeRef.current === scopeKey
            let restored = false
            if (activeComposer && sameScope) {
              setErrorMessage(formatInlineReplyError(error))
              restored = activeComposer.restoreDraft(markdown, attachments) === true
            }
            if (!restored && scopedDraftKey) {
              if (markdown && !readComposerDraft(scopedDraftKey)) {
                writeComposerDraft(scopedDraftKey, buildPlainTextComposerDoc(markdown))
              }
              if (attachments && attachments.length > 0) {
                appendComposerAttachmentSession(
                  scopedDraftKey,
                  attachments.map((att, idx) => ({ draftId: `inbox-retry-${nonce}-${idx}`, file: att.file })),
                )
              }
            }
          })
          .finally(() => {
            if (blobUrls.length === 0) return
            if (typeof URL === "undefined" || typeof URL.revokeObjectURL !== "function") return
            for (const url of blobUrls) URL.revokeObjectURL(url)
          })
        return true
      },
      [activeScopeRef, onCancelReply, onSend, registry, replyingTo?.id, replyingTo?.seq, scopeKey, scopedDraftKey],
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
            ref={bindComposerRef}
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
