import { desc } from "drizzle-orm";
import { index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import { nanoid } from "nanoid";
import { communityAttachment } from "./community-schema";
import { user } from "./schema";

export const communityUserMeme = sqliteTable(
  "community_user_meme",
  {
    id: text("id").primaryKey().$defaultFn(() => nanoid()),
    ownerUserId: text("owner_user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    attachmentId: text("attachment_id")
      .notNull()
      .references(() => communityAttachment.id, { onDelete: "restrict" }),
    sourceHash: text("source_hash").notNull(),
    tag: text("tag").notNull().default(""),
    lastUsedAt: integer("last_used_at"),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [
    uniqueIndex("uq_community_user_meme_owner_hash").on(t.ownerUserId, t.sourceHash),
    index("idx_community_user_meme_owner_order").on(
      t.ownerUserId,
      desc(t.lastUsedAt),
      desc(t.createdAt),
    ),
    index("idx_community_user_meme_attachment").on(t.attachmentId, t.ownerUserId),
  ],
);

export type CommunityUserMemeRow = typeof communityUserMeme.$inferSelect;
