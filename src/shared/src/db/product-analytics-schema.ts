import { index, sqliteTable, text } from "drizzle-orm/sqlite-core";
import type {
  ATTRIBUTION_CLIENT_TYPES,
  ATTRIBUTION_CONVERSATION_TYPES,
  ATTRIBUTION_ENTRY_SOURCES,
  ATTRIBUTION_SIGNUP_METHODS,
} from "../lib/attribution-validation";
import { user } from "./schema";

export type UserAttributionEntrySource = (typeof ATTRIBUTION_ENTRY_SOURCES)[number];
export type UserAttributionClientType = (typeof ATTRIBUTION_CLIENT_TYPES)[number];
export type UserAttributionSignupMethod = (typeof ATTRIBUTION_SIGNUP_METHODS)[number];
export type ProductFunnelConversationType = (typeof ATTRIBUTION_CONVERSATION_TYPES)[number];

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
  firstHumanMessageAt: text("first_human_message_at"),
  firstHumanMessageSurface: text("first_human_message_surface").$type<ProductFunnelConversationType>(),
  firstHumanMessageAppVersion: text("first_human_message_app_version"),
  firstCheckoutAt: text("first_checkout_at"),
  firstCheckoutPlanId: text("first_checkout_plan_id"),
  firstCheckoutAppVersion: text("first_checkout_app_version"),
  createdAt: text("created_at").notNull().$defaultFn(() => new Date().toISOString()),
}, (t) => [
  index("idx_user_attribution_created").on(t.createdAt, t.userId),
  index("idx_user_attribution_version_created").on(t.signupAppVersion, t.createdAt),
]);
