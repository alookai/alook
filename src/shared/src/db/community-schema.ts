import {
  sqliteTable,
  text,
  integer,
  check,
  index,
  unique,
  uniqueIndex,
  primaryKey,
  type SQLiteTableWithColumns,
} from "drizzle-orm/sqlite-core";
import { and, desc, eq, isNotNull, isNull, not, sql } from "drizzle-orm";
import { nanoid } from "nanoid";
import type { AccessMode } from "../lib/community-capabilities";
import type { PartnerThemePackStatus } from "../community/partner-theme-pack";
import type { ServerBadge } from "../community/resources";
import type { ServerRailEntry } from "../community/server-rail";
import { user } from "./schema";

export const communityServer = sqliteTable(
  "community_server",
  {
    id: text("id").primaryKey().$defaultFn(() => nanoid()),
    name: text("name").notNull(),
    discriminator: text("discriminator").notNull().default("0000"),
    description: text("description").default(""),
    icon: text("icon"),
    badge: text("badge").$type<ServerBadge>(),
    ownerId: text("owner_id")
      .notNull()
      .references(() => user.id, { onDelete: "restrict" }),
    createdAt: text("created_at").notNull().$defaultFn(() => new Date().toISOString()),
    invitePolicy: text("invite_policy").notNull().default("everyone"),
    privateChannelCreatePolicy: text("private_channel_create_policy").notNull().default("everyone"),
    defaultNotificationLevel: text("default_notification_level").notNull().default("all"),
    theme: text("theme"),
  },
  /* istanbul ignore next -- exercised by real D1 migration/runtime */
  (t) => [
    index("idx_community_server_owner_id_lookup").on(t.ownerId),
    // Unique server handle `name#discriminator` — the server-segment address
    // anchor, so a ref `/name#disc/...` resolves to exactly one server. Mirrors
    // the user `(name, discriminator)` handle. Source of truth:
    // migration 0079_community_server_discriminator.sql. NOCASE on `name` there
    // so the DB ruler folds identically to resolveServerByNameForMember's
    // `COLLATE NOCASE` lookup (the index/resolver alignment migration 0075
    // established for top-level channel names). Plain `.on()` here can't express
    // COLLATE — the migration is authoritative. No `deletedAt` clause: servers
    // are not soft-deleted (community_server has no deletedAt column), unlike the
    // user index's partial `WHERE deletedAt IS NULL` (0055).
    uniqueIndex("idx_community_server_name_discriminator").on(t.name, t.discriminator),
  ]
);

