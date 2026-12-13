import { Hono } from "hono"
import { ingestBotWebhook } from "../services/webhooks/bot-webhook-ingest"
import type { AppEnv } from "../types"
import { tryGetExecutionCtx } from "./route-helpers"

export const webhooksRoutes = new Hono<AppEnv>()
  .post("/bot/:token", async (c) => {
    return ingestBotWebhook(c.req.raw, c.env, c.req.param("token"), tryGetExecutionCtx(c))
  })
