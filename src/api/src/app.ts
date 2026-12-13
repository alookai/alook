import { Hono } from "hono"
import { communityResponseMiddleware } from "./middleware/community-contract"
import { apiErrorHandler, requestIdMiddleware } from "./middleware/error-handler"
import { privateMediaCacheMiddleware } from "./middleware/private-media-cache"
import { attachmentsRoutes } from "./routes/attachments"
import { botsRoutes } from "./routes/bots"
import { channelsRoutes } from "./routes/channels"
import { friendsRoutes } from "./routes/friends"
import { healthRoutes } from "./routes/health"
import { invitesRoutes } from "./routes/invites"
import { messagesRoutes } from "./routes/messages"
import {
  analyticsRoutes,
  channelRefRoutes,
  diagnosticsRoutes,
  platformRoutes,
  shareImageRoutes,
} from "./routes/misc"
import { notificationsDevicesRoutes } from "./routes/notifications-devices"
import { scheduleRoutes } from "./routes/schedule"
import { serversRoutes } from "./routes/servers"
import { usersRoutes } from "./routes/users"
import type { AppEnv } from "./types"

const app = new Hono<AppEnv>()
  .basePath("/api")
  .onError(apiErrorHandler)
  .use("*", requestIdMiddleware)
  .use("/community/*", privateMediaCacheMiddleware)
  .use("/community/*", communityResponseMiddleware)
  .route("/health", healthRoutes)
  .route("/community/channels", attachmentsRoutes)
  .route("/community/channels", channelsRoutes)
  .route("/community/messages", messagesRoutes)
  .route("/community/users", usersRoutes)
  .route("/community/servers", serversRoutes)
  .route("/community/friends", friendsRoutes)
  .route("/community/bots", botsRoutes)
  .route("/community/invites", invitesRoutes)
  .route("/community/notifications", notificationsDevicesRoutes)
  .route("/community/schedule", scheduleRoutes)
  .route("/community/channel-ref", channelRefRoutes)
  .route("/community/share-image", shareImageRoutes)
  .route("/community/analytics", analyticsRoutes)
  .route("/community/diagnostics", diagnosticsRoutes)
  .route("/community/platform", platformRoutes)

export type AppType = typeof app
export { app }