export const communityCategory = sqliteTable(
  "community_category",
  {
    id: text("id").primaryKey().$defaultFn(() => nanoid()),
    serverId: text("server_id")
      .notNull()
      .references(() => communityServer.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    position: integer("position").default(0),
    private: integer("private").default(0),
    creatorId: text("creator_id").references(() => user.id, { onDelete: "set null" }),
  },
  (t) => [
    index("idx_community_category_creator_id_lookup").on(t.creatorId),
    unique("uq_category_server_name").on(t.serverId, t.name)]
);

// 3. community_channel
// `type`: text | forum | thread | dm. DMs have server_id + name NULL (no
// server, no name); their two participants are relation='access'
// community_channel_member rows.
export const communityChannel: SQLiteTableWithColumns<any> = sqliteTable(
  "community_channel",
  {
    id: text("id").primaryKey().$defaultFn(() => nanoid()),
    serverId: text("server_id").references(() => communityServer.id, {
      onDelete: "cascade",
    }),
    categoryId: text("category_id").references(() => communityCategory.id, {
      onDelete: "set null",
    }),
    name: text("name"),
    type: text("type").notNull().default("text"),
    topic: text("topic").default(""),
    position: integer("position").default(0),
    parentChannelId: text("parent_channel_id").references(() => communityChannel.id, {
      onDelete: "cascade",
    }),
    creatorId: text("creator_id").references(() => user.id, { onDelete: "set null" }),
    messageCount: integer("message_count").default(0),
    archived: integer("archived").default(0),
    parentMessageId: text("parent_message_id").references(() => communityMessage.id, {
      onDelete: "cascade",
    }),
    lastMessageAt: text("last_message_at"),
    createdAt: text("created_at").notNull().$defaultFn(() => new Date().toISOString()),
    postingPolicy: text("posting_policy").notNull().default("everyone"),
    botDefaultPermission: text("bot_default_permission").notNull().default("write"),
    defaultNotificationLevel: text("default_notification_level"),
    lastSeq: integer("last_seq").notNull().default(0),
    lastVisibleSeq: integer("last_visible_seq").notNull().default(0),
  },
  (t) => [
    index("idx_community_channel_creator_id_lookup").on(t.creatorId),
    index("idx_community_channel_category_id_lookup").on(t.categoryId),
    index("idx_channel_server_position").on(t.serverId, t.position),
    index("idx_channel_server_top_position")
      .on(t.serverId, t.position)
      .where(sql`parent_channel_id IS NULL`),
    index("idx_channel_server_last_message").on(t.serverId, t.lastMessageAt),
    index("idx_channel_parent").on(t.parentChannelId),
    // schema-drift: `idx_channel_parent_activity` is a partial expression index
    // `(parent_channel_id, coalesce(last_message_at, created_at) DESC, id DESC) WHERE parent_channel_id IS NOT NULL`
    // created in migration 0135_community_audit_batch2_indexes.sql.
    index("idx_channel_forum_created")
      .on(t.parentChannelId, desc(t.createdAt), desc(t.id))
      .where(and(eq(t.type, "thread"), eq(t.archived, 0), isNotNull(t.parentMessageId))!),
    index("idx_channel_forum_created_all")
      .on(t.parentChannelId, desc(t.createdAt), desc(t.id))
      .where(and(eq(t.type, "thread"), not(isNull(t.parentMessageId)))!),
    // Partial unique — top-level channel names are unique per server.
    // Source of truth: migration 0057_channel_unique_name.sql. Threads
    // (parent_channel_id NOT NULL) are exempt by design.
    uniqueIndex("idx_channel_server_name")
      .on(t.serverId, t.name)
      .where(sql`parent_channel_id IS NULL`),
  ]
);

// 3b. community_channel_member
// Two axes on one table, split by `relation`:
//   - "access" — gates private units: a top-level channel in a PRIVATE
//     category, a forum, or a DM (a DM's two participants are access rows).
//     Public/uncategorized channels imply access via server membership.
//   - "notify" — a child thread's participant (notification) set. A message
//     reaches only the thread's notify members, never its whole parent channel.
// A user may hold BOTH an access and a notify row for the same channel, so the
// unique key is (channel_id, user_id, relation). `source` records how the row
// arose: mention | spoke | added.
export const communityChannelMember = sqliteTable(
  "community_channel_member",
  {
    id: text("id").primaryKey().$defaultFn(() => nanoid()),
    channelId: text("channel_id")
      .notNull()
      .references(() => communityChannel.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    relation: text("relation").notNull().default("access"),
    source: text("source").notNull().default("added"),
    addedBy: text("added_by").references(() => user.id, { onDelete: "set null" }),
    addedAt: text("added_at").notNull().$defaultFn(() => new Date().toISOString()),
  },
  (t) => [
    index("idx_community_channel_member_added_by_lookup").on(t.addedBy),
    unique("uq_channel_member").on(t.channelId, t.userId, t.relation),
    index("idx_channel_member_channel_relation_user").on(t.channelId, t.relation, t.userId),
    index("idx_channel_member_channel_relation_added_user").on(t.channelId, t.relation, t.addedAt, t.userId),
    index("idx_channel_member_user").on(t.userId),
    index("idx_channel_member_user_relation_channel").on(t.userId, t.relation, t.channelId),
  ]
);

export const communityMessage = sqliteTable(
  "community_message",
  {
    id: text("id").primaryKey().$defaultFn(() => nanoid()),
    authorId: text("author_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    content: text("content").notNull().default(""),
    type: text("type").notNull().default("default"),
    mentionType: text("mention_type"),
    replyToId: text("reply_to_id"), // Logical reference, no FK
    embeds: text("embeds"),
    createdAt: text("created_at").notNull().$defaultFn(() => new Date().toISOString()),
    channelId: text("channel_id")
      .notNull()
      .references(() => communityChannel.id, {
        onDelete: "cascade",
      }),
    // Per-channel monotonic sequence, assigned atomically via
    // `community_channel.last_seq` (see community/kernel/append.ts `appendMessage`).
    // 0 is a legacy sentinel for pre-migration rows — never addressable by
    // seq. Uniqueness enforced by partial indexes in migration 0052 (excluded
    // here since Drizzle doesn't support partial indexes in the schema DSL).
    seq: integer("seq").notNull().default(0),
    // Back-reference to the friendship an approval card renders (migration
    // 0065). Populated on approval-card DM messages only; null everywhere else.
    // ON DELETE SET NULL — unfriending nulls the card back-ref; the message
    // falls back to its stored text. The partial index
    // idx_message_friendship (friendship_id IS NOT NULL) lives in the migration.
    friendshipId: text("friendship_id").references(
      (): any => communityFriendship.id,
      { onDelete: "set null" }
    ),
    // Client-supplied idempotency key (mutation-idempotency plan). A logical
    // send generates one nonce and REUSES it across retries; the server
    // dedupes on (author_id, client_nonce) BEFORE claiming a seq, so a resend
    // over a response-losing gateway returns the first row instead of inserting
    // a duplicate. NULL = legacy / no-nonce send = today's behavior (never
    // deduped). Partial unique index (author_id, client_nonce) WHERE
    // client_nonce IS NOT NULL lives in the migration (Drizzle DSL can't
    // express partial indexes — same as the seq partial indexes above).
    clientNonce: text("client_nonce"),
    deletedAt: text("deleted_at"),
    authorRole: text("author_role").$type<MessageAuthorRole>().notNull().default("member"),
    mentionIdsJson: text("mention_ids_json"),
  },
  (t) => [
    index("idx_community_message_author_id_lookup").on(t.authorId),
    index("idx_message_channel_seq").on(t.channelId, t.seq),
    index("idx_message_channel_created").on(t.channelId, t.createdAt),
    index("idx_message_channel_mention_created").on(
      t.channelId,
      t.mentionType,
      t.createdAt
    ),
    index("idx_community_message_channel_reply_author")
      .on(t.channelId, t.replyToId, t.authorId)
      .where(sql`${t.replyToId} IS NOT NULL`),
    index("idx_message_channel_reply_seq")
      .on(t.channelId, t.replyToId, t.seq)
      .where(sql`${t.replyToId} IS NOT NULL`),
  ]
);

export const communityQuestionTodo = sqliteTable(
  "community_question_todo",
  {
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    messageId: text("message_id")
      .notNull()
      .references(() => communityMessage.id, { onDelete: "cascade" }),
    channelId: text("channel_id")
      .notNull()
      .references(() => communityChannel.id, { onDelete: "cascade" }),
    createdAt: text("created_at").notNull().$defaultFn(() => new Date().toISOString()),
    dismissedAt: text("dismissed_at"),
    answeredAt: text("answered_at"),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.messageId] }),
    index("idx_community_question_todo_user_active")
      .on(t.userId, desc(t.createdAt), desc(t.messageId))
      .where(isNull(t.dismissedAt)),
    index("idx_community_question_todo_user_pending")
      .on(t.userId, desc(t.createdAt), desc(t.messageId))
      .where(sql`${t.dismissedAt} IS NULL AND ${t.answeredAt} IS NULL`),
    index("idx_community_question_todo_message_id_lookup").on(t.messageId),
    index("idx_community_question_todo_channel_id_lookup").on(t.channelId),
  ]
);

