import type { CommunityUserCore } from "@/lib/community/models/people"
import type { ReactNode } from "react"
import type { MentionType, CommunityResourceProfile } from "@alook/shared"
import type { BlockQuotePayload, ComposerQuoteInput, QuoteChipJumpTarget } from "@/lib/community/messages/message-selection-quote"
import type { FileAttachment, ImagePreview } from "@/lib/community/models/message"
import type { ComposerSendMeta, SendAttachment } from "../composer/composer"
import type { useChannelMessageFeed } from "@/hooks/community/use-channel-message-feed"
import type { ReplyTarget } from "@/lib/community/models/message"
export type { ReplyTarget } from "@/lib/community/models/message"

type MessageFeed = ReturnType<typeof useChannelMessageFeed>

export type Viewer = Pick<CommunityResourceProfile, "id"> & Pick<CommunityUserCore, "name" | "avatar">

export type MessageUiHandlers = {
  navigate?: (serverId: string, channelId: string, options?: { seq?: number }) => void
  navigatePath?: (path: string) => void
  previewImage?: (image: ImagePreview) => void
  previewAttachment?: (attachment: FileAttachment) => void
}

export type MessageContextTarget = {
  serverId: string | null
  channelId: string
  label: string
} & ({ seq: number; messageId?: never } | { messageId: string; seq?: never })

export type MessageActions = {
  onToggleReaction: (id: string, emoji: string) => void
  onReact: (id: string, emoji: string) => void
  onReply: (id: string) => void
  onQuote: (id: string, quotedText: string) => void
  onQuoteBlock: (id: string, block: BlockQuotePayload) => void
  onPin: (id: string) => void
  onUnpin: (id: string) => void
  onMark: (id: string) => void
  onCreateThread: (id: string) => Promise<void>
  onCopy: (id: string, selectedText?: string) => void
  onDelete: (id: string) => Promise<void>
  onRetry: (id: string) => void
  onDismiss: (id: string) => void
  onPreviewImage: (image: ImagePreview) => void
  onPreviewAttachment: (attachment: FileAttachment) => void
}

export type MessageChannelControllerValue = {
  feed: MessageFeed
  pinnedIds: Set<string>
  replyTo: ReplyTarget | null
  setReplyTo: (reply: ReplyTarget | null) => void
  clearReply?: () => void
  scrollTargetId: string | null
  setScrollTargetId: (targetId: string | null) => void
  consumeScrollTarget: (targetId: string) => void
  onUserTakeover?: () => void
  contextTarget: MessageContextTarget | null
  setContextTarget: (target: MessageContextTarget | null) => void
  openContextId: (id: string) => void
  openContextSeq: (seq: number) => void
  onSheetReply: (target: ReplyTarget, source?: { channelId: string; serverId?: string | null }) => void
  jumpToSeq: (seq: number) => void
  jumpToQuote: (target: QuoteChipJumpTarget) => void
  messageActions: MessageActions
  threadActions: Omit<MessageActions, "onCreateThread"> & { onCreateThread: undefined }
  acceptMessage: (
    markdown: string,
    attachments?: SendAttachment[],
    mentionType?: MentionType,
    meta?: ComposerSendMeta,
  ) => boolean
  sendDecisionReply: (
    messageId: string,
    content: string,
    nonce: string,
  ) => Promise<{ replyToId: string | null; queued?: boolean }>
  localSubmitVersion: number
  handleTyping: () => void
  typingScope: string
  typingUsers?: string[]
}

export type MessageChannelControllerProps = {
  channelId: string
  serverId: string | null
  serverParam: string | null
  channelName: string
  forumParentChannelId?: string
  viewer: Viewer
  anchorMessageId?: string | null
  anchorSeq?: number | null
  silentAnchorRestore?: boolean
  feed: MessageFeed
  uiHandlers: MessageUiHandlers
  onOpenThread: (threadId: string) => void
  onOpenPinned: () => void
  onInsertQuote?: (quote: ComposerQuoteInput) => void
  resolveUserName: (userId: string) => string
  children: (controller: MessageChannelControllerValue) => ReactNode
}
