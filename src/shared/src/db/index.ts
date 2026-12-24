import { drizzle, type AnyD1Database } from "drizzle-orm/d1";
import * as schema from "./schema";
import * as communitySchema from "./community-schema";
import * as communityMachineSchema from "./community-machine-schema";
import * as billingSchema from "./billing-schema";
import * as productPlanSchema from "./product-plan-schema";
import * as communityFunnelAnalyticsSchema from "./community-funnel-analytics-schema";
import * as productAnalyticsSchema from "./product-analytics-schema";
import * as botCreationSchema from "./bot-creation-schema";
import * as serverSetupSchema from "./server-setup-schema";
import * as botTriggerRequestSchema from "./bot-trigger-request-schema";
import * as automationSchema from "./automation-schema";
import * as feedbackSchema from "./feedback-schema";
import * as pageSchema from "./page-schema";
import * as communityScheduleSchema from "./community-schedule-schema";
import * as communityBotPrivateInboxSchema from "./community-bot-private-inbox-schema";
import * as communityBotWebhookSchema from "./community-bot-webhook-schema";
import * as reliabilitySchema from "./reliability-schema";
import * as workThreadsSchema from "./work-threads-schema";

const allSchema = { ...schema, ...communitySchema, ...communityMachineSchema, ...productPlanSchema, ...billingSchema, ...communityFunnelAnalyticsSchema, ...productAnalyticsSchema, ...botCreationSchema, ...serverSetupSchema, ...botTriggerRequestSchema, ...automationSchema, ...feedbackSchema, ...pageSchema, ...communityScheduleSchema, ...communityBotPrivateInboxSchema, ...communityBotWebhookSchema, ...reliabilitySchema, ...workThreadsSchema };

export function createDb(d1: AnyD1Database) {
  return drizzle(d1, { schema: allSchema });
}

export type Database = ReturnType<typeof createDb>;

export { withD1Retry, readOrStale, isRetryableD1Error, isD1OverloadError, isTransientD1Error } from "./resilience";
export type { RetryOpts } from "./resilience";
