import { getRuntimeLatestVersions } from "@alook/shared"
import { Hono } from "hono"
import { requireHumanAuth } from "../middleware/auth"
import type { AppEnv } from "../types"
import { tryGetExecutionCtx } from "./route-helpers"

export const runtimesRoutes = new Hono<AppEnv>().get(
  "/latest-versions",
  async (c, next) => {
    const token = /^\s*Bearer\s+(\S+)/i.exec(c.req.raw.headers.get("Authorization") ?? "")?.[1]
    if (token && (token.startsWith("cmk_") || token.startsWith("crk_"))) {
      return c.json({ error: "forbidden: human session required" }, 403)
    }
    await next()
  },
  requireHumanAuth(),
  async (c) => {
    if (c.get("humanAuth")!.user.isBot) return c.json({ error: "forbidden: bots cannot access human runtime metadata" }, 403)
    const execCtx = tryGetExecutionCtx(c)
    return c.json(
      await getRuntimeLatestVersions({
        kv: c.env.CACHE_KV,
        ...(execCtx ? { waitUntil: (promise) => execCtx.waitUntil(promise) } : {}),
      }),
      200,
    )
  },
)
