import type { CommunityChannelResource, MentionType } from "@alook/shared"
import type { ChannelRefCandidate } from "@/lib/community/channel-ref-extension"
import type { MentionContext } from "@/lib/community/mention-extension"
import type { SendAttachment } from "@/lib/community/models/message"
import type { Member } from "@/lib/community/models/people"

type ComposerMode = "chat" | "forumThreadBody"

export type ComposerReplyTarget = {
  authorId?: string
  authorName: string
  text: string
  quotedText?: string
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

export type ChannelRefCandidateSource = {
  loading: boolean
  failed: boolean
}

export type ComposerHandle = {
  focusEditor: () => void
  insertTextAtCaret: (text: string) => void
  insertMentionAtCaret: (mention: ComposerMention) => void
  submitNow: () => void
  resetAfterSubmit: () => void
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
  onTyping?: () => void
  replyingTo?: ComposerReplyTarget
  onCancelReply?: () => void
  autoFocus?: boolean
  mode?: ComposerMode
  placeholder?: string
  hideEmoji?: boolean
  hideAttach?: boolean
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
  ) => void | Promise<void>
  onAcceptSend?: never
}

export type ComposerProps = ComposerBaseProps &
  (ComposerAcceptedSend | ComposerDeferredSend)
