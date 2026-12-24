import { Hono } from "hono"
import type { AppEnv } from "../types"
import { botsAvatarRoutes } from "./bots/avatar"
import { botsCoreRoutes } from "./bots/core"
import { botsRequestRoutes } from "./bots/requests"
import { botsSessionRoutes } from "./bots/session"
import { botsSidechatRoutes } from "./bots/sidechats"
import { botsTasksRoutes } from "./bots/tasks"
import { botsTelemetryAndNotificationRoutes } from "./bots/telemetry-and-notifications"
import { botsWebhookRoutes } from "./bots/webhooks"

export const botsRoutes = new Hono<AppEnv>()
  .route("/", botsTasksRoutes)
  .route("/", botsRequestRoutes)
  .route("/", botsSessionRoutes)
  .route("/", botsSidechatRoutes)
  .route("/", botsCoreRoutes)
  .route("/", botsAvatarRoutes)
  .route("/", botsTelemetryAndNotificationRoutes)
  .route("/", botsWebhookRoutes)
