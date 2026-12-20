import type { Logger } from "@alook/shared"
import {
  isPositiveFiniteNumber,
  isShardedFixedWindow,
  isShardedOnlyPolicy,
  resolveRateLimitShardName,
} from "../rate-limit-sharding"
import { log as defaultLog } from "../router-context"

export async function handleRateLimit(
  request: Request,
  env: Env,
  url: URL,
  log: Logger = defaultLog,
): Promise<Response | null> {

  const automation = url.pathname === "/rate-limit/automation"
  if ((!automation && url.pathname !== "/rate-limit/check") || request.method !== "POST") return null

  let body: unknown
  try {
    body = await request.json()
  } catch {
    return new Response("invalid json", { status: 400 })
  }
  const { name, key, windowMs, max, period } = (body ?? {}) as {
    name?: unknown
    key?: unknown
    windowMs?: unknown
    max?: unknown
    period?: unknown
  }
  if (typeof name !== "string" || name.length === 0) {
    return new Response("name required", { status: 400 })
  }
  if (typeof key !== "string" || key.length === 0) {
    return new Response("key required", { status: 400 })
  }
  if (!automation && (!isPositiveFiniteNumber(windowMs) || !isPositiveFiniteNumber(max))) {
    return new Response("windowMs and max must be positive numbers", { status: 400 })
  }
  // Short fixed windows (<= 60s) and sharded policies (all unauthenticated limits
  // plus webhook:coalesce) share 16 warm in-memory shards in `wnam`; authenticated
  // durable policies stay on `wnam:` DOs, and 24h rolling `automation:` DOs remain
  // strictly transactional.
  const useSharded = !automation && isShardedFixedWindow(windowMs as number, name)
  if (!automation && !useSharded && isShardedOnlyPolicy(name)) {
    return new Response("windowMs exceeds sharded policy limit", { status: 400 })
  }
  const doName = automation
    ? `automation:${name}:${key}`
    : useSharded
      ? resolveRateLimitShardName(name, key, env.ALOOK_INTERNAL_TOKEN?.trim() || "")
      : `wnam:${name}:${key}`
  const doId = env.RATE_LIMIT_DO.idFromName(doName)
  const stub = env.RATE_LIMIT_DO.get(doId, { locationHint: "wnam" })
  const internalUrl = automation
    ? "http://internal/check-automation"
    : useSharded
      ? "http://internal/check-sharded"
      : "http://internal/check"
  const internalBody = automation
    ? { period, max }
    : useSharded
      ? { scope: name, key, windowMs, max }
      : { windowMs, max }
  try {
    return await stub.fetch(
      new Request(internalUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(internalBody),
      }),
    )
  } catch (err) {
    const traceId = request.headers.get("X-Trace-Id") ?? undefined
    log.warn("rate_limit_do_fetch_failed", {
      ...(traceId ? { traceId } : {}),
      name,
      automation,
      err: String(err),
    })
    return new Response("rate limiter unavailable", { status: 503 })
  }
}
