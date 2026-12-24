import { isD1OverloadError, isTransientD1Error } from "@alook/shared/db"
import {
  createLogger,
  extractErrorCauseMessage,
  stripDrizzleErrorParams,
  type Logger,
} from "@alook/shared/logger"
import type { Context, ErrorHandler, MiddlewareHandler } from "hono"
import { HTTPException } from "hono/http-exception"
import { recordApiRequestAnalytics } from "./analytics"
import type { AppEnv } from "../types"

const logger = createLogger({ service: "alook-api" })

const SECRET_PATTERNS: ReadonlyArray<RegExp> = [
  /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/-]+=*/gi,
  /\b(?:crk|cmk|cmt|aac|al|sk|pk|rk|whsec)_[A-Za-z0-9_-]{4,}/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}/g,
  /\b(token|secret|password|apikey|api_key|authorization|cookie)\s*[:=]\s*([^\s,;'"`]+)/gi,
]

function redactErrorMessage(message: string): string {
  let sanitized = stripDrizzleErrorParams(message)
  for (const pattern of SECRET_PATTERNS) {
    sanitized = sanitized.replace(pattern, (match, key?: string) =>
      typeof key === "string" ? `${key}=[REDACTED]` : "[REDACTED]",
    )
  }
  return sanitized
}

function withRequestId(response: Response, requestId: string): Response {
  const result = new Response(response.body, response)
  result.headers.set("X-Request-ID", requestId)
  return result
}

export const requestIdMiddleware: MiddlewareHandler<AppEnv> = async (c, next) => {
  const startedAt = Date.now()
  const requestId = c.req.header("X-Request-ID") || crypto.randomUUID()
  c.set("requestId", requestId)
  let status = 500
  try {
    await next()
    const prevRes = c.res
    status = prevRes?.status ?? 500
    c.res = undefined
    c.res = withRequestId(prevRes, requestId)
  } finally {
    recordApiRequestAnalytics(c, startedAt, status)
  }
}

export const apiErrorHandler: ErrorHandler<AppEnv> = (err, c) => {
  const requestId = c.get("requestId") || c.req.header("X-Request-ID") || crypto.randomUUID()
  if (err instanceof HTTPException) {
    return withRequestId(err.getResponse(), requestId)
  }
  const rawCause = extractErrorCauseMessage(err)
  const cause = rawCause !== undefined ? redactErrorMessage(rawCause) : undefined
  const logFields = {
    requestId,
    method: c.req.method,
    path: c.req.path,
    errorName: err instanceof Error ? err.name : "Error",
    error: err instanceof Error ? redactErrorMessage(err.message) : "unknown error",
    ...(cause !== undefined ? { cause } : {}),
  }
  if (isTransientD1Error(err)) {
    const overloaded = isD1OverloadError(err)
    logger.warn("transient api error", { ...logFields, ...(overloaded ? { overload: true } : {}) })
    return withRequestId(
      c.json({ error: "service temporarily unavailable" }, 503, { "Retry-After": overloaded ? "2" : "1" }),
      requestId,
    )
  }
  logger.error("unhandled api error", logFields)
  return withRequestId(
    c.json({ error: "internal server error" }, 500),
    requestId,
  )
}

export function handleRouteInternalError(
  c: Context<AppEnv>,
  log: Pick<Logger, "error">,
  event: string,
  fields: Record<string, string>,
  err: unknown,
): Response {
  if (isTransientD1Error(err)) throw err
  log.error(event, { ...fields, err: err instanceof Error ? err : String(err) })
  return c.json({ error: "internal error", code: "internal" }, 500)
}
