import { desc, sql } from "drizzle-orm"
import { check, index, integer, primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core"
import type { FeatureSpotlightDismissAction, FeatureSpotlightStatus } from "../community/feature-spotlight"
import { user } from "./schema"

export const featureSpotlights = sqliteTable(
  "feature_spotlights",
  {
    id: text("id").primaryKey(),
    releaseVersion: text("release_version").notNull(),
    status: text("status").$type<FeatureSpotlightStatus>().notNull().default("draft"),
    priority: integer("priority").notNull().default(100),
    schemaVersion: integer("schema_version").notNull().default(1),
    payloadJson: text("payload_json").notNull(),
    publishedAt: text("published_at").notNull(),
    expiresAt: text("expires_at").notNull(),
    version: integer("version").notNull().default(1),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (t) => [
    index("idx_feature_spotlights_status_priority").on(t.status, desc(t.priority), desc(t.publishedAt), t.id),
    check(
      "ck_feature_spotlights_id",
      sql`length(${t.id}) BETWEEN 1 AND 48 AND ${t.id} NOT GLOB '*[^a-z0-9_-]*'
        AND substr(${t.id}, 1, 1) GLOB '[a-z0-9]' AND ${t.id} GLOB '*[a-z_-]*'`,
    ),
    check(
      "ck_feature_spotlights_release_version",
      sql`length(${t.releaseVersion}) BETWEEN 1 AND 32 AND ${t.releaseVersion} NOT GLOB '*[^a-z0-9.-]*'`,
    ),
    check("ck_feature_spotlights_status", sql`${t.status} IN ('draft', 'active', 'archived')`),
    check(
      "ck_feature_spotlights_priority",
      sql`typeof(${t.priority}) = 'integer' AND ${t.priority} BETWEEN 0 AND 10000`,
    ),
    check(
      "ck_feature_spotlights_schema_version",
      sql`typeof(${t.schemaVersion}) = 'integer' AND ${t.schemaVersion} = 1`,
    ),
    check("ck_feature_spotlights_payload_json", sql`length(CAST(${t.payloadJson} AS BLOB)) BETWEEN 2 AND 16384`),
    check("ck_feature_spotlights_published_at", sql`length(${t.publishedAt}) BETWEEN 20 AND 40`),
    check(
      "ck_feature_spotlights_expires_at",
      sql`length(${t.expiresAt}) BETWEEN 20 AND 40 AND ${t.expiresAt} > ${t.publishedAt}`,
    ),
    check("ck_feature_spotlights_version", sql`typeof(${t.version}) = 'integer' AND ${t.version} >= 1`),
  ],
)

export const communityUserSpotlightDismissal = sqliteTable(
  "community_user_spotlight_dismissal",
  {
    userId: text("user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
    spotlightId: text("spotlight_id").notNull().references(() => featureSpotlights.id, { onDelete: "cascade" }),
    action: text("action").$type<FeatureSpotlightDismissAction>().notNull().default("dismissed"),
    dismissedAt: text("dismissed_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.spotlightId] }),
    index("idx_spotlight_dismissal_user_time").on(t.userId, desc(t.dismissedAt), t.spotlightId),
    index("idx_spotlight_dismissal_spotlight").on(t.spotlightId),
    check("ck_spotlight_dismissal_action", sql`${t.action} IN ('dismissed', 'completed', 'cta_clicked')`),
  ],
)

export type FeatureSpotlightRow = typeof featureSpotlights.$inferSelect
export type NewFeatureSpotlightRow = typeof featureSpotlights.$inferInsert
export type CommunityUserSpotlightDismissalRow = typeof communityUserSpotlightDismissal.$inferSelect
