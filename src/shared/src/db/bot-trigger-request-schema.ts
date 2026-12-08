import { index, sqliteTable, text } from "drizzle-orm/sqlite-core"
import { sql } from "drizzle-orm"
import { user } from "./schema"
import { communityChannel, communityMessage } from "./community-schema"
import type {
  BotTriggerStoredResult,
  BotTriggerStoredSpec,
} from "../community/bot-trigger-request"

export const communityBotTriggerRequest = sqliteTable(
  "community_bot_trigger_request",
  {
    id: text("id").primaryKey(),
    requesterId: text("requester_id").notNull().references(() => user.id, { onDelete: "cascade" }),
    ownerId: text("owner_id").notNull().references(() => user.id, { onDelete: "cascade" }),
    channelId: text("channel_id").notNull().references(() => communityChannel.id, { onDelete: "cascade" }),
    messageId: text("message_id").notNull().unique().references(() => communityMessage.id, { onDelete: "cascade" }),
    status: text("status", { enum: ["pending", "approved", "declined"] }).notNull().default("pending"),
    spec: text("spec", { mode: "json" }).$type<BotTriggerStoredSpec>().notNull(),
    result: text("result", { mode: "json" }).$type<BotTriggerStoredResult | null>(),
    decisionNonce: text("decision_nonce"),
    createdAt: text("created_at").notNull().default(sql`(datetime('now'))`),
    resolvedAt: text("resolved_at"),
  },
  (table) => [
    index("idx_bot_trigger_req_channel").on(table.channelId),
    index("idx_bot_trigger_req_requester").on(table.requesterId, table.createdAt),
    index("idx_bot_trigger_req_owner").on(table.ownerId, table.createdAt),
  ],
)
