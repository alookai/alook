import { createLogger } from "@alook/shared"
import { queries, type Database } from "@alook/shared/db"

const log = createLogger({ service: "api-idempotency" })

const IDEMPOTENCY_KEY_HEADER = "idempotency-key"
export const API_IDEMPOTENCY_REPLAYED_HEADER = "Idempotency-Replayed"
const VALID_IDEMPOTENCY_KEY_RE = /^[\x21-\x7e]{1,128}$/

async function sha256Hex(value: string): Promise<string> {
  const bytes = new TextEncoder().encode(value)
  const digest = await crypto.subtle.digest("SHA-256", bytes)
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("")
}

function buildIdempotencyScopeKey(input: {
  userId: string
  method: string
  routeScope: string
  key: string
}): string {
  return `${input.userId}:${input.method.toUpperCase()}:${input.routeScope}:${input.key}`
}

export async function withIdempotency(
  req: Request,
  options: {
    resolveDb: () => Database
    userId: string
    routeScope: string
  },
  execute: () => Promise<Response>,
): Promise<Response> {
  const rawKey = req.headers.get(IDEMPOTENCY_KEY_HEADER)
  if (rawKey === null) {
    return execute()
  }

  if (!VALID_IDEMPOTENCY_KEY_RE.test(rawKey)) {
    return Response.json(
      { error: "Idempotency-Key must be 1-128 visible ASCII characters" },
      { status: 400 },
    )
  }

  const rawBody = await req.clone().text()
  const requestHash = await sha256Hex(rawBody)
  const scopeKey = buildIdempotencyScopeKey({
    userId: options.userId,
    method: req.method,
    routeScope: options.routeScope,
    key: rawKey,
  })

  const db = options.resolveDb()
  const nowMs = Date.now()
  const leaseExpiresAt = new Date(nowMs + queries.reliability.IDEMPOTENCY_LEASE_MS).toISOString()
  const claim = await queries.reliability.claimIdempotencyKey(db, {
    scopeKey,
    requestHash,
    nowIso: new Date(nowMs).toISOString(),
    leaseExpiresAt,
  })

  if (claim.kind === "conflict_mismatch") {
    return Response.json(
      { error: "Idempotency-Key was already used with a different request payload" },
      { status: 409 },
    )
  }
  if (claim.kind === "in_progress") {
    return Response.json(
      { error: "A request with this Idempotency-Key is already in progress" },
      { status: 409, headers: { "Retry-After": "1" } },
    )
  }
  if (claim.kind === "replay") {
    return new Response(claim.responseJson, {
      status: claim.statusCode,
      headers: {
        "Content-Type": "application/json",
        [API_IDEMPOTENCY_REPLAYED_HEADER]: "true",
      },
    })
  }

  let shouldReleaseLease = true
  try {
    const response = await execute()
    if (response.status < 500 && response.status !== 429) {
      shouldReleaseLease = false
      try {
        const responseJson = await response.clone().text()
        await queries.reliability.completeIdempotencyKey(db, {
          scopeKey,
          requestHash,
          leaseExpiresAt,
          statusCode: response.status,
          responseJson,
          expiresAt: new Date(Date.now() + queries.reliability.IDEMPOTENCY_TTL_MS).toISOString(),
        })
      } catch (error) {
        log.warn("idempotency_complete_failed", {
          routeScope: options.routeScope,
          statusCode: response.status,
          errorName: error instanceof Error ? error.name : "unknown",
        })
      }
    }
    return response
  } finally {
    if (shouldReleaseLease) {
      await queries.reliability
        .releaseIdempotencyKey(db, {
          scopeKey,
          requestHash,
          leaseExpiresAt,
        })
        .catch(() => undefined)
    }
  }
}