export const communityServerMember = sqliteTable(
  "community_server_member",
  {
    id: text("id").primaryKey().$defaultFn(() => nanoid()),
    serverId: text("server_id")
      .notNull()
      .references(() => communityServer.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    role: text("role").default("member"),
    joinedAt: text("joined_at").notNull().$defaultFn(() => new Date().toISOString()),
    allowBotInPrivateWithoutOwner: integer("allow_bot_in_private_without_owner", { mode: "boolean" }).notNull().default(false),
    hideMyBots: integer("hide_my_bots", { mode: "boolean" }).notNull().default(true),
    botAccessMode: text("bot_access_mode").$type<AccessMode>().notNull().default("read_write"),
  },
  (t) => [
    unique("uq_server_member_server_user").on(t.serverId, t.userId),
    index("idx_server_member_user").on(t.userId),

    index("idx_server_member_server_joined").on(t.serverId, t.joinedAt),
  ]
);

export const communityServerRail = sqliteTable("community_server_rail", {
  userId: text("user_id").primaryKey().references(() => user.id, { onDelete: "cascade" }),
  entries: text("entries", { mode: "json" }).$type<ServerRailEntry[]>().notNull(),
});

export const communityServerFolder = sqliteTable(
  "community_server_folder",
  {
    id: text("id").primaryKey().$defaultFn(() => nanoid()),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
  },
  (t) => [index("idx_server_folder_user").on(t.userId)]
);

export const communityServerFolderItem = sqliteTable(
  "community_server_folder_item",
  {
    folderId: text("folder_id")
      .notNull()
      .references(() => communityServerFolder.id, { onDelete: "cascade" }),
    serverId: text("server_id")
      .notNull()
      .references(() => communityServer.id, { onDelete: "cascade" }),
    position: integer("position").default(0),
  },
  (t) => [
    index("idx_community_server_folder_item_server_id_lookup").on(t.serverId),
    primaryKey({ columns: [t.folderId, t.serverId] }),
    index("idx_server_folder_item_folder_position").on(t.folderId, t.position),
  ]
);

export const communityServerInvite = sqliteTable(
  "community_server_invite",
  {
    id: text("id").primaryKey().$defaultFn(() => nanoid()),
    serverId: text("server_id")
      .notNull()
      .references(() => communityServer.id, { onDelete: "cascade" }),
    createdBy: text("created_by").references(() => user.id, { onDelete: "set null" }),
    token: text("token")
      .unique()
      .notNull()
      .$defaultFn(() => nanoid(10)),
    maxUses: integer("max_uses"),
    uses: integer("uses").default(0),
    expiresAt: text("expires_at"),
    createdAt: text("created_at").notNull().$defaultFn(() => new Date().toISOString()),
  },

  (t) => [
    index("idx_community_server_invite_created_by_lookup").on(t.createdBy),
    index("idx_server_invite_server").on(t.serverId)]
);

export const communityServerBan = sqliteTable(
  "community_server_ban",
  {
    serverId: text("server_id")
      .notNull()
      .references(() => communityServer.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    bannedBy: text("banned_by").references(() => user.id, { onDelete: "set null" }),
    reason: text("reason"),
    createdAt: text("created_at").notNull().$defaultFn(() => new Date().toISOString()),
  },
  (t) => [
    primaryKey({ columns: [t.serverId, t.userId] }),
    index("idx_community_server_ban_server_created").on(t.serverId, desc(t.createdAt), desc(t.userId)),
    index("idx_community_server_ban_banned_by_lookup").on(t.bannedBy),
    index("idx_community_server_ban_user_lookup").on(t.userId),
  ]
);

// 11. community_friendship
//
// schema-drift: `uq_friendship_active` is a partial unique index over the
// UNORDERED pair — MIN(requester_id, addressee_id), MAX(...) WHERE status IN
// ('pending','accepted') — which Drizzle's index DSL can't express (no
// function-expression column support). It is enforced only in migration
// 0065_unified_friendship_approval.sql; D1 enforces it at runtime. Keep the two
// in sync manually. Drizzle's role for that index here is documentation.
export const communityFriendship = sqliteTable(
  "community_friendship",
  {
    id: text("id").primaryKey().$defaultFn(() => nanoid()),
    requesterId: text("requester_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    addresseeId: text("addressee_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    // 'pending' | 'accepted' | 'blocked' | 'denied' | 'superseded' | 'cancelled'.
    // 'denied' / 'superseded' / 'cancelled' are terminal (set `resolvedAt`).
    status: text("status").notNull().default("pending"),
    // Whose owner-approval this row is currently waiting on. Null for
    // human↔human (no gate). In J3 it walks requester-owner → addressee-owner.
    needsOwnerApproval: text("needs_owner_approval").references(() => user.id),
    blockerId: text("blocker_id"),
    createdAt: text("created_at").notNull().$defaultFn(() => new Date().toISOString()),
    updatedAt: text("updated_at").notNull().$defaultFn(() => new Date().toISOString()),
    // Terminal timestamp for accepted/denied/superseded rows.
    resolvedAt: text("resolved_at"),
  },
  (t) => [
    index("idx_community_friendship_needs_owner_approval_lookup").on(t.needsOwnerApproval),
    index("idx_friendship_addressee_status").on(t.addresseeId, t.status),
    index("idx_friendship_requester_status").on(t.requesterId, t.status),
  ]
);

export type MessageAuthorRole = "member";

export const accountChannelCursor = sqliteTable(
  "account_channel_cursor",
  {
    accountId: text("account_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    channelId: text("channel_id")
      .notNull()
      .references(() => communityChannel.id, { onDelete: "cascade" }),
    participating: integer("participating").notNull().default(0),
    floorSeq: integer("floor_seq").notNull().default(0),
    readSeq: integer("read_seq").notNull().default(0),
    readMessageId: text("read_message_id"),
    readAt: text("read_at"),
    hasUnread: integer("has_unread").notNull().default(0),
    updatedRev: integer("updated_rev").notNull().default(0),
  },
  (t) => [
    primaryKey({ columns: [t.accountId, t.channelId] }),
    index("idx_cursor_account_unread")
      .on(t.accountId, t.channelId)
      .where(sql`${t.participating} = 1 AND ${t.hasUnread} = 1`),
    index("idx_cursor_channel_part_account").on(t.channelId, t.participating, t.accountId),
    index("idx_cursor_account_rev").on(t.accountId, t.updatedRev),
    index("idx_cursor_read_message_id")
      .on(t.readMessageId)
      .where(sql`${t.readMessageId} IS NOT NULL`),
  ],
);

export type AccountChannelCursorRow = typeof accountChannelCursor.$inferSelect;

export const communityReadStateRevision = sqliteTable("community_read_state_revision", {
  userId: text("user_id")
    .primaryKey()
    .references(/* istanbul ignore next -- exercised by real D1 migration/runtime */ () => user.id, { onDelete: "cascade" }),
  revision: integer("revision").notNull().default(0),
  fullSyncRevision: integer("full_sync_revision").notNull().default(0),
});

export const communityReaction = sqliteTable(
  "community_reaction",
  {
    id: text("id").primaryKey().$defaultFn(() => nanoid()),
    messageId: text("message_id")
      .notNull()
      .references(() => communityMessage.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    emoji: text("emoji").notNull(),
    createdAt: text("created_at").notNull().$defaultFn(() => new Date().toISOString()),
  },
  (t) => [
    index("idx_community_reaction_user_id_lookup").on(t.userId),
    unique("uq_reaction_message_user_emoji").on(t.messageId, t.userId, t.emoji),
    index("idx_reaction_message").on(t.messageId),
    index("idx_reaction_message_emoji_created").on(t.messageId, t.emoji, t.createdAt, t.userId),
  ]
);

export type AttachmentUploadScope = "human" | "bot" | "remote_clone" | "im_inbound";

export const communityAttachment = sqliteTable(
  "community_attachment",
  {
    id: text("id").primaryKey().$defaultFn(() => nanoid()),
    uploaderId: text("uploader_id").notNull(),
    r2Key: text("r2_key").notNull(),
    thumbnailR2Key: text("thumbnail_r2_key"),
    filename: text("filename").notNull(),
    contentType: text("content_type"),
    size: integer("size"),
    width: integer("width"),
    height: integer("height"),
    piiFilters: text("pii_filters"),
    displayMode: text("display_mode"),
    uploadScope: text("upload_scope").$type<AttachmentUploadScope>().notNull().default("human"),
    remoteMachineId: text("remote_machine_id"),
    createdAt: text("created_at").notNull().$defaultFn(() => new Date().toISOString()),
  },
  (t) => [
    index("idx_attachment_uploader").on(t.uploaderId),
    index("idx_attachment_r2_key").on(t.r2Key),
    index("idx_attachment_thumbnail_r2_key").on(t.thumbnailR2Key),
    index("idx_attachment_created_at").on(t.createdAt, t.id),
  ]
);

export const communityMessageAttachment = sqliteTable(
  "community_message_attachment",
  {
    messageId: text("message_id").notNull().references(() => communityMessage.id, { onDelete: "cascade" }),
    attachmentId: text("attachment_id").notNull().references(() => communityAttachment.id, { onDelete: "restrict" }),
    position: integer("position").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.messageId, t.attachmentId] }),
    unique("uq_message_attachment_position").on(t.messageId, t.position),
    index("idx_message_attachment_file").on(t.attachmentId, t.messageId),
  ]
);

export const communityPin = sqliteTable(
  "community_pin",
  {
    id: text("id").primaryKey().$defaultFn(() => nanoid()),
    channelId: text("channel_id")
      .notNull()
      .references(() => communityChannel.id, { onDelete: "cascade" }),
    messageId: text("message_id")
      .notNull()
      .references(() => communityMessage.id, { onDelete: "cascade" }),
    pinnedBy: text("pinned_by").references(() => user.id, { onDelete: "set null" }),
    createdAt: text("created_at").notNull().$defaultFn(() => new Date().toISOString()),
  },
  (t) => [
    index("idx_community_pin_pinned_by_lookup").on(t.pinnedBy),
    index("idx_community_pin_message_id_lookup").on(t.messageId),
    unique("uq_pin_channel_message").on(t.channelId, t.messageId),
    index("idx_pin_channel").on(t.channelId),
  ]
);

// 16. community_mention
// `kind` distinguishes how the mention was created:
//   - "mention" — explicit @user / @everyone in the message body
//   - "reply"   — message replies to one of the user's earlier messages
// The Mentions tab only surfaces kind="mention"; the For You tab uses both.
export const communityMention = sqliteTable(
  "community_mention",
  {
    id: text("id").primaryKey().$defaultFn(() => nanoid()),
    messageId: text("message_id")
      .notNull()
      .references(() => communityMessage.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    kind: text("kind").notNull().default("mention"),
    read: integer("read").default(0),
    createdAt: text("created_at"),
    channelId: text("channel_id"),
    messageSeq: integer("message_seq"),
  },
  (t) => [
    index("idx_mention_user_read").on(t.userId, t.read),
    index("idx_mention_user_unread_created")
      .on(t.userId, desc(t.createdAt))
      .where(sql`${t.read} = 0`),
    index("idx_mention_message").on(t.messageId),
    index("idx_mention_user_channel_seq").on(t.userId, t.channelId, t.messageSeq, t.messageId),
    index("idx_mention_user_channel_unread_seq")
      .on(t.userId, t.channelId, t.messageSeq, t.id)
      .where(sql`${t.read} = 0`),
  ]
);

export const UNREAD_MENTION_SQL = sql`${communityMention.read} = 0`;

// 17. community_user_profile
// NOTE: userId is the PRIMARY KEY, not a separate id
export const communityUserProfile = sqliteTable("community_user_profile", {
  userId: text("user_id")
    .primaryKey()
    .references(() => user.id, { onDelete: "cascade" }),
  aboutMe: text("about_me").default(""),
  bannerColor: text("banner_color"),
  // Custom status (emoji + short term) — e.g. "🎧" + "Vibing". Both nullable:
  // no row / null columns means "no status set". See migration 0056.
  statusEmoji: text("status_emoji"),
  statusText: text("status_text").default(""),
  notifyBotMemoryUpdates: integer("notify_bot_memory_updates").notNull().default(1),
});

// 18. community_notification_setting
// CHECK constraint (in migration SQL): exactly one of serverId/channelId is non-null
// Partial unique indexes will be in migration SQL
export const communityNotificationSetting = sqliteTable(
  "community_notification_setting",
  {
    id: text("id").primaryKey().$defaultFn(() => nanoid()),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    serverId: text("server_id").references(() => communityServer.id, {
      onDelete: "cascade",
    }),
    channelId: text("channel_id").references(() => communityChannel.id, {
      onDelete: "cascade",
    }),
    level: text("level").notNull().default("all"),
  },
  (t) => [
    index("idx_community_notification_setting_channel_id_lookup").on(t.channelId),
    index("idx_community_notification_setting_server_id_lookup").on(t.serverId),
    index("idx_notification_setting_user").on(t.userId)]
);

// One durable row per native app installation. Tokens are encrypted before
// this table boundary; the hash is only a possession check for safe account
// transfer and must never be used as a provider credential.
export const communityPushDevice = sqliteTable(
  "community_push_device",
  {
    id: text("id").primaryKey().$defaultFn(() => "cpd_" + nanoid()),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    installationId: text("installation_id").notNull(),
    platform: text("platform").notNull(),
    providerEnvironment: text("provider_environment").notNull(),
    providerTokenEncrypted: text("provider_token_encrypted").notNull(),
    providerTokenHash: text("provider_token_hash").notNull(),
    appVersion: text("app_version"),
    capabilities: integer("capabilities").notNull().default(0),
    liveActivityStartTokenEncrypted: text("live_activity_start_token_encrypted"),
    liveActivityPushTokenEncrypted: text("live_activity_push_token_encrypted"),
    liveActivityUpdatedAt: text("live_activity_updated_at"),
    directReplyTokenHash: text("direct_reply_token_hash"),
    directReplyTokenIssuedAt: text("direct_reply_token_issued_at"),
    lastSeenAt: text("last_seen_at").notNull().$defaultFn(() => new Date().toISOString()),
    disabledAt: text("disabled_at"),
    createdAt: text("created_at").notNull().$defaultFn(() => new Date().toISOString()),
    updatedAt: text("updated_at").notNull().$defaultFn(() => new Date().toISOString()),
  },
  (t) => [
    unique("uq_push_device_installation").on(t.installationId),
    index("idx_push_device_user_active").on(t.userId, t.disabledAt),
    index("idx_push_device_token_hash").on(t.providerTokenHash),
    check("ck_push_device_platform", sql`${t.platform} in ('ios', 'android')`),
    check(
      "ck_push_device_provider_environment",
      sql`${t.providerEnvironment} in ('sandbox', 'production')`,
    ),
    check(
      "ck_push_device_android_environment",
      sql`${t.platform} = 'ios' or ${t.providerEnvironment} = 'production'`,
    ),
    check(
      "ck_push_device_token_hash",
      sql`length(${t.providerTokenHash}) = 64 and ${t.providerTokenHash} not glob '*[^0-9a-f]*'`,
    ),
  ],
);

// Retain the last 500 audit events per bot.
export const communityBotActivityEvent = sqliteTable(
  "community_bot_activity_event",
  {
    id: text("id").primaryKey().$defaultFn(() => "bae_" + nanoid()),
    botId: text("bot_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    sessionId: text("session_id"),
    launchId: text("launch_id"),
    kind: text("kind").notNull(),
    payload: text("payload").notNull(),
    createdAt: text("created_at").notNull().$defaultFn(() => new Date().toISOString()),
  },
  (t) => [
    // Migration 0058 writes this as `(bot_id, created_at DESC, id DESC)` to
    // match the read ORDER BY + retention prune (see plan §Retention).
    // Drizzle's TS-side index type doesn't carry direction; the composite
    // shape at this level is enough for Drizzle's own use — SQLite can walk
    // the index in either direction, and the migration is authoritative on
    // the direction the planner picks.
    index("idx_bot_activity_event_bot_created").on(t.botId, t.createdAt, t.id),
    index("idx_bot_activity_event_bot_kind_created").on(t.botId, t.kind, t.createdAt, t.id),
  ]
);

export const communityBotDailyTokenUsage = sqliteTable(
  "community_bot_daily_token_usage",
  {
    botId: text("bot_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    day: text("day").notNull(),
    inputTokens: integer("input_tokens"),
    outputTokens: integer("output_tokens"),
    cacheTokens: integer("cache_tokens"),
    activeMs: integer("active_ms"),
    breakdowns: text("breakdowns"),
    endReasons: text("end_reasons"),
    updatedAt: text("updated_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.botId, t.day] }),
    index("idx_community_bot_daily_token_usage_day").on(t.day),
  ]
);

// Each user owns one mark per message. Human marks remain private; bot marks
// and notes are shared with bots that can read the original message.
// A null updatedAt means the historical last-change time is unknown.
export const communityMessageMark = sqliteTable(
  "community_message_mark",
  {
    id: text("id").primaryKey().$defaultFn(() => nanoid()),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    channelId: text("channel_id")
      .notNull()
      .references(() => communityChannel.id, { onDelete: "cascade" }),
    messageId: text("message_id")
      .notNull()
      .references(() => communityMessage.id, { onDelete: "cascade" }),
    note: text("note"),
    following: integer("following").notNull().default(1),
    blocked: integer("blocked").notNull().default(0),
    blockedBy: text("blocked_by"),
    hold: integer("hold").notNull().default(0),
    holdBy: text("hold_by"),
    updatedAt: text("updated_at"),
    createdAt: text("created_at").notNull().$defaultFn(() => new Date().toISOString()),
  },
  (t) => [
    index("idx_community_message_mark_channel_id_lookup").on(t.channelId),
    unique("uq_mark_user_message").on(t.userId, t.messageId),
    index("idx_mark_user_created").on(t.userId, t.createdAt),
    index("idx_mark_message_user").on(t.messageId, t.userId),
    index("idx_mark_user_following_channel").on(t.userId, t.following, t.channelId),
  ]
);

// Append-only bot task progress log keyed by (owner, bot, message). Physically
// separate from human Inbox -> Marked; no FK to community_message_mark so
// clearing a mark preserves history while recording a terminal 'done' event.
export const communityBotTaskEvent = sqliteTable(
  "community_bot_task_event",
  {
    id: text("id").primaryKey(),
    ownerUserId: text("owner_user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    botId: text("bot_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    channelId: text("channel_id")
      .notNull()
      .references(() => communityChannel.id, { onDelete: "cascade" }),
    messageId: text("message_id")
      .notNull()
      .references(() => communityMessage.id, { onDelete: "cascade" }),
    kind: text("kind").notNull(),
    note: text("note"),
    blockedBy: text("blocked_by"),
    createdAt: text("created_at").notNull(),
  },
  (t) => [
    index("idx_bot_task_event_owner_kind_created").on(t.ownerUserId, t.kind, desc(t.createdAt)),
    index("idx_bot_task_event_message_created").on(t.messageId, desc(t.createdAt), desc(t.id)),
    index("idx_bot_task_event_bot_message_created").on(t.botId, t.messageId, desc(t.createdAt), desc(t.id)),
    index("idx_bot_task_event_channel_id").on(t.channelId),
    index("idx_bot_task_event_done_message_created")
      .on(t.messageId, desc(t.createdAt), desc(t.id))
      .where(sql`${t.kind} = 'done'`),
  ]
);

export const DONE_BOT_TASK_EVENT_SQL = sql`${communityBotTaskEvent.kind} = 'done'`;

// Post tags belong to the opener message, not its channel or thread.
export const communityMessageTag = sqliteTable(
  "community_message_tag",
  {
    id: text("id").primaryKey().$defaultFn(() => nanoid()),
    messageId: text("message_id")
      .notNull()
      .references(() => communityMessage.id, { onDelete: "cascade" }),
    channelId: text("channel_id").references(() => communityChannel.id, {
      onDelete: "cascade",
    }),
    tag: text("tag").notNull(),
  },
  (t) => [
    // Toggle idempotency: adding a tag already present is a no-op, not a
    // duplicate row (mirrors community_message_mark's uq_mark_user_message).
    unique("uq_message_tag").on(t.messageId, t.tag),
    // Tag-first: the read pattern is "find messages with tag X" (the forum
    // ?tag= filter, always applied on top of an already-resolved,
    // membership-gated channel's message set) — never a bare cross-channel
    // tag search (Aigneis #646/#647 red-line: that would hand a bot an
    // existence-probe, "which channels have this tag").
    index("idx_message_tag_tag").on(t.tag, t.messageId),
    index("idx_message_tag_channel_tag").on(t.channelId, t.tag),
  ]
);

export const communityForumPostCount = sqliteTable(
  "community_forum_post_count",
  {
    serverId: text("server_id")
      .notNull()
      .references(() => communityServer.id, { onDelete: "cascade" }),
    channelId: text("channel_id")
      .notNull()
      .references(() => communityChannel.id, { onDelete: "cascade" }),
    unarchivedCount: integer("unarchived_count").notNull().default(0),
  },
  (t) => [
    primaryKey({ columns: [t.serverId, t.channelId] }),
    index("idx_community_forum_post_count_channel_id_lookup").on(t.channelId),
  ]
);

export const communityBotChannelFollow = sqliteTable(
  "community_bot_channel_follow",
  {
    botId: text("bot_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    channelId: text("channel_id")
      .notNull()
      .references(() => communityChannel.id, { onDelete: "cascade" }),
    serverId: text("server_id"),
    createdAt: text("created_at")
      .notNull()
      .$defaultFn(() => new Date().toISOString()),
    updatedAt: text("updated_at")
      .notNull()
      .$defaultFn(() => new Date().toISOString()),
  },
  (t) => [
    primaryKey({ columns: [t.botId, t.channelId] }),
    index("idx_community_bot_channel_follow_channel_id").on(t.channelId),
    index("idx_bot_channel_follow_server")
      .on(t.serverId, t.channelId)
      .where(sql`server_id IS NOT NULL`),
  ]
);

export const communityChannelPin = sqliteTable(
  "community_channel_pin",
  {
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    channelId: text("channel_id")
      .notNull()
      .references(() => communityChannel.id, { onDelete: "cascade" }),
    pinnedAt: text("pinned_at")
      .notNull()
      .$defaultFn(() => new Date().toISOString()),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.channelId] }),
    index("idx_community_channel_pin_channel").on(t.channelId),
    index("idx_community_channel_pin_user_pinned").on(t.userId, t.pinnedAt),
  ]
);

export const communityUserMeme = sqliteTable(
  "community_user_meme",
  {
    id: text("id").primaryKey().$defaultFn(() => nanoid()),
    ownerUserId: text("owner_user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
    attachmentId: text("attachment_id").notNull().references(() => communityAttachment.id, { onDelete: "restrict" }),
    sourceHash: text("source_hash").notNull(),
    tag: text("tag").notNull().default(""),
    lastUsedAt: integer("last_used_at"),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [
    uniqueIndex("uq_community_user_meme_owner_hash").on(t.ownerUserId, t.sourceHash),
    index("idx_community_user_meme_owner_order").on(t.ownerUserId, desc(t.lastUsedAt), desc(t.createdAt)),
    index("idx_community_user_meme_attachment").on(t.attachmentId, t.ownerUserId),
  ],
);

export type CommunityUserMemeRow = typeof communityUserMeme.$inferSelect;

export const partnerThemePacks = sqliteTable(
  "partner_theme_packs",
  {
    id: text("id").primaryKey(),
    label: text("label").notNull(),
    description: text("description").notNull().default(""),
    status: text("status").$type<PartnerThemePackStatus>().notNull().default("draft"),
    sortOrder: integer("sort_order").notNull().default(100),
    schemaVersion: integer("schema_version").notNull().default(1),
    configJson: text("config_json").notNull(),
    eligibleServerIdsJson: text("eligible_server_ids_json"),
    version: integer("version").notNull().default(1),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (t) => [
    index("idx_partner_theme_packs_status_sort").on(t.status, t.sortOrder, t.id),
    check(
      "ck_partner_theme_packs_id",
      sql`length(${t.id}) BETWEEN 1 AND 64
        AND ${t.id} NOT GLOB '*[^a-z0-9_-]*'
        AND substr(${t.id}, 1, 1) GLOB '[a-z0-9]'`,
    ),
    check(
      "ck_partner_theme_packs_label",
      sql`length(${t.label}) BETWEEN 1 AND 64 AND length(trim(${t.label})) >= 1`,
    ),
    check("ck_partner_theme_packs_description", sql`length(${t.description}) <= 200`),
    check("ck_partner_theme_packs_status", sql`${t.status} IN ('draft', 'active', 'archived')`),
    check(
      "ck_partner_theme_packs_sort_order",
      sql`typeof(${t.sortOrder}) = 'integer' AND ${t.sortOrder} BETWEEN 0 AND 10000`,
    ),
    check(
      "ck_partner_theme_packs_schema_version",
      sql`typeof(${t.schemaVersion}) = 'integer' AND ${t.schemaVersion} = 1`,
    ),
    check(
      "ck_partner_theme_packs_config_json",
      sql`length(CAST(${t.configJson} AS BLOB)) BETWEEN 2 AND 8192`,
    ),
    check(
      "ck_partner_theme_packs_eligible_server_ids_json",
      sql`${t.eligibleServerIdsJson} IS NULL
        OR length(CAST(${t.eligibleServerIdsJson} AS BLOB)) BETWEEN 2 AND 4096`,
    ),
    check(
      "ck_partner_theme_packs_version",
      sql`typeof(${t.version}) = 'integer' AND ${t.version} >= 1`,
    ),
  ],
);

export type PartnerThemePackRow = typeof partnerThemePacks.$inferSelect;
export type NewPartnerThemePackRow = typeof partnerThemePacks.$inferInsert;
