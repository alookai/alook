import type { ApiErrorParams } from "@alook/shared"
import type { Context } from "hono"
import type { ContentfulStatusCode } from "hono/utils/http-status"
import { buildApiErrorBody } from "../services/api-error"
import type { AppEnv } from "../types"

export function apiError(
  c: Context<AppEnv>,
  status: ContentfulStatusCode,
  code: string,
  message: string,
  params?: ApiErrorParams,
  headers?: Record<string, string>,
): Response {
  return c.json(buildApiErrorBody(code, message, params), status, headers)
}
