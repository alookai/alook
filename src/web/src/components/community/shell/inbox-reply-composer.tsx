"use client"

import { forwardRef, useCallback, useContext, useState, type ReactNode } from "react"
import { QueryClient, QueryClientContext, QueryClientProvider } from "@tanstack/react-query"
import type { CommunityChannelResource, MentionType } from "@alook/shared"
import { ConversationActivityContext } from "@/contexts/view-activity"
import { isAbortError } from "@/lib/errors"
import type { MentionContext } from "@/lib/community/mention-extension"
import type { InboxChannelReplyOptions, InboxMessageReplyTarget } from "@/lib/community/models/inbox"
import type { SendAttachment } from "@/lib/community/models/message"
import type { Member } from "@/lib/community/models/people"
import { cn } from "@/lib/utils"
import { Composer, type ComposerHandle } from "../messages/composer"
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

export const InboxReplyComposer = forwardRef<ComposerHandle, InboxReplyComposerProps>(
  function InboxReplyComposer(
    {
      channel,
      channelType,
      context,
      members = EMPTY_MEMBERS,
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

    return (
      <EnsureQueryClient>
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
              members={members}
              placeholder={placeholder}
              replyingTo={replyingTo ? {
                authorId: replyingTo.authorId,
                authorName: replyingTo.authorName,
                text: replyingTo.text,
              } : undefined}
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
      </EnsureQueryClient>
    )
  },
)
