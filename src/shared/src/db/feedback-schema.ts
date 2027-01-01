import { check, index, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { sql } from "drizzle-orm";
import { user } from "./schema";
import { BOT_FEEDBACK_MAX_BYTES, USER_FEEDBACK_MAX_BYTES } from "../community/feedback";

export const communityBotFeedback = sqliteTable("community_bot_feedback", {
  id: text("id").primaryKey(),
  ownerId: text("owner_id").notNull().references(() => user.id, { onDelete: "cascade" }),
  botId: text("bot_id").notNull().references(() => user.id, { onDelete: "cascade" }),
  text: text("text").notNull(),
  createdAt: text("created_at").notNull(),
}, (t) => [
  index("idx_community_bot_feedback_bot_id_lookup").on(t.botId),
  index("idx_bot_feedback_owner_created").on(t.ownerId, t.createdAt),
  check(
    "bot_feedback_text_bytes",
    sql`length(cast(${t.text} as blob)) between 1 and ${sql.raw(String(BOT_FEEDBACK_MAX_BYTES))}`,
  ),
]);

export const communityUserFeedback = sqliteTable("community_user_feedback", {
  id: text("id").primaryKey(),
  userId: text("user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
  text: text("text").notNull(),
  createdAt: text("created_at").notNull(),
  replyText: text("reply_text"),
  repliedAt: text("replied_at"),
  replyReadAt: text("reply_read_at"),
  replyDismissedAt: text("reply_dismissed_at"),
}, (t) => [
  index("idx_user_feedback_user_created").on(t.userId, t.createdAt),
  index("idx_user_feedback_user_replied")
    .on(t.userId, t.repliedAt, t.id)
    .where(sql`${t.replyText} is not null and ${t.replyDismissedAt} is null`),
  index("idx_user_feedback_created").on(t.createdAt, t.id),
  index("idx_user_feedback_unreplied_created")
    .on(t.createdAt, t.id)
    .where(sql`${t.replyText} is null`),
  check(
    "user_feedback_text_bytes",
    sql`length(cast(${t.text} as blob)) between 1 and ${sql.raw(String(USER_FEEDBACK_MAX_BYTES))}`,
  ),
  check(
    "user_feedback_reply_text_bytes",
    sql`${t.replyText} is null or length(cast(${t.replyText} as blob)) between 1 and ${sql.raw(String(USER_FEEDBACK_MAX_BYTES))}`,
  ),
]);
