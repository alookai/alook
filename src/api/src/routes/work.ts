import { DAILY_TOKEN_USAGE_WINDOW_DAYS } from "@alook/shared"
import { queries } from "@alook/shared/db"
import { Hono } from "hono"
import { requireHumanAuth } from "../middleware/auth"
import { getDb } from "../services/db"
import type { AppEnv } from "../types"
import { workProjectsRoutes } from "./work/projects"
import { workThreadsRoutes } from "./work/threads"
import { workThreadsSendRoutes } from "./work/threads-send"

function parseDaysParam(raw: string | null): number {
  if (!raw) return DAILY_TOKEN_USAGE_WINDOW_DAYS
  const parsed = Number.parseInt(raw, 10)
  if (!Number.isFinite(parsed)) return DAILY_TOKEN_USAGE_WINDOW_DAYS
  return Math.min(DAILY_TOKEN_USAGE_WINDOW_DAYS, Math.max(1, parsed))
}

export const workRoutes = new Hono<AppEnv>()
  .use("*", async (c, next) => {
    await next()
    const res = new Response(c.res.body, c.res)
    res.headers.set("Cache-Control", "private, no-store, max-age=0")
    const vary = res.headers.get("Vary")?.split(",").map((v) => v.trim()).filter(Boolean) ?? []
    if (!vary.some((v) => v === "*" || v.toLowerCase() === "cookie")) {
      res.headers.set("Vary", [...vary, "Cookie"].join(", "))
    }
    c.res = undefined
    c.res = res
  })
  .route("/projects", workProjectsRoutes)
  .route("/threads", workThreadsRoutes)
  .route("/threads", workThreadsSendRoutes)
  .get("/usage", requireHumanAuth(), async (c) => {
    const { userId } = c.get("humanAuth")!
    const days = parseDaysParam(new URL(c.req.url).searchParams.get("days"))
    const usage = await queries.communityWorkThread.getWorkThreadDailyUsage(
      getDb(c.env.DB),
      userId,
      { days },
    )
    return c.json(usage, 200)
  })
