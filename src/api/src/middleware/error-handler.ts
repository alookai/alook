import { createLogger } from "@alook/shared/logger"
import type { ErrorHandler, MiddlewareHandler } from "hono"
import { HTTPException } from "hono/http-exception"
import type { AppEnv } from "../types"

const logger = createLogger({ service: "alook-api" })

const SECRET_PATTERNS: ReadonlyArray<RegExp> = [
  /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/-]+=*/gi,
  /\b(?:crk|cmk|cmt|aac|al|sk|pk|rk|whsec)_[A-Za-z0-9_-]{4,}/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}/g,
  /\b(token|secret|password|apikey|api_key|authorization|cookie)\s*[:=]\s*([^\s,;'"`]+)/gi,
]

function redactErrorMessage(message: string): string {
  let sanitized = message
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
  const requestId = c.req.header("X-Request-ID") || crypto.randomUUID()
  c.set("requestId", requestId)
  await next()
  const prevRes = c.res
  c.res = undefined
  c.res = withRequestId(prevRes, requestId)
}

export const apiErrorHandler: ErrorHandler<AppEnv> = (err, c) => {
  const requestId = c.get("requestId") || c.req.header("X-Request-ID") || crypto.randomUUID()
  if (err instanceof HTTPException) {
    return withRequestId(err.getResponse(), requestId)
  }
  logger.error("unhandled api error", {
    requestId,
    method: c.req.method,
    path: c.req.path,
    errorName: err instanceof Error ? err.name : "Error",
    error: err instanceof Error ? redactErrorMessage(err.message) : "unknown error",
  })
  return withRequestId(
    c.json({ error: "internal server error" }, 500),
    requestId,
  )
}
