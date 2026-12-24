import type { AnalyticsEventDefaults } from "@alook/shared/analytics"
import queueWorkerPkg from "../package.json"

export const QUEUE_ANALYTICS_DEFAULTS: AnalyticsEventDefaults = {
  clientType: "api",
  platform: "server",
  appVersion: queueWorkerPkg.version,
}
