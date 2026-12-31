interface Env {
  DB: D1Database
  TASK_QUEUE: Queue
  ANALYTICS?: AnalyticsEngineDataset
  ENCRYPTION_KEY: string
  ENCRYPTION_KEY_STORE?: SecretsStoreSecret
  APNS_TEAM_ID: string
  APNS_KEY_ID: string
  APNS_PRIVATE_KEY: string
  APNS_TOPIC: string
  FCM_PROJECT_ID: string
  FCM_CLIENT_EMAIL: string
  FCM_PRIVATE_KEY: string
  WS_DO_WORKER: Fetcher
  DEV_WS_DO_URL?: string
  MEDIA_SIGNING_SECRET?: string
  MEDIA_SIGNING_SECRET_STORE?: SecretsStoreSecret
  ALOOK_PUBLIC_URL?: string
  NODE_ENV?: string
  ENVIRONMENT?: string
  ALOOK_INTERNAL_TOKEN?: string
}
