import { desc, sql } from "drizzle-orm";
import { check, index, integer, primaryKey, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import { nanoid } from "nanoid";
import { user } from "./schema";
import { communityChannel } from "./community-schema";
import { communityMachine } from "./community-machine-schema";

export const workProject = sqliteTable(
  "work_project",
  {
    id: text("id").primaryKey().$defaultFn(() => nanoid()),
    ownerUserId: text("owner_user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    machineId: text("machine_id").references(() => communityMachine.id, {
      onDelete: "set null",
    }),
    name: text("name").notNull(),
    cwd: text("cwd").notNull(),
    gitBranch: text("git_branch"),
    defaultRuntime: text("default_runtime"),
    defaultModel: text("default_model"),
    defaultEffort: text("default_effort"),
    createdAt: text("created_at").notNull().$defaultFn(() => new Date().toISOString()),
    updatedAt: text("updated_at").notNull().$defaultFn(() => new Date().toISOString()),
  },
  (t) => [
    index("idx_work_project_owner_updated").on(t.ownerUserId, desc(t.updatedAt)),
    index("idx_work_project_machine")
      .on(t.machineId)
      .where(sql`${t.machineId} IS NOT NULL`),
    uniqueIndex("uq_work_project_owner_machine_cwd")
      .on(t.ownerUserId, t.machineId, t.cwd)
      .where(sql`${t.machineId} IS NOT NULL`),
  ],
);

export const workThreadMeta = sqliteTable(
  "work_thread_meta",
  {
    channelId: text("channel_id")
      .primaryKey()
      .references(() => communityChannel.id, { onDelete: "cascade" }),
    ownerUserId: text("owner_user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    projectId: text("project_id").references(() => workProject.id, {
      onDelete: "set null",
    }),
    machineId: text("machine_id").references(() => communityMachine.id, {
      onDelete: "set null",
    }),
    cwd: text("cwd"),
    gitBranch: text("git_branch"),
    runtime: text("runtime").notNull(),
    model: text("model"),
    effort: text("effort"),
    externalSessionId: text("external_session_id"),
    status: text("status", { enum: ["idle", "running", "waiting_input", "failed"] }).notNull().default("idle"),
    activeTurnId: text("active_turn_id"),
    lastError: text("last_error"),
    pinnedAt: text("pinned_at"),
    archivedAt: text("archived_at"),
    queuedJson: text("queued_json"),
    lastUsageJson: text("last_usage_json"),
    totalUsageJson: text("total_usage_json"),
    metaMessageIdsJson: text("meta_message_ids_json").notNull().default("[]"),
    createdAt: text("created_at").notNull().$defaultFn(() => new Date().toISOString()),
    updatedAt: text("updated_at").notNull().$defaultFn(() => new Date().toISOString()),
  },
  (t) => [
    check("chk_work_thread_meta_status", sql`${t.status} IN ('idle', 'running', 'waiting_input', 'failed')`),
    index("idx_work_thread_meta_owner_updated").on(t.ownerUserId, desc(t.updatedAt)),
    index("idx_work_thread_meta_project")
      .on(t.projectId)
      .where(sql`${t.projectId} IS NOT NULL`),
    index("idx_work_thread_meta_machine_status").on(t.machineId, t.status),
    index("idx_work_thread_meta_archived_at")
      .on(t.archivedAt, t.channelId)
      .where(sql`${t.archivedAt} IS NOT NULL`),
    index("idx_work_thread_meta_auto_archive")
      .on(t.updatedAt, t.channelId)
      .where(sql`${t.archivedAt} IS NULL AND ${t.pinnedAt} IS NULL`),
  ],
);

export const workThreadDailyTokenUsage = sqliteTable(
  "work_thread_daily_token_usage",
  {
    machineId: text("machine_id").notNull(),
    ownerUserId: text("owner_user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    day: text("day").notNull(),
    inputTokens: integer("input_tokens"),
    outputTokens: integer("output_tokens"),
    cacheTokens: integer("cache_tokens"),
    activeMs: integer("active_ms"),
    breakdowns: text("breakdowns"),
    updatedAt: text("updated_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.machineId, t.day] }),
    index("idx_work_thread_daily_token_usage_owner_day").on(t.ownerUserId, t.day),
  ],
);

export type WorkProjectRow = typeof workProject.$inferSelect;
export type WorkThreadMetaRow = typeof workThreadMeta.$inferSelect;
