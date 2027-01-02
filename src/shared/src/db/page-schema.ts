import { sql } from "drizzle-orm";
import { index, primaryKey, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import { communityAttachment, communityMessage } from "./community-schema";
import { user } from "./schema";

export const communityPage = sqliteTable("community_page", {
  id: text("id").primaryKey(),
  artifactId: text("artifact_id").notNull(),
  archiveAttachmentId: text("archive_attachment_id").notNull().references(() => communityAttachment.id, { onDelete: "restrict" }),
  ownerUserId: text("owner_user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
  botId: text("bot_id").references(() => user.id, { onDelete: "set null" }),
  publicShareToken: text("public_share_token"),
  type: text("type").notNull(),
  title: text("title").notNull(),
  excerpt: text("excerpt"),
  createdAt: text("created_at").notNull(),
}, (t) => [
  uniqueIndex("uq_community_page_artifact").on(t.artifactId),
  uniqueIndex("uq_community_page_archive").on(t.archiveAttachmentId),
  index("idx_community_page_owner_user_id").on(t.ownerUserId, t.createdAt, t.id),
  index("idx_community_page_owner_type").on(t.ownerUserId, t.type, t.createdAt, t.id),
  index("idx_community_page_bot_id").on(t.botId, t.createdAt, t.id),
  uniqueIndex("uq_community_page_public_share_token").on(t.publicShareToken).where(sql`${t.publicShareToken} IS NOT NULL`),
]);

export const communityMessagePage = sqliteTable("community_message_page", {
  messageId: text("message_id").notNull().references(() => communityMessage.id, { onDelete: "cascade" }),
  pageId: text("page_id").notNull().references(() => communityPage.id, { onDelete: "cascade" }),
}, (t) => [primaryKey({ columns: [t.messageId, t.pageId] }), index("idx_community_message_page_page").on(t.pageId, t.messageId)]);

export const communityPageWriter = sqliteTable("community_page_writer", {
  pageId: text("page_id").notNull().references(() => communityPage.id, { onDelete: "cascade" }),
  userId: text("user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
  grantedBy: text("granted_by").references(() => user.id, { onDelete: "set null" }),
  createdAt: text("created_at").notNull(),
}, (t) => [
  primaryKey({ columns: [t.pageId, t.userId] }),
  index("idx_community_page_writer_page_created").on(t.pageId, t.createdAt, t.userId),
  index("idx_community_page_writer_user").on(t.userId, t.pageId),
  index("idx_community_page_writer_granted_by").on(t.grantedBy).where(sql`${t.grantedBy} IS NOT NULL`),
]);
