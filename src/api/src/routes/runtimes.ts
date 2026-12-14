import { getRuntimeLatestVersions } from "@alook/shared"
import { Hono } from "hono"
import { requireHumanAuth } from "../middleware/auth"
import type { AppEnv } from "../types"

const BEARER_TOKEN_RE = /^\s*Bearer\s+(\S+)/i

function rejectNonHumanKeyBearer(authHeader: string | null): Response | null {
  const token = authHeader ? BEARER_TOKEN_RE.exec(authHeader)?.[1] : null
  if (token && (token.startsWith("cmk_") || token.startsWith("crk_"))) {
    return Response.json({ error: "forbidden: human session required" }, { status: 403 })
  }
  return null
}

export const runtimesRoutes = new Hono<AppEnv>().get(
  "/latest-versions",
  async (c, next) => {
    const rejected = rejectNonHumanKeyBearer(c.req.raw.headers.get("Authorization"))
    if (rejected) return rejected
    await next()
  },
  requireHumanAuth(),
  async (c) => {
    const human = c.get("humanAuth")!
    if (human.user.isBot) {
      return c.json({ error: "forbidden: bots cannot access human runtime metadata" }, 403)
    }
    const payload = await getRuntimeLatestVersions({ kv: c.env.CACHE_KV })
    return c.json(payload, 200)
  },
)
