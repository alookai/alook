import {
  BUSINESS_SCHEMA_VERSION,
  COMMUNITY_BOT_ACTOR_HEADER,
  COMMUNITY_CONTRACT_HEADER,
  communityReadSchemas,
  requestedCommunityContract,
  requestsCommunityContract,
} from "@alook/shared"
import { PAGE_ASSET_PATH_PATTERN } from "@alook/shared/skill-markdown"
import type { MiddlewareHandler } from "hono"
import {
  extractLegacyErrorCode,
  normalizeApiDomainCode,
  sanitizeApiErrorParams,
} from "../services/api-error"
import type { AppEnv } from "../types"

const COMMUNITY_PAGE_MEDIA_PATH_RE = new RegExp(
  `^\\/api\\/community\\/pages\\/[^/]+\\/(?:cover|assets\\/${PAGE_ASSET_PATH_PATTERN})$`,
)

export function isCommunityMediaReadRequest(request: Request): boolean {
  if (request.method !== "GET" && request.method !== "HEAD") return false
  const path = new URL(request.url).pathname
  if (!path.startsWith("/api/community/")) return false
  return (
    /\/(?:users|servers|bots)\/[^/]+\/(?:avatar|icon)$/.test(path)
    || /^\/api\/community\/invites\/[^/]+\/(?:icon|avatars\/[^/]+)$/.test(path)
    || /^\/api\/community\/share-image\/avatar\//.test(path)
    || COMMUNITY_PAGE_MEDIA_PATH_RE.test(path)
    || /^\/api\/community\/memes\/builtin\/[^/]+$/.test(path)
    || /^\/api\/community\/machines\/transfer-blobs\/[^/]+$/.test(path)
    || /\/channels\/[^/]+\/attachments\/[^/]+(?:\/thumbnail)?$/.test(path)
  )
}

function isCommunityBrowserNavRequest(request: Request): boolean {
  if (request.method !== "GET") return false
  const path = new URL(request.url).pathname
  return (
    path === "/api/community/email/oauth/start"
    || path === "/api/community/email/oauth/callback"
  )
}

export function rejectUnknownCommunityContract(
  request: Request,
  independentActor = false,
): Response | null {
  const version = request.headers.get(COMMUNITY_CONTRACT_HEADER)
  const path = new URL(request.url).pathname
  if (!path.startsWith("/api/community/")) return null
  if (
    version === null
    && (independentActor || isCommunityMediaReadRequest(request) || isCommunityBrowserNavRequest(request))
  ) return null
  return requestedCommunityContract(request.headers) === BUSINESS_SCHEMA_VERSION
    ? null
    : Response.json(
        { error: "unsupported community contract", schemaVersion: BUSINESS_SCHEMA_VERSION },
        { status: 400 },
      )
}

function bypassesCommunityJsonProtection(request: Request): boolean {
  const path = new URL(request.url).pathname
  if (path === "/api/community/pages/public-resolve") {
    return true
  }
  if (path === "/api/community/daemon" || path.startsWith("/api/community/daemon/")) {
    return true
  }
  if (path === "/api/community/automation" || path.startsWith("/api/community/automation/")) {
    const isAccessCodesManagement =
      path === "/api/community/automation/access-codes"
      || path.startsWith("/api/community/automation/access-codes/")
    return !isAccessCodesManagement || request.headers.has("Authorization")
  }
  return false
}

