import { DAILY_TOKEN_USAGE_WINDOW_DAYS } from "@alook/shared"
import { queries } from "@alook/shared/db"
import { Hono } from "hono"
import { requireHumanAuth } from "../middleware/auth"
import { getDb } from "../services/db"
import { isCookieHumanSameOrigin } from "../services/session-auth"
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

function applyWorkResponseHeaders(response: Response): Response {
  const res = new Response(response.body, response)
  res.headers.set("Cache-Control", "private, no-store, max-age=0")
  const vary = res.headers.get("Vary")?.split(",").map((v) => v.trim()).filter(Boolean) ?? []
  if (!vary.some((v) => v === "*" || v.toLowerCase() === "cookie")) {
    res.headers.set("Vary", [...vary, "Cookie"].join(", "))
  }
  return res
}

export const workRoutes = new Hono<AppEnv>()
  .use("*", async (c, next) => {
    const method = c.req.method.toUpperCase()
    if (method !== "GET" && method !== "HEAD" && method !== "OPTIONS") {
      if (c.req.header("origin") !== undefined && !isCookieHumanSameOrigin(c.req.raw)) {
        return applyWorkResponseHeaders(c.json({ error: "forbidden" }, 403))
      }
      const fetchSite = c.req.header("sec-fetch-site")?.trim().toLowerCase()
      if (fetchSite && fetchSite !== "same-origin" && fetchSite !== "none") {
        return applyWorkResponseHeaders(c.json({ error: "forbidden" }, 403))
      }
      if (method === "POST" || method === "PATCH" || method === "PUT") {
        const rawCt = c.req.header("content-type")
        if (rawCt !== undefined) {
          const mediaType = rawCt.split(";", 1)[0]?.trim().toLowerCase()
          if (mediaType !== "application/json") {
            return applyWorkResponseHeaders(c.json({ error: "unsupported media type" }, 415))
          }
        }
      }
    }
    await next()
    const res = applyWorkResponseHeaders(c.res)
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
