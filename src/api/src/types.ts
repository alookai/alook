import type { AUTOMATION_SETUP_PERMISSIONS } from "@alook/shared"
import type { SecretsStoreBinding } from "@alook/shared/worker-secrets"
import type { ActorEgressGateway } from "./services/actor-egress"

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
  ANALYTICS?: AnalyticsEngineDataset
  CLIENT_ERRORS?: AnalyticsEngineDataset
  CF_VERSION_METADATA?: WorkerVersionMetadata
  BETTER_AUTH_SECRET?: string
  BETTER_AUTH_SECRET_STORE?: SecretsStoreBinding
  MEDIA_SIGNING_SECRET?: string
  MEDIA_SIGNING_SECRET_STORE?: SecretsStoreBinding
  BETTER_AUTH_URL?: string
  ENCRYPTION_KEY?: string
  ENCRYPTION_KEY_STORE?: SecretsStoreBinding
  ALOOK_PAGE_SERVICE_KEY?: string
  ALOOK_PAGE_ORIGIN?: string
  RUNTIME_MODEL_OPTIONS?: string
  MIN_CLI_VERSION?: string
  ALOOK_PUBLIC_SHARE_ORIGIN?: string
  ALOOK_HTML_PREVIEW_ORIGIN?: string
  RATE_LIMIT_MAX_MULTIPLIER?: string
  ENABLE_SERVER_TIMING?: string
  AUTH_OTP_RATE_LIMIT_MAX?: string
  AUTH_OTP_RATE_LIMIT_WINDOW_SEC?: string
  AUTH_OTP_IP_RATE_LIMIT_MAX?: string
  AUTH_OTP_IP_RATE_LIMIT_WINDOW_SEC?: string
  DEV_WS_DO_URL?: string
  DEV_QUEUE_WORKER_URL?: string
  DEV_EMAIL_WORKER_URL?: string
  ALOOK_INTERNAL_TOKEN?: string
  ALOOK_OPS_FEEDBACK_TOKEN?: string
  NODE_ENV?: string
  ENVIRONMENT?: string
  ALOOK_SELF_HOSTED?: string
  ALOOK_PUBLIC_URL?: string
  RESEND_API_KEY?: string
  GITHUB_CLIENT_ID?: string
  GITHUB_CLIENT_SECRET?: string
  GOOGLE_CLIENT_ID?: string
  GOOGLE_CLIENT_SECRET?: string
  GOOGLE_GMAIL_CLIENT_ID?: string
  GOOGLE_GMAIL_CLIENT_SECRET?: string
  APPLE_CLIENT_ID?: string
  APPLE_TEAM_ID?: string
  APPLE_KEY_ID?: string
  APPLE_PRIVATE_KEY?: string
  APP_REVIEW_EMAIL?: string
  APP_REVIEW_OTP?: string
  DEV_AUTH_OTP?: string
  TURNSTILE_SITE_KEY?: string
  TURNSTILE_SECRET_KEY?: string
  STRIPE_SECRET_KEY?: string
  STRIPE_WEBHOOK_SECRET?: string
  STRIPE_RETURN_ORIGIN?: string
  STRIPE_PORTAL_CONFIGURATION_ID?: string
  GA4_API_SECRET?: string
}

export interface ApiHumanAuthContext {
  userId: string
  email: string
  user: { isBot: boolean }
}

export type ApiCommunityActor =
  | {
      kind: "human"
      userId: string
      email: string
      isBot?: boolean
      isSdk?: boolean
    }
  | {
      kind: "bot"
      userId: string
      ownerUserId: string
      machineId: string
      isActive: boolean
      delegatedByUserId?: string
    }

export type ApiHumanActor = Extract<ApiCommunityActor, { kind: "human" }>
export type ApiBotActor = Extract<ApiCommunityActor, { kind: "bot" }>

export interface ApiPairingTokenContext {
  rawTokenId: string
}

export interface ApiDaemonAuthContext {
  userId: string
  machineId: string
  credentialId: string
}

export interface ApiAutomationAuthContext {
  userId: string
  beforeCreate: () => Promise<Response | null>
}

export type ApiAutomationSetupPermission = (typeof AUTOMATION_SETUP_PERMISSIONS)[number]

export interface ApiAutomationSetupContext {
  userId: string
  beforeAction: (permission: ApiAutomationSetupPermission) => Promise<Response | null>
}

export interface ApiAutomationExpiryContext {
  secretHash: string
}

export interface RequestVariables {
  requestId: string
  humanAuth?: ApiHumanAuthContext
  actor?: ApiCommunityActor
  pairingToken?: ApiPairingTokenContext
  daemonAuth?: ApiDaemonAuthContext
  automationAuth?: ApiAutomationAuthContext
  automationSetupAuth?: ApiAutomationSetupContext
  automationExpiryAuth?: ApiAutomationExpiryContext
  actorEgress?: ActorEgressGateway
}

export interface AppEnv {
  Bindings: ApiEnv
  Variables: RequestVariables
}

export interface ApiHealthResponse {
  status: "ok"
}

export type ApiPublicHealthProbe = "core" | "realtime" | "auth" | "messaging"

export interface ApiPublicHealthResponse {
  ok: boolean
}

interface ApiReadinessChecks {
  api: true
  wsDo: boolean
  d1: boolean
}

export type ApiReadinessFailureReason =
  | "ws_do_unreachable"
  | "ws_do_unhealthy"
  | "schema_mismatch"
  | "d1_unhealthy"

export type ApiReadinessResponse =
  | {
      ok: true
      schemaVersion: number
      apiVersionId: string | null
      wsVersionId: string | null
      wsSchemaVersion: number
      checks: { api: true; wsDo: true; d1: true }
    }
  | {
      ok: false
      reason: ApiReadinessFailureReason
      schemaVersion: number
      apiVersionId: string | null
      wsVersionId: string | null
      wsSchemaVersion: number | null
      checks: ApiReadinessChecks
    }