async function protectCommunityJsonResponse(
  request: Request,
  response: Response,
): Promise<Response> {
  if (!new URL(request.url).pathname.startsWith("/api/community/")) return response
  if (bypassesCommunityJsonProtection(request)) return response
  const contentType = response.headers.get("Content-Type")?.split(";", 1)[0].trim().toLowerCase()
  if (response.status !== 204 && contentType !== "application/json" && !contentType?.endsWith("+json")) {
    return response
  }
  let result = new Response(response.body, response)
  if (!response.ok && requestsCommunityContract(request.headers)) {
    const contract = BUSINESS_SCHEMA_VERSION
    const schema = communityReadSchemas(contract).error
    const body: unknown = await result.clone().json()
    const alreadyVersioned = schema.safeParse(body)
    if (!alreadyVersioned.success) {
      const rec = typeof body === "object" && body !== null ? (body as Record<string, unknown>) : null
      const raw = rec ? rec.error : undefined
      const message = typeof raw === "string" ? raw : "request failed"
      const details =
        rec
        && Array.isArray(rec.details)
        && rec.details.every((detail) => typeof detail === "string")
          ? (rec.details as string[])
          : undefined
      const domainCode = normalizeApiDomainCode(rec?.code) ?? extractLegacyErrorCode(raw)
      const params = sanitizeApiErrorParams(rec?.params)
      const code =
        response.status === 401
          ? "unauthenticated"
          : response.status === 404
            ? "not_found"
            : response.status === 403
              ? message === "blocked" || domainCode === "blocked" ? "blocked" : "not_allowed"
              : response.status === 409
                ? "idempotency_conflict"
                : response.status === 429
                  ? "rate_limited"
                  : response.status >= 500
                    ? "temporarily_unavailable"
                    : "invalid_input"
      result = new Response(
        JSON.stringify(
          schema.parse({
            contractVersion: contract,
            error: {
              code,
              message,
              retryable: response.status === 429 || response.status >= 500,
              ...(details ? { details } : {}),
              ...(domainCode ? { domainCode } : {}),
              ...(params ? { params } : {}),
            },
          }),
        ),
        result,
      )
      result.headers.delete("Content-Length")
    }
  }
  result.headers.set(COMMUNITY_CONTRACT_HEADER, String(BUSINESS_SCHEMA_VERSION))
  result.headers.set("Cache-Control", "private, no-store, max-age=0")
  result.headers.delete("ETag")
  result.headers.delete("Last-Modified")
  const vary = result.headers.get("Vary")?.split(",").map((field) => field.trim()).filter(Boolean) ?? []
  const fields = new Set(vary.map((field) => field.toLowerCase()))
  if (!fields.has("*")) {
    const missing = [COMMUNITY_CONTRACT_HEADER, "Cookie", "Authorization", COMMUNITY_BOT_ACTOR_HEADER]
      .filter((field) => !fields.has(field.toLowerCase()))
    result.headers.set("Vary", [...vary, ...missing].join(", "))
  }
  return result
}

export function varyPrivateResponseByCredentials(response: Response): Response {
  const directives = response.headers.get("Cache-Control")?.split(",") ?? []
  if (!directives.some((directive) => directive.split("=", 1)[0].trim().toLowerCase() === "private")) {
    return response
  }
  const vary = response.headers.get("Vary")?.split(",").map((field) => field.trim()).filter(Boolean) ?? []
  const fields = new Set(vary.map((field) => field.toLowerCase()))
  if (fields.has("*")) return response
  const missing = ["Cookie", "Authorization", COMMUNITY_BOT_ACTOR_HEADER].filter(
    (field) => !fields.has(field.toLowerCase()),
  )
  if (missing.length === 0) return response
  const result = new Response(response.body, response)
  result.headers.set("Vary", [...vary, ...missing].join(", "))
  return result
}

export const communityResponseMiddleware: MiddlewareHandler<AppEnv> = async (c, next) => {
  await next()
  const nextRes = await protectCommunityJsonResponse(c.req.raw, c.res)
  if (nextRes !== c.res) {
    c.res = undefined
    c.res = nextRes
  }
}

export const communityContractMiddleware: MiddlewareHandler<AppEnv> = async (c, next) => {
  const rejected = rejectUnknownCommunityContract(c.req.raw)
  if (rejected) {
    return await protectCommunityJsonResponse(c.req.raw, rejected)
  }
  await next()
  const nextRes = await protectCommunityJsonResponse(c.req.raw, c.res)
  if (nextRes !== c.res) {
    c.res = undefined
    c.res = nextRes
  }
}
