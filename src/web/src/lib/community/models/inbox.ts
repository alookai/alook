import type {
  AttentionIncludedWorkThreadPendingInput,
  CommunityChannelResource,
  MentionKind,
  MentionType,
  WorkPendingInput,
  WorkThreadStatus,
} from "@alook/shared"
import type { EntityKind } from "./navigation"
import type { FileAttachment, ImagePreview, Msg, RenderMsg, SendAttachment } from "./message"
import type { GroupDmMemberPreview, Presence } from "./people"
import type { AlookPageOpenTarget } from "../media/open-artifact"

// ── Mentions / inbox ─────────────────────────────────────────────────────────
export type Mention = {
  id: string
  // "mention" (@-mention) vs "reply" (reply to your message). Drives the row
  // label ("mentioned you" vs "replied to you"). Optional for back-compat with
  // any cached payload written before the field existed.
  kind?: MentionKind
  server: string
  serverId?: string
  channel: string
  channelId?: string
  m: Msg
  /** Canonical owners are still hydrating; render a keyed local skeleton. */
  pending?: boolean
}

export type InboxMessageReplyTarget = {
  id: string
  authorId?: string
  authorName: string
  text: string
}

export type InboxReplyJumpTarget = {
  channelId: string
  serverId?: string | null
  messageId: string
}

export type InboxChannelReplyOptions = {
  replyToId?: string
  mentionType?: MentionType
  attachments?: SendAttachment[]
}

export type InboxUnreadMessagesInput = {
  channelId: string
  channelType?: CommunityChannelResource["type"]
  throughSeq: number
  mentions: Mention[]
  mentionsOnly?: boolean
  openForumPosts?: ReadonlyMap<string, () => void>
  onOpenForumPost?: (post: {
    channelId: string
    channelName: string
    openerMessageId: string
    openerSeq?: number
    lastMessageAt: string
  }) => void
  continuation?: boolean
  viewerUserId?: string | null
  onSubmitDecisionCard?: (
    channelId: string,
    messageId: string,
    content: string,
    nonce: string,
  ) => Promise<{ replyToId: string | null }>
  onToggleReaction?: (messageId: string, emoji: string) => void
  onReact?: (messageId: string, emoji: string) => void
  onCopyMessage?: (message: RenderMsg, selectedText?: string) => void
  onReplyMessage?: (target: InboxMessageReplyTarget) => void
  onOpenReplyTarget?: (messageId: string) => void
  onPreviewImage?: (image: ImagePreview) => void
  onPreviewAttachment?: (attachment: FileAttachment) => void
  onOpenPage?: (page: AlookPageOpenTarget) => void
  activeTodosByMessageId?: ReadonlyMap<string, InboxTodo>
  onSelectTodo?: (todoId: string) => void
}

// A single per-user saved ("marked") message, as returned by
// `/api/community/users/me/marks`. Cross-channel newest-first — each row carries
// the serverId + channelId + seq needed to deep-link back to the message
// (unlike a Mention, which only opens the channel, a Marked row jumps to the
// exact message via the `?seq=<seq>` deep-link). `id` is the mark row's own id,
// used to unmark from the list.
export type Marked = {
  id: string // the mark row id (for DELETE / list removal)
  // A DM has no server: `serverId` is null and `server` may be the peer's name
  // or empty. The null serverId is the discriminator the jump uses — server
  // rows deep-link via `?seq=`, DM rows navigate to `/c/me/<channelId>?seq=`.
  server: string
  serverId: string | null
  channel: string
  // For a server message this is the channel id; for a DM it's the DM channel
  // id, which is also the frontend `/c/me/<id>` route param.
  channelId: string
  // Legacy cached payloads may include the parent for read/grouping metadata.
  // Flat channel navigation never encodes it as a route segment.
  parentChannelId?: string | null
  // Shared bot progress note & timestamps attached to the mark row (present on
  // `/api/community/bots/[id]/marks`, optional for older cached payloads).
  note?: string | null
  markedAt?: string
  noteUpdatedAt?: string
  m: Msg
}

// A single unread child thread nested under its parent channel.
export type UnreadChild = {
  channelId: string
  channelName: string
  // Raw stored channel type — drives the inbox entity icon (thread →
  // MessagesSquare). Optional for backward-compat with cached responses.
  type?: EntityKind
  lastMessageAt: string
  lastUnreadSeq?: number
  unreadCount?: number
  mentionCount: number
  mentionsOnly?: boolean
  // Required together when canonical parent-opener metadata is available.
  // The child id remains the navigation target; opener seq belongs to the
  // independent parent-channel progressive read cursor.
  parentChannelId?: string
  openerMessageId?: string
  openerSeq?: number
  openerUnread?: boolean
}

type UnreadForumOpener = UnreadChild & {
  openerMessageId: string
  openerSeq: number
  openerUnread: true
}

// "Unreads" — channels with unread messages, grouped by server. Each channel
// may carry `children` (unread child threads) rendered as indented
// sub-rows; a parent can appear solely to host unread children.
export type UnreadChannel = {
  channelId: string
  channelName: string
  // Raw stored channel type — drives the inbox entity icon so a forum
  // channel shows the forum glyph, not a generic hash.
  type?: EntityKind
  lastMessageAt: string
  lastUnreadSeq?: number
  unreadCount?: number
  mentionCount: number
  mentionsOnly?: boolean
  hasDirectUnread?: boolean
  children: UnreadChild[]
  forumOpeners?: UnreadForumOpener[]
}

export type UnreadServer = {
  serverId: string
  serverName: string
  serverIcon?: string | null
  channels: UnreadChannel[]
}

// "Unreads" — DMs with unread messages, rendered as a flat sibling section
// under the same Unreads tab as channels.
export type UnreadDm = {
  unreadCount?: number
  // The DM's channel id (a DM is a channel now). Kept as the row's stable key
  // and the value passed to `onOpenDm` / the `/c/me/:id` route.
  channelId: string
  kind?: "dm" | "group_dm" | "group_dm_thread"
  parentChannelId?: string
  threadName?: string
  otherUserId: string
  otherUserName: string
  otherUserDiscriminator: string
  otherUserAvatar: string
  otherUserAvatarVersion: number
  memberCount?: number
  memberPreviews?: GroupDmMemberPreview[]
  lastMessageAt: string
  lastUnreadSeq?: number
  mentionsOnly?: boolean
}

export type InboxFriendRequest = {
  id: string
  userId: string
  name: string
  avatar: string
  avatarVersion: number | null
  createdAt: string
  pendingIdentity?: boolean
}

export type InboxTodo = {
  id: string
  messageId: string
  channelId: string
  serverId: string | null
  server: string
  channel: string
  parentChannelId?: string | null
  createdAt: string
  m: Msg
}

export type InboxPinnedDm = {
  channelId: string
  kind: "dm" | "group_dm"
  name: string
  userId: string
  discriminator?: string
  avatar: string
  presence?: Presence
  memberCount?: number
  memberPreviews?: GroupDmMemberPreview[]
  preview?: string
  activityAt?: string
  pinnedAt?: string | null
  unread: boolean
  unreadCount?: number
}

export type UnreadWorkThread = {
  channelId: string
  title: string
  status: WorkThreadStatus
  needsInput: boolean
  lastMessageAt: string
  lastUnreadSeq: number
  unreadCount?: number
  pendingInput?: AttentionIncludedWorkThreadPendingInput | null
  hydratedPendingInput?: WorkPendingInput | null
}

export type InboxWorkThreadRespondPayload = {
  requestId: string
  turnId: string
  optionId?: string
  text?: string
  approved?: boolean
}
