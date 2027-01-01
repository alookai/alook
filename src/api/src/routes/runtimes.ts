import { getRuntimeLatestVersions } from "@alook/shared"
import { Hono } from "hono"
import { apiError } from "../middleware/api-error"
import { requireHumanAuth } from "../middleware/auth"
import type { AppEnv } from "../types"
import { tryGetExecutionCtx } from "./route-helpers"

export const runtimesRoutes = new Hono<AppEnv>().get(
  "/latest-versions",
  async (c, next) => {
    const token = /^\s*Bearer\s+(\S+)/i.exec(c.req.raw.headers.get("Authorization") ?? "")?.[1]
    if (token && (token.startsWith("cmk_") || token.startsWith("crk_"))) {
      return apiError(c, 403, "human_session_required", "forbidden: human session required")
    }
    await next()
  },
  requireHumanAuth(),
  async (c) => {
    if (c.get("humanAuth")!.user.isBot) {
      return apiError(
        c,
        403,
        "bots_cannot_access_runtimes",
        "forbidden: bots cannot access human runtime metadata",
      )
    }
    const execCtx = tryGetExecutionCtx(c)
    const waitUntil = execCtx ? (p: Promise<unknown>) => execCtx.waitUntil(p) : undefined
    return c.json(await getRuntimeLatestVersions({ kv: c.env.CACHE_KV, waitUntil }), 200)
  },
)
