import { drizzle, type AnyD1Database, type DrizzleD1Database } from "drizzle-orm/d1";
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
import * as featureSpotlightSchema from "./feature-spotlight-schema";
import * as reliabilitySchema from "./reliability-schema";

const allSchema = {
  ...schema,
  ...communitySchema,
  ...communityMachineSchema,
  ...productPlanSchema,
  ...billingSchema,
  ...communityFunnelAnalyticsSchema,
  ...productAnalyticsSchema,
  ...botCreationSchema,
  ...serverSetupSchema,
  ...botTriggerRequestSchema,
  ...automationSchema,
  ...feedbackSchema,
  ...pageSchema,
  ...communityScheduleSchema,
  ...communityBotPrivateInboxSchema,
  ...communityBotWebhookSchema,
  ...featureSpotlightSchema,
  ...reliabilitySchema,
};

type FullSchema = typeof allSchema;
export type Database = DrizzleD1Database<FullSchema> & { $client: AnyD1Database };

/**
 * Passing `{ schema: allSchema }` to `drizzle()` re-extracts relational config
 * and allocates ~100 `RelationalQueryBuilder` instances on every HTTP request /
 * WS frame even though Alook uses Drizzle's core SQL builders exclusively.
 * Construct a lightweight schema-less Drizzle instance, expose `db._.fullSchema`
 * for `db-query-check`, and lazily materialize `db.query` only if accessed.
 */
export function createDb(d1: AnyD1Database): Database {
  const db = drizzle(d1) as unknown as Database;
  (db._ as unknown as { fullSchema: FullSchema }).fullSchema = allSchema;
  let lazyQuery: Database["query"] | undefined;
  Object.defineProperty(db, "query", {
    configurable: true,
    enumerable: true,
    get() {
      if (!lazyQuery) {
        const full = drizzle(d1, { schema: allSchema });
        Object.assign(db._, full._);
        lazyQuery = full.query;
      }
      return lazyQuery;
    },
  });
  return db;
}

export { withD1Retry, readOrStale, isRetryableD1Error, isD1OverloadError, isTransientD1Error } from "./resilience";
export type { RetryOpts } from "./resilience";
