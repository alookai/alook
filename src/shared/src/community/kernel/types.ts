import type { BatchItem } from "drizzle-orm/batch";
import type { ChannelRef } from "../cli-contract";
import type { NotificationLevelValue } from "../../constants/community";
import type {
  ChannelBotDefaultPermission,
  ChannelPostingPolicy,
  WriteBlockedReason,
} from "../../lib/community-capabilities";
import type { StoredChannelType } from "../../lib/community-roles";
import type { MessageAuthorRole } from "../../db/community-schema";
import type { InsertedMessageAuthorProfile } from "../../db/queries/community/message-insert-helpers";

export type KernelCursorModel = "participating" | "sparse";

export interface KernelChannelCaps {
  readonly type: StoredChannelType;
  readonly isPrivate: boolean;
  readonly cursorModel: KernelCursorModel;
  readonly participating: boolean;
  readonly maintainHasUnread: boolean;
  readonly defaultNotificationLevel: NotificationLevelValue;
  readonly systemAdvancesVisibleHead: false;
  readonly supportsThreads: boolean;
  readonly supportsForumArchive: boolean;
  readonly usesFloorSeqOnJoin: boolean;
}

export interface KernelChannelHead {
  id: string;
  serverId: string | null;
  categoryId: string | null;
  parentChannelId: string | null;
  parentMessageId: string | null;
  creatorId: string | null;
  name: string | null;
  type: StoredChannelType;
  topic: string | null;
  position: number;
  createdAt: string;
  isPrivate: boolean;
  archived: boolean;
  lastSeq: number;
  lastVisibleSeq: number;
  lastMessageAt: string | null;
  messageCount: number;
  postingPolicy: ChannelPostingPolicy;
  botDefaultPermission: ChannelBotDefaultPermission;
  defaultNotificationLevel: NotificationLevelValue | null;
  parentDefaultNotificationLevel: NotificationLevelValue | null;
  serverDefaultLevel: NotificationLevelValue | null;
}

export type KernelResolveInput =
  | {
      kind: "channel_id";
      channelId: string;
      accountId: string;
      includeCommunicationChecks?: boolean;
    }
  | {
      kind: "ref";
      ref: string;
      accountId: string;
      includeCommunicationChecks?: boolean;
    };

export interface KernelResolvedChannel {
  channel: KernelChannelHead;
  caps: KernelChannelCaps;
  parentChannel?: KernelChannelHead;
  canRead: boolean;
  canWrite: boolean;
  canReact: boolean;
  canManage: boolean;
  writeBlockedReason?: WriteBlockedReason | null;
  isBot: boolean;
  isHiddenBot: boolean;
  isUnattendedPrivateBot: boolean;
  dmOtherUserId: string | null;
  dmPeerIsBot?: boolean;
  dmBlocked: boolean;
  dmAreFriends: boolean;
  serverRole?: string | null;
  viewerReadSeq?: number;
  viewerIsThreadParticipant?: boolean;
  canonicalRef?: ChannelRef;
}

export type KernelResolveFailureCode =
  | "invalid_ref"
  | "not_found"
  | "forbidden"
  | "blocked"
  | "thread_not_found"
  | "invalid_thread_parent";

export type KernelResolveResult =
  | { ok: true; resolved: KernelResolvedChannel }
  | {
      ok: false;
      status: 400 | 403 | 404;
      code: KernelResolveFailureCode;
      error: string;
      parentChannelId?: string;
      rootMessageId?: string;
      canonicalRef?: ChannelRef;
    };

export interface KernelAppendMessageCommand {
  id?: string;
  channelId: string;
  channelType?: StoredChannelType;
  channelIsPrivate?: boolean;
  channelArchived?: boolean;
  isArchivedForumPost?: boolean;
  unarchiveForumOpenerMessageId?: string;
  authorId: string;
  authorKind: "human" | "bot";
  authorRole?: MessageAuthorRole;
  content: string;
  type?: string;
  mentionType?: string | null;
  replyToId?: string | null;
  embeds?: string | null;
  friendshipId?: string | null;
  clientNonce?: string | null;
  expectedSeq?: number;
  initialSeq?: number;
  attachmentIds?: string[];
  attachmentUploadScope?: "bot" | null;
  mentions?: ReadonlyArray<{ userId: string; kind: string }>;
  participants?: ReadonlyArray<{ userId: string; source: string; floorSeq?: number }>;
  questionAssigneeUserIds?: readonly string[];
  forumThread?: { id: string; serverId: string | null; name: string; creatorId?: string; participantIds?: readonly string[] };
  extraStatements?: readonly BatchItem<"sqlite">[];
  includeAuthorProfile?: boolean;
  advanceAuthorRead?: boolean;
  preserveReadStateWhenOtherUnread?: { serverId?: string };
  markReplyMentionRead?: boolean;
  skipNoncePrecheck?: boolean;
  rethrowNonceConflict?: boolean;
  now?: string;
}

export interface KernelMessageRecord {
  id: string;
  channelId: string;
  authorId: string;
  authorRole: MessageAuthorRole;
  content: string;
  type: string;
  mentionType: string | null;
  mentionIdsJson: string | null;
  replyToId: string | null;
  embeds: string | null;
  friendshipId: string | null;
  clientNonce: string | null;
  createdAt: string;
  deletedAt: string | null;
  seq: number;
}

export type KernelAppendMessageResult =
  | {
      kind: "committed";
      message: KernelMessageRecord;
      channelHead: {
        lastSeq: number;
        lastVisibleSeq: number;
        lastMessageAt: string | null;
        messageCount: number;
      };
      readStateRevision: number | null;
      joinedParticipantUserIds?: string[];
      authorProfile?: InsertedMessageAuthorProfile;
      createdThread?: { id: string; name: string; createdAt: string };
      unarchivedForumTags?: string[];
    }
  | { kind: "idempotent_replay"; message: KernelMessageRecord }
  | { kind: "nonce_conflict"; existingChannelId: string; existingMessageId: string }
  | { kind: "unaligned"; expectedSeq: number; currentSeq: number };

export interface KernelAdvanceCursorOptions {
  actorKind: "human" | "bot";
  expectedMessageId?: string;
}

export interface KernelAdvanceCursorResult {
  found: boolean;
  advanced: boolean;
  changed: boolean;
  revision: number;
  readSeq: number;
  readMessageId: string | null;
  readAt: string | null;
  hasUnread: boolean;
}
