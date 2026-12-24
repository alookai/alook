interface Env {
  DB: D1Database
  WS_DO: DurableObjectNamespace
  RATE_LIMIT_DO: DurableObjectNamespace
  OWNER_SCHEDULE_DO: DurableObjectNamespace
  ANALYTICS?: AnalyticsEngineDataset
  ALOOK_INTERNAL_TOKEN?: string
  CF_VERSION_METADATA?: WorkerVersionMetadata
}
