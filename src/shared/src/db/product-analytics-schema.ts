import { index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import type { BillingPurchaseType } from "./billing-schema";
import { user } from "./schema";

export type UserAttributionEntrySource = "web_landing" | "invite" | "desktop" | "web_direct";
export type UserAttributionClientType = "web" | "desktop";
export type UserAttributionSignupMethod = "email" | "google" | "github" | "apple" | "unknown";
export type ProductFunnelEventName =
  | "sign_up"
  | "first_human_message"
  | "runtime_connected"
  | "begin_checkout"
  | "purchase";
export type ProductFunnelConversationType = "dm" | "channel" | "thread" | "workbench";

export const userAttribution = sqliteTable("user_attribution", {
  userId: text("user_id").primaryKey().references(() => user.id, { onDelete: "cascade" }),
  entrySource: text("entry_source").notNull().$type<UserAttributionEntrySource>(),
  clientType: text("client_type").notNull().$type<UserAttributionClientType>(),
  signupMethod: text("signup_method").notNull().$type<UserAttributionSignupMethod>(),
  signupAppVersion: text("signup_app_version").notNull(),
  firstLandingPage: text("first_landing_page"),
  firstReferrerHost: text("first_referrer_host"),
  utmSource: text("utm_source"),
  utmMedium: text("utm_medium"),
  utmCampaign: text("utm_campaign"),
  utmContent: text("utm_content"),
  utmTerm: text("utm_term"),
  firstTouchAt: text("first_touch_at"),
  attributedAt: text("attributed_at"),
  createdAt: text("created_at").notNull().$defaultFn(() => new Date().toISOString()),
}, (t) => [
  index("idx_user_attribution_created").on(t.createdAt, t.userId),
  index("idx_user_attribution_version_created").on(t.signupAppVersion, t.createdAt),
  index("idx_user_attribution_entry_created").on(t.entrySource, t.createdAt),
]);

export const productFunnelEvent = sqliteTable("product_funnel_event", {
  id: text("id").primaryKey(),
  userId: text("user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
  eventName: text("event_name").notNull().$type<ProductFunnelEventName>(),
  appVersion: text("app_version").notNull(),
  conversationType: text("conversation_type").$type<ProductFunnelConversationType>(),
  planId: text("plan_id"),
  purchaseType: text("purchase_type").$type<BillingPurchaseType>(),
  currency: text("currency"),
  valueMinor: integer("value_minor"),
  sourceId: text("source_id").notNull(),
  dedupeKey: text("dedupe_key").notNull(),
  createdAt: text("created_at").notNull().$defaultFn(() => new Date().toISOString()),
}, (t) => [
  uniqueIndex("uq_product_funnel_event_dedupe").on(t.dedupeKey),
  index("idx_product_funnel_event_user_name").on(t.userId, t.eventName),
  index("idx_product_funnel_event_version_name_created").on(t.appVersion, t.eventName, t.createdAt),
  index("idx_product_funnel_event_created_name").on(t.createdAt, t.eventName),
]);
