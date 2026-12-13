import { Hono } from "hono"
import { getApiHealthPayload } from "../services/health"
import type { AppEnv } from "../types"

export const healthRoutes = new Hono<AppEnv>().get("/", (c) =>
  c.json(getApiHealthPayload(), 200),
)
