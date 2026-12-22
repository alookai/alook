import { Hono } from "hono"
import { getApiHealthPayload, getApiReadiness } from "../services/health"
import type { AppEnv } from "../types"

export const healthRoutes = new Hono<AppEnv>()
  .get("/", (c) => c.json(getApiHealthPayload(), 200))
  .get("/ready", async (c) => {
    const result = await getApiReadiness(c.env)
    c.header("Cache-Control", "no-store")
    return c.json(result.body, result.status)
  })
