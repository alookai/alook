import type { CommunityChannelResource, MentionType } from "@alook/shared"
import type { AlookPageEmbed } from "@/lib/community/media/open-artifact"
import type { ChannelRefCandidate } from "@/lib/community/messages/channel-ref-extension"
import type { MentionContext } from "@/lib/community/messages/mention-extension"
import type { ComposerQuoteInput, QuoteChipJumpTarget } from "@/lib/community/messages/message-selection-quote"
import type { SendAttachment } from "@/lib/community/models/message"
import type { Member } from "@/lib/community/models/people"

type ComposerMode = "chat" | "forumThreadBody"

export type ComposerReplyTarget = {
  authorId?: string
  authorName: string
  text: string
}

export type ComposerSendMeta = {
  inferredReplyToId?: string
  nonQuoteMarkdown?: string
  page?: AlookPageEmbed
}

export type ComposerMention = {
  id: string
  label: string
}

export type MentionCandidateSource = {
  loading: boolean
  loadingMore?: boolean
  hasMore?: boolean
  failed: boolean
  searchQuery?: string
  searchStatus?:
    | "idle"
    | "loading"
    | "loading-more"
    | "ready"
    | "empty"
    | "error"
  loadMore?: () => void
  retry?: () => void
  search?: (query: string) => void
}

export function toChannelMentionCandidateSource(
  source: Pick<MentionCandidateSource, "loading" | "failed" | "hasMore" | "loadingMore" | "loadMore" | "searchQuery"> & {
    isSearching?: boolean
    searchMembers?: (query: string) => void
  },
  retry: () => void,
): MentionCandidateSource {
  return {
    loading: source.loading,
    failed: source.failed,
    ...(source.failed || source.hasMore || source.isSearching ? { retry } : {}),
    ...(source.hasMore ? { hasMore: true, loadMore: source.loadMore } : {}),
    ...(source.loadingMore ? { loadingMore: true } : {}),
    ...(source.hasMore || source.isSearching ? { search: source.searchMembers, searchQuery: source.searchQuery } : {}),
  }
}

export type ChannelRefCandidateSource = {
  loading: boolean
  failed: boolean
  retry?: () => void
}

export type ComposerHandle = {
  focusEditor: () => void
  insertTextAtCaret: (text: string) => void
  insertMentionAtCaret: (mention: ComposerMention) => void
  insertQuote: (quote: ComposerQuoteInput) => boolean
  submitNow: () => void
  resetAfterSubmit: (options?: { transferFiles?: boolean }) => void
  restoreDraft: (text: string, attachments?: SendAttachment[]) => boolean
  isEmpty: () => boolean
  openFilePicker: () => void
}

type ComposerBaseProps = {
  channel: string
  channelType?: CommunityChannelResource["type"]
  context: MentionContext
  members: Member[]
  mentionCandidates?: MentionCandidateSource
  channelRefCandidates?: ChannelRefCandidate[]
  channelRefCandidateSource?: ChannelRefCandidateSource
  onChannelRefIntent?: () => void
  onJumpToQuote?: (target: QuoteChipJumpTarget) => void
  onTyping?: () => void
  replyingTo?: ComposerReplyTarget
  onCancelReply?: () => void
  autoFocus?: boolean
  shouldAutoFocus?: () => boolean
  deferEditorMount?: boolean
  deferEditorDelayMs?: number
  deferEditorPaused?: boolean
  mode?: ComposerMode
  placeholder?: string
  enableMemes?: boolean
  enableSlashSkills?: boolean
  hideAttach?: boolean
  preserveFocusOnSend?: boolean
  disableSlotQuoteTarget?: boolean
  onDirty?: (hasContent: boolean) => void
  onDraftChange?: () => void
  draftKey?: string
  inputTestId?: string
  sendTestId?: string
  attachTestId?: string
  fileInputTestId?: string
  outerClassName?: string
}

type ComposerAcceptedSend = {
  sendContract: "accepted"
  mode?: "chat"
  onAcceptSend: (
    markdown: string,
    attachments?: SendAttachment[],
    mentionType?: MentionType,
    meta?: ComposerSendMeta,
  ) => boolean
  onDeferredSubmit?: never
}

type ComposerDeferredSend = {
  sendContract: "deferred"
  mode?: ComposerMode
  onDeferredSubmit: (
    markdown: string,
    attachments?: SendAttachment[],
    mentionType?: MentionType,
    meta?: ComposerSendMeta,
  ) => void | Promise<void>
  onAcceptSend?: never
}

export type ComposerProps = ComposerBaseProps &
  (ComposerAcceptedSend | ComposerDeferredSend)
