import type { ApiEnv } from "@alook/api/types"

export type WebDbRuntimeEnv = ApiEnv & {
  MIGRATION_REVIEW_DB?: D1Database
}
