"use client"

import { forwardRef, useCallback, useContext, useRef, useState, type ReactNode } from "react"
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
    const pendingNonceRef = useRef<{ signature: string; nonce: string } | null>(null)

    const handleDraftChange = useCallback(() => {
      pendingNonceRef.current = null
      setErrorMessage(null)
    }, [])

    const handleCancelReply = useCallback(() => {
      pendingNonceRef.current = null
      setErrorMessage(null)
      onCancelReply?.()
    }, [onCancelReply])

    const handleDeferredSubmit = useCallback(
      async (markdown: string, attachments?: SendAttachment[], mentionType?: MentionType) => {
        const attachmentSig = attachments?.map((item) => `${item.file.name}:${item.file.size}:${item.file.lastModified}`).join(",") ?? ""
        const replyToId = replyingTo?.id
        const signature = `${markdown}\0${replyToId ?? ""}\0${attachmentSig}`
        const nonce = pendingNonceRef.current?.signature === signature
          ? pendingNonceRef.current.nonce
          : generateReplyNonce()
        pendingNonceRef.current = { signature, nonce }
        setErrorMessage(null)
        try {
          const options: InboxChannelReplyOptions = {
            ...(replyToId ? { replyToId } : {}),
            ...(mentionType ? { mentionType } : {}),
            ...(attachments && attachments.length > 0 ? { attachments } : {}),
          }
          const hasOptions = Boolean(options.replyToId || options.mentionType || options.attachments)
          await onSend(markdown, nonce, hasOptions ? options : undefined)
          pendingNonceRef.current = null
          onCancelReply?.()
        } catch (error) {
          if (!isAbortError(error)) {
            setErrorMessage(formatInlineReplyError(error))
          }
          throw error
        }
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
              sendContract="deferred"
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
              onDeferredSubmit={handleDeferredSubmit}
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
