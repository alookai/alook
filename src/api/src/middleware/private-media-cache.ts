import { createLogger } from "@alook/shared/logger"
import type { MiddlewareHandler } from "hono"
import type { AppEnv } from "../types"
import { isCommunityMediaReadRequest } from "./community-contract"

const log = createLogger({ service: "api-private-media-cache" })
const PRIVATE_NO_STORE = "private, no-store"

function finalizePrivateMediaResponse(response: Response): Response {
  if (!response.ok && response.status !== 304) {
    const result = new Response(response.body, response)
    result.headers.set("Cache-Control", PRIVATE_NO_STORE)
    result.headers.delete("Set-Cookie")
    return result
  }

  const directives = response.headers.get("Cache-Control")?.split(",").map((directive) => directive.trim().toLowerCase()) ?? []
  if (directives.includes("no-store")) {
    if (!response.headers.has("Set-Cookie")) return response
    const result = new Response(response.body, response)
    result.headers.delete("Set-Cookie")
    return result
  }

  if (directives.includes("public") && !directives.includes("private")) {
    if (!response.headers.has("Set-Cookie")) return response
    const result = new Response(response.body, response)
    result.headers.delete("Set-Cookie")
    return result
  }

  const vary =
    response.headers.get("Vary")?.split(",").map((field) => field.trim()).filter(Boolean) ?? []
  if (vary.some((field) => field === "*")) {
    if (!response.headers.has("Set-Cookie")) return response
    const result = new Response(response.body, response)
    result.headers.delete("Set-Cookie")
    return result
  }

  const fields = vary.filter((field) => field.toLowerCase() !== "cookie")
  if (!fields.some((field) => field.toLowerCase() === "authorization")) {
    fields.push("Authorization")
  }
  const result = new Response(response.body, response)
  result.headers.set("Vary", fields.join(", "))
  result.headers.delete("Set-Cookie")
  return result
}

function createPrivateMediaCacheMiddleware(
  shouldHandle?: (request: Request) => boolean,
): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    if (shouldHandle && !shouldHandle(c.req.raw)) {
      await next()
      return
    }
    try {
      await next()
    } catch (error) {
      log.error("private_media_request_failed", {
        path: c.req.path,
        errorCategory: error instanceof Error ? error.name : "unknown",
      })
      c.res = Response.json(
        { error: "internal error" },
        { status: 500, headers: { "Cache-Control": PRIVATE_NO_STORE } },
      )
      return
    }
    const nextRes = finalizePrivateMediaResponse(c.res)
    if (nextRes !== c.res) {
      c.res = undefined
      c.res = nextRes
    }
  }
}

export const privateMediaCacheMiddleware: MiddlewareHandler<AppEnv> =
  createPrivateMediaCacheMiddleware(isCommunityMediaReadRequest)

export const privateMediaResponseCacheMiddleware: MiddlewareHandler<AppEnv> =
  createPrivateMediaCacheMiddleware()
