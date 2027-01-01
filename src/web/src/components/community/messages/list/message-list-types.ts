import type { ReactNode } from "react"
import type { BlockQuotePayload, QuotableMessageSnapshot } from "@/lib/community/messages/message-selection-quote"
import type { FileAttachment, ImagePreview, Msg } from "@/lib/community/models/message"
import type { PrivateEventItem } from "@/lib/community/private-events"
import type { OpenProfile } from "@/components/community/social/profile-types"
import type { MessageNeighborhood, MessagePositionState, MessageRequest } from "@/lib/community/messages/message-position"
import type { ConversationListScope } from "@/lib/community/navigation/conversation-qualification"
import type { EntityKind } from "@/lib/community/models/navigation"
import type { CommunityConversationEntryRead } from "@alook/shared"
import type { BotTask } from "@/lib/community/models/bot-task"
import type { EmptyStateVariantMap } from "@/hooks/community/use-empty-state-telemetry"

export type MessageListProps = {
  channelId?: string
  channel: string
  messages: Msg[]
  privateEvents?: readonly PrivateEventItem[]
  loading?: boolean
  initialLoadError?: Error | null
  targetLoadError?: Error | null
  retryingInitialLoad?: boolean
  onRetryInitialLoad?: () => void
  pinnedIds?: Set<string>
  newDividerBefore?: string
  newBoundary?: CommunityConversationEntryRead["newBoundary"]
  retiredNewTargetId?: string
  typingUsers?: string[]
  typingScope?: string
  composerAccessoryEnd?: ReactNode
  onOpenThread: (id: string) => void
  onOpenProfile?: OpenProfile
  onToggleReaction?: (id: string, emoji: string) => void
  onReact?: (id: string, emoji: string) => void
  onOpenContextId?: (id: string) => void
  onOpenContextSeq?: (seq: number) => void
  onReply?: (id: string) => void
  onQuote?: (id: string, quotedText: string) => void
  onQuoteBlock?: (id: string, block: BlockQuotePayload) => void
  resolveExtraQuotableMessage?: (messageId: string) => QuotableMessageSnapshot | null
  onSubmitDecisionCard?: (messageId: string, content: string, nonce: string) => Promise<{ replyToId: string | null; queued?: boolean }>
  resolveAuthorMentionText?: (authorId: string) => string | null
  onInsertMentionText?: (text: string) => void
  onPin?: (id: string) => void
  onMark?: (id: string) => void
  onCreateThread?: (id: string) => void
  onCopy?: (id: string, selectedText?: string) => void
  onDelete?: (id: string) => Promise<void>
  disableForward?: boolean
  canModerateDelete?: boolean
  onRetry?: (id: string) => void
  onResendMessageText?: (content: string) => void
  onDismiss?: (id: string) => void
  onPreviewImage?: (image: ImagePreview) => void
  onPreviewAttachment?: (attachment: FileAttachment) => void
  resolveUserName?: (userId: string) => string
  scrollToMessageId?: string | null
  initialPositionMessageId?: string | null
  positionEntry?: object | null
  positionScope?: ConversationListScope
  positionDataState?: MessagePositionState
  targetPositionDataState?: MessagePositionState
  messageWindow?: object
  messageNeighborhood?: MessageNeighborhood
  onReadingMessage?: (messageId: string) => void
  onReadingRange?: (topMessageId: string, bottomMessageId?: string) => void
  active?: boolean
  positioningActive?: boolean
  hero?: ReactNode
  hasFloatingTopBar?: boolean
  trailingContent?: ReactNode
  alignTop?: boolean
  kind?: EntityKind
  variant?: "channel" | "dm"
  onScrollRoot?: (el: HTMLDivElement | null) => void
  viewerUserId?: string
  initialScrollReady?: boolean
  preserveInitialPresentation?: boolean
  onScrollTargetConsumed?: (id: string) => void
  onUserTakeover?: () => void
  olderLoadError?: Error | null
  newerLoadError?: Error | null
  presentPending?: boolean
  presentError?: Error | null
  hasMore?: boolean
  historyStartKnown?: boolean
  isFetching?: boolean
  isFetchingOlder?: boolean
  onLoadOlder?: () => MessageRequest | void
  onFillHistory?: () => MessageRequest
  hasMoreNewer?: boolean
  isFetchingNewer?: boolean
  onLoadNewer?: () => MessageRequest | void
  onJumpToPresent?: () => MessageRequest | void
  presentVersion?: number
  presentRequest?: MessageRequest | null
  localSubmitVersion?: number
  unreadCount?: number
  hoverCapable?: boolean
  embedded?: boolean
  secondary?: boolean
  compactOverscan?: boolean
  deferColdSwitchMount?: boolean
  foldMessageChains?: boolean
  tasksByMessageId?: ReadonlyMap<string, BotTask>
  onOpenTask?: (task: BotTask) => void
  emptyStateTelemetry?:
    | { surface: "dm_hero"; variant: EmptyStateVariantMap["dm_hero"] }
    | { surface: "text_channel"; variant: EmptyStateVariantMap["text_channel"] }
}

export type ResolvedMessageListProps = MessageListProps & {
  variant: "channel" | "dm"
  initialScrollReady: boolean
  hoverCapable: boolean
  replierUserIdsByMessageId?: ReadonlyMap<string, readonly string[]>
  onPreviewFoldedImage?: (image: ImagePreview) => void
  resolveMessageSecurityBlockNotice?: (message: Msg) => ReactNode
}
