export interface ApiEnv {
  DB: D1Database
  EMAIL_BUCKET: R2Bucket
  COMMUNITY_MEDIA: R2Bucket
  BUG_REPORTS: R2Bucket
  WS_DO_WORKER: Fetcher
  EMAIL_WORKER?: Fetcher
  ALOOK_PAGE_HOST?: Fetcher
  QUEUE_WORKER?: Fetcher
  TASK_QUEUE: Queue
  CACHE_KV: KVNamespace
  CF_VERSION_METADATA?: WorkerVersionMetadata
  BETTER_AUTH_SECRET?: string
  BETTER_AUTH_URL?: string
  ENCRYPTION_KEY?: string
  ALOOK_PAGE_SERVICE_KEY?: string
  RUNTIME_MODEL_OPTIONS?: string
  MIN_CLI_VERSION?: string
  ALOOK_PUBLIC_SHARE_ORIGIN?: string
  RATE_LIMIT_MAX_MULTIPLIER?: string
}

export interface RequestVariables {
  requestId: string
}

export interface AppEnv {
  Bindings: ApiEnv
  Variables: RequestVariables
}

export interface ApiHealthResponse {
  status: "ok"
}
