import { Hono } from "hono"
import type { AppEnv } from "../types"
import { daemonDiagnosticsAndImRoutes } from "./daemon/diagnostics-and-im"
import { daemonLifecycleRoutes } from "./daemon/lifecycle"

export const daemonRoutes = new Hono<AppEnv>()
  .use("*", async (c, next) => {
    await next()
    const existing = c.res.headers.get("Cache-Control")?.toLowerCase() ?? ""
    if (!existing.includes("no-store")) {
      const res = new Response(c.res.body, c.res)
      res.headers.set("Cache-Control", "private, no-store")
      c.res = undefined
      c.res = res
    }
  })
  .route("/", daemonLifecycleRoutes)
  .route("/", daemonDiagnosticsAndImRoutes)
