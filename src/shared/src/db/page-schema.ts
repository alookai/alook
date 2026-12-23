import { sql } from "drizzle-orm";
import { index, integer, primaryKey, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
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
  createdAt: text("created_at").notNull(),
}, (t) => [
  uniqueIndex("uq_community_page_artifact").on(t.artifactId),
  uniqueIndex("uq_community_page_archive").on(t.archiveAttachmentId),
  index("idx_community_page_owner_user_id").on(t.ownerUserId, t.createdAt, t.id),
  index("idx_community_page_bot_id").on(t.botId, t.createdAt, t.id),
  uniqueIndex("uq_community_page_public_share_token").on(t.publicShareToken).where(sql`${t.publicShareToken} IS NOT NULL`),
]);

export const communityMessagePage = sqliteTable("community_message_page", {
  messageId: text("message_id").notNull().references(() => communityMessage.id, { onDelete: "cascade" }),
  pageId: text("page_id").notNull().references(() => communityPage.id, { onDelete: "cascade" }),
}, (t) => [primaryKey({ columns: [t.messageId, t.pageId] }), index("idx_community_message_page_page").on(t.pageId, t.messageId)]);

export const communityPageState = sqliteTable("community_page_state", {
  pageId: text("page_id").primaryKey().references(() => communityPage.id, { onDelete: "cascade" }),
  stateJson: text("state_json").notNull().default("{}"),
  version: integer("version").notNull().default(0),
  updatedAt: text("updated_at").notNull(),
  updatedBy: text("updated_by"),
});
